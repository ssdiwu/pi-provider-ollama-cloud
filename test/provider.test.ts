import { strict as assert } from "node:assert";
import { test } from "node:test";
import ollamaCloudDirect, {
  BASELINE_MODELS,
  PROVIDER_ID,
  API_BASE,
  DiscoveryFailedError,
  discoverModels,
  fetchModels,
} from "../index.ts";

/**
 * Provider captured from the real extension entry point, so the tests exercise
 * the host-facing object (`refreshModels` as built by pi-ai `createProvider`)
 * rather than a hand-written stand-in.
 */
function registerTestProvider() {
  let provider: any;
  ollamaCloudDirect({
    registerProvider: (registered: unknown) => {
      provider = registered;
    },
  } as never);
  assert.ok(provider, "extension must register a provider");
  return provider;
}

interface PersistedSnapshot {
  models: Array<{ id: string }>;
  checkedAt: number;
}

test("provider id and endpoint target Ollama Cloud directly", () => {
  assert.equal(PROVIDER_ID, "ollama-cloud");
  assert.equal(API_BASE, "https://ollama.com/v1");
  // Must not point at a local server.
  assert.ok(!API_BASE.includes("localhost"));
  assert.ok(!API_BASE.includes("127.0.0.1"));
});

test("baseline has the verified cloud models", () => {
  const ids = BASELINE_MODELS.map((m) => m.id);
  assert.ok(ids.includes("glm-5.2"));
  assert.ok(ids.includes("kimi-k2.7-code"));
  assert.ok(ids.includes("deepseek-v4-flash"));
  assert.ok(ids.includes("deepseek-v4-pro"));
});

function makeFetch(responses: Array<{ url: string; body: unknown; ok?: boolean }>) {
  const calls: Array<{ url: string; body?: unknown }> = [];
  const queue = [...responses];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return {
      ok: next.ok ?? true,
      async json() {
        return next.body;
      },
    } as unknown as Response;
  };
  return { f, calls };
}

test("discoverModels registers only tool-capable models with vision detected", async () => {
  const { f, calls } = makeFetch([
    { url: "models", body: { data: [{ id: "glm-5.2" }, { id: "text-only" }, { id: "vision-model" }] } },
    { url: "show:glm-5.2", body: { capabilities: ["thinking", "completion", "tools"], model_info: { "glm5.2.context_length": 1000000 } } },
    { url: "show:text-only", body: { capabilities: ["completion"] } },
    { url: "show:vision-model", body: { capabilities: ["tools", "vision"], model_info: { "x.context_length": 200000 } } },
  ]);
  const models = await discoverModels("key", { fetch: f as unknown as typeof fetch });
  const ids = models.map((m) => m.id).sort();
  assert.deepEqual(ids, ["glm-5.2", "vision-model"]);
  const glm = models.find((m) => m.id === "glm-5.2")!;
  assert.equal(glm.contextWindow, 1000000);
  assert.equal(glm.reasoning, true);
  assert.deepEqual(glm.input.sort(), ["text"]);
  const vis = models.find((m) => m.id === "vision-model")!;
  assert.deepEqual(vis.input.sort(), ["image", "text"]);
  assert.equal(vis.reasoning, false);
  // show is POSTed per model.
  assert.equal(calls.filter((c) => c.url.endsWith("/api/show")).length, 3);
});

test("discoverModels throws instead of returning an empty list on list failure", async () => {
  const { f } = makeFetch([{ url: "models", body: {}, ok: false }]);
  await assert.rejects(
    () => discoverModels("key", { fetch: f as unknown as typeof fetch }),
    (error: unknown) => error instanceof DiscoveryFailedError,
  );
});

