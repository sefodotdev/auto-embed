import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeCollection {
  upsert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  count: ReturnType<typeof vi.fn>;
}

function makeFake(opts: { maxBatchSize?: number } = {}) {
  const collection: FakeCollection = {
    upsert: vi.fn(async () => undefined),
    update: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    count: vi.fn(async () => 0),
  };
  const client = {
    getCollection: vi.fn(async () => collection),
    createCollection: vi.fn(async () => collection),
    getOrCreateCollection: vi.fn(async () => collection),
    getMaxBatchSize: vi.fn(async () => opts.maxBatchSize ?? -1),
  };
  return { client, collection };
}

function mockChroma(client: ReturnType<typeof makeFake>["client"]) {
  vi.doMock("chromadb", () => ({
    ChromaClient: function MockChromaClient() {
      return client;
    },
  }));
}

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  // The adapter health-checks the server before constructing a client.
  globalThis.fetch = vi.fn(async () => ({ ok: true })) as unknown as typeof fetch;
});

async function adapter() {
  const { createChromaAdapter } = await import("../../src/vector-dbs/chroma.js");
  return createChromaAdapter({ url: "http://localhost:8000" });
}

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: i.toString(16).padStart(16, "0"),
    meta: { chunkIndex: i },
  }));

describe("chroma adapter", () => {
  it("splits a metadata refresh at the server's max batch size", async () => {
    const { client, collection } = makeFake({ maxBatchSize: 2 });
    mockChroma(client);
    const db = await adapter();

    await db.updateMetadata?.("c", rows(5));

    const calls = collection.update.mock.calls as unknown as Array<
      [{ ids: string[]; metadatas: Array<Record<string, unknown>> }]
    >;
    expect(calls.map((c) => c[0].ids.length)).toEqual([2, 2, 1]);
    expect(calls.flatMap((c) => c[0].ids)).toEqual(rows(5).map((r) => r.id));
  });

  it("falls back to a conservative batch when the server reports no limit", async () => {
    const { client, collection } = makeFake({ maxBatchSize: -1 });
    mockChroma(client);
    const db = await adapter();

    await db.updateMetadata?.("c", rows(250));

    const calls = collection.update.mock.calls as unknown as unknown[][];
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => (c[0] as { ids: string[] }).ids.length)).toEqual([100, 100, 50]);
  });

  it("sends one update when the refresh fits inside the limit", async () => {
    const { client, collection } = makeFake({ maxBatchSize: 100 });
    mockChroma(client);
    const db = await adapter();

    await db.updateMetadata?.("c", rows(3));

    expect(collection.update).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an empty refresh", async () => {
    const { client, collection } = makeFake();
    mockChroma(client);
    const db = await adapter();

    await db.updateMetadata?.("c", []);

    expect(collection.update).not.toHaveBeenCalled();
  });
});
