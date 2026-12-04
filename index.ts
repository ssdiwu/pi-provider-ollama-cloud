/**
 * pi-provider-ollama-cloud
 *
 * Registers the `ollama-cloud` provider connecting directly to Ollama Cloud
 * (https://ollama.com/v1) without a local Ollama server. Uses OpenAI-compatible
 * Chat Completions. Dynamically discovers tool-capable models via
 * /v1/models + /api/show and persists them through the provider model store.
 *
 * Auth: `/login` prompts for the Ollama Cloud API key, or resolve from
 * $OLLAMA_API_KEY. models.json stays the override layer.
 */
import {
  createProvider,
  type ApiKeyCredential,
  type AuthInteraction,
  type Model,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const PROVIDER_ID = "ollama-cloud";
export const PROVIDER_NAME = "Ollama Cloud";
export const BASE_URL = "https://ollama.com";
export const API_BASE = `${BASE_URL}/v1`;

type ModelInput = ("text" | "image")[];

const TEXT_ONLY: ModelInput = ["text"];
const TEXT_AND_IMAGE: ModelInput = ["text", "image"];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

// Ollama Cloud's OpenAI-compatible endpoint rejects the `developer` role,
// `store`, and `strict` tool mode, and uses `max_tokens`.
const PROVIDER_COMPAT = {
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsStrictMode: false,
  maxTokensField: "max_tokens" as const,
};

const MAX_TOKENS_DEFAULT = 32768;

// Thinking models: expose standard levels; hide `minimal` (duplicate of low).
// xhigh maps to provider "max".
const DEFAULT_TLM = { minimal: null, xhigh: "max" } as const;

interface BaselineModel {
  id: string;
  name: string;
  input: ModelInput;
  contextWindow: number;
  maxTokens: number;
}

// Verified baseline (see doc/规格/Ollama-Cloud-接口事实.md). Serves as the offline
// first-launch fallback before dynamic discovery completes.
export const BASELINE_MODELS: readonly BaselineModel[] = [
  { id: "glm-5.2", name: "GLM-5.2 (Ollama Cloud)", input: TEXT_ONLY, contextWindow: 1_000_000, maxTokens: 128_000 },
  { id: "kimi-k2.7-code", name: "Kimi K2.7 Code (Ollama Cloud)", input: TEXT_AND_IMAGE, contextWindow: 256_000, maxTokens: 65_536 },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash (Ollama Cloud)", input: TEXT_ONLY, contextWindow: 1_000_000, maxTokens: 384_000 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro (Ollama Cloud)", input: TEXT_ONLY, contextWindow: 1_000_000, maxTokens: 384_000 },
];

function buildModel(m: BaselineModel): Model<"openai-completions"> {
  return {
    id: m.id,
    name: m.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl: API_BASE,
    reasoning: true,
    thinkingLevelMap: { ...DEFAULT_TLM },
    input: [...m.input],
    cost: { ...ZERO_COST },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    compat: { ...PROVIDER_COMPAT },
  };
}

// --- Dynamic discovery ------------------------------------------------------

interface ModelsListResponse {
  data?: Array<{ id?: string }>;
}
interface ShowResponse {
  capabilities?: string[];
  model_info?: Record<string, unknown>;
}

function contextLengthFromInfo(modelInfo: Record<string, unknown> | undefined): number | undefined {
  if (!modelInfo) return undefined;
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length") && typeof value === "number") return value;
  }
  return undefined;
}

function apiKeyFromCredential(credential: RefreshModelsContext["credential"]): string | undefined {
  if (credential?.type === "api_key") return credential.key;
  return undefined;
}

/**
 * Raised when dynamic discovery could not produce a trustworthy catalog.
 *
 * The host persists whatever `fetchModels` returns, so a failure must not be
 * reported as an empty list: that would overwrite the last good snapshot. The
 * host catches per-provider refresh errors (`models.js` in pi-ai: each provider
 * refresh is wrapped in try/catch and recorded in `errors`), which aborts the
 * refresh before `publish({ persist })` runs and leaves the restored snapshot in
 * place.
 */
export class DiscoveryFailedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DiscoveryFailedError";
  }
}

/**
 * Fetch tool-capable models from Ollama Cloud. Exported for testing.
 * Throws `DiscoveryFailedError` when the catalog cannot be fetched, so the
 * caller never persists an empty list in place of the last good snapshot.
 */