test("fetchModels throws on failure so the host cannot persist an empty list", async () => {
  const { f } = makeFetch([{ url: "models", body: {}, ok: false }]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = f as unknown as typeof fetch;
  try {
    await assert.rejects(
      () =>
        fetchModels({
          credential: { type: "api_key", key: "key" },
          publish: async () => true,
          allowNetwork: true,
          signal: new AbortController().signal,
          baseUrl: API_BASE,
        } as never),
      (error: unknown) => error instanceof DiscoveryFailedError,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a failed discovery keeps the previously persisted models", async () => {
  const provider = registerTestProvider();
  let stored: PersistedSnapshot | undefined;
  const publish = async (publication: any) => {
    if (publication.persist !== undefined) stored = publication.persist as PersistedSnapshot;
    publication.update?.();
    return true;
  };
  const refreshContext = (fetchFn: typeof fetch) => ({
    credential: { type: "api_key", key: "key" },
    stored,
    publish,
    allowNetwork: true,
    signal: new AbortController().signal,
    baseUrl: API_BASE,
  });

  // 1. Discovery succeeds and persists the catalog.
  const originalFetch = globalThis.fetch;
  const success = makeFetch([
    { url: "models", body: { data: [{ id: "glm-5.2" }, { id: "vision-model" }] } },
    { url: "show:glm-5.2", body: { capabilities: ["tools"] } },
    { url: "show:vision-model", body: { capabilities: ["tools", "vision"] } },
  ]);
  globalThis.fetch = success.f as unknown as typeof fetch;
  try {
    await provider.refreshModels(refreshContext(success.f as unknown as typeof fetch));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(stored, "a successful discovery must publish a snapshot");
  const firstIds = stored!.models.map((m) => m.id).sort();
  assert.deepEqual(firstIds, ["glm-5.2", "vision-model"]);

  // 2. Discovery fails: the refresh rejects and nothing is persisted.
  const failure = makeFetch([{ url: "models", body: {}, ok: false }]);
  let failureError: unknown;
  globalThis.fetch = failure.f as unknown as typeof fetch;
  try {
    await provider.refreshModels(refreshContext(failure.f as unknown as typeof fetch));
  } catch (error) {
    failureError = error;
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(
    failureError instanceof DiscoveryFailedError,
    `a failed discovery must reject instead of returning a list, got: ${String(failureError)}`,
  );

  // The last good snapshot survives: not cleared, not replaced by an empty list.
  assert.deepEqual(stored!.models.map((m) => m.id).sort(), firstIds);
  assert.equal(stored!.models.length, 2, "the persisted snapshot must not be cleared or emptied");
  const liveIds = provider.getModels().map((m: { id: string }) => m.id);
  for (const id of firstIds) assert.ok(liveIds.includes(id), `${id} must stay usable after a failed refresh`);
});

test("an empty catalog is treated as a failed discovery, not an empty snapshot", async () => {
  const provider = registerTestProvider();
  let stored: PersistedSnapshot | undefined;
  const publish = async (publication: any) => {
    if (publication.persist !== undefined) stored = publication.persist as PersistedSnapshot;
    publication.update?.();
    return true;
  };
  const refreshContext = () => ({
    credential: { type: "api_key", key: "key" },
    stored,
    publish,
    allowNetwork: true,
    signal: new AbortController().signal,
    baseUrl: API_BASE,
  });

  const originalFetch = globalThis.fetch;
  const success = makeFetch([
    { url: "models", body: { data: [{ id: "glm-5.2" }] } },
    { url: "show:glm-5.2", body: { capabilities: ["tools"] } },
  ]);
  globalThis.fetch = success.f as unknown as typeof fetch;
  try {
    await provider.refreshModels(refreshContext());
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(stored, "a successful discovery must publish a snapshot");
  const firstIds = stored!.models.map((m) => m.id).sort();

  // The catalog is readable but holds no model at all.
  const emptyCatalog = makeFetch([{ url: "models", body: { data: [] } }]);
  let emptyError: unknown;
  globalThis.fetch = emptyCatalog.f as unknown as typeof fetch;
  try {
    await provider.refreshModels(refreshContext());
  } catch (error) {
    emptyError = error;
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(
    emptyError instanceof DiscoveryFailedError,
    `an empty catalog must reject instead of persisting an empty list, got: ${String(emptyError)}`,
  );
  assert.deepEqual(stored!.models.map((m) => m.id).sort(), firstIds, "the snapshot must survive an empty catalog");
});