export async function discoverModels(
  apiKey: string,
  init?: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<Model<"openai-completions">[]> {
  const fetchFn = init?.fetch ?? fetch;
  const signal = init?.signal;
  const auth = { Authorization: `Bearer ${apiKey}` };

  let listRes: Response;
  try {
    listRes = await fetchFn(`${API_BASE}/models`, { headers: auth, signal });
  } catch (error) {
    throw new DiscoveryFailedError("model list request failed", { cause: error });
  }
  if (!listRes.ok) throw new DiscoveryFailedError(`model list request returned HTTP ${listRes.status}`);
  let list: ModelsListResponse;
  try {
    list = (await listRes.json()) as ModelsListResponse;
  } catch (error) {
    throw new DiscoveryFailedError("model list response was not valid JSON", { cause: error });
  }
  const ids = (list.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (ids.length === 0) {
    // An empty catalog is indistinguishable from a failed discovery at the
    // host boundary: both would persist an empty list over the last good
    // snapshot. Treat it as a failure so the snapshot survives.
    throw new DiscoveryFailedError("model list response contained no model ids");
  }

  const models: Model<"openai-completions">[] = [];
  // Detail fetches are bounded by the list size; failures fall back to baseline.
  await Promise.all(
    ids.map(async (id) => {
      try {
        const showRes = await fetchFn(`${BASE_URL}/api/show`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ model: id }),
          signal,
        });
        if (!showRes.ok) return;
        const show = (await showRes.json()) as ShowResponse;
        const caps = show.capabilities ?? [];
        if (!caps.includes("tools")) return; // only register tool-capable models
        const contextWindow = contextLengthFromInfo(show.model_info) ?? 128_000;
        const input: ModelInput = caps.includes("vision") ? [...TEXT_AND_IMAGE] : [...TEXT_ONLY];
        models.push({
          id,
          name: id,
          api: "openai-completions",
          provider: PROVIDER_ID,
          baseUrl: API_BASE,
          reasoning: caps.includes("thinking"),
          thinkingLevelMap: caps.includes("thinking") ? { ...DEFAULT_TLM } : undefined,
          input,
          cost: { ...ZERO_COST },
          contextWindow,
          maxTokens: MAX_TOKENS_DEFAULT, // /api/show does not expose max output
          compat: { ...PROVIDER_COMPAT },
        });
      } catch {
        // Per-model failure: skip, keep others.
      }
    }),
  );
  if (models.length === 0) {
    // The catalog was readable but yielded no tool-capable model. Persisting
    // that would clear the last good snapshot, so it is reported as a failure.
    throw new DiscoveryFailedError("no tool-capable model was found in the Ollama Cloud catalog");
  }
  return models;
}

async function login(interaction: AuthInteraction): Promise<ApiKeyCredential> {
  const key = await interaction.prompt({
    type: "secret",
    message: "Ollama Cloud API Key (OLLAMA_API_KEY):",
    placeholder: "ollama-...",
  });
  return { type: "api_key", key: key || undefined };
}

/**
 * Host-invoked discovery step. Exported for testing.
 *
 * Errors are deliberately propagated: the host persists the returned list
 * unconditionally, so a failed discovery must abort the refresh instead of
 * persisting an empty catalog over the previous snapshot (see
 * `DiscoveryFailedError`).
 */
export async function fetchModels(
  context: RefreshModelsContext,
): Promise<readonly Model<"openai-completions">[]> {
  // The host never calls this without network access, and an aborted refresh
  // returns before publishing, so these cases cannot clear anything.
  if (!context.allowNetwork || context.signal.aborted) return [];
  const key = apiKeyFromCredential(context.credential);
  if (!key) throw new DiscoveryFailedError("no Ollama Cloud API key resolved");
  return discoverModels(key, { signal: context.signal });
}

export default function ollamaCloudDirect(pi: ExtensionAPI): void {
  const provider = createProvider<"openai-completions">({
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    baseUrl: API_BASE,
    auth: {
      apiKey: {
        name: "Ollama Cloud API key",
        login,
        async resolve({ ctx, credential }) {
          const key = credential?.key ?? (await ctx.env("OLLAMA_API_KEY"));
          if (!key) return undefined;
          return {
            auth: { apiKey: key },
            source: credential?.key ? "stored API key" : "OLLAMA_API_KEY",
          };
        },
      },
    },
    models: BASELINE_MODELS.map(buildModel),
    fetchModels,
    api: openAICompletionsApi(),
  });

  pi.registerProvider(provider);
}

// Ensure ApiKeyCredential is referenced for type export surface.
export type { ApiKeyCredential };
