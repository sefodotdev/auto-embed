import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashFile, legacyLockfilePathFor, readLegacyLockfile, readLockfile, writeLockfile } from "../src/lockfile.js";
import type { Lockfile } from "../src/lockfile.js";
import { readFile } from "node:fs/promises";
import { targetFingerprint } from "../src/vector-dbs/identity.js";
import type { VectorDB } from "../src/vector-dbs/types.js";
import { heuristicPlan } from "../src/plan/heuristic.js";
import { hashPlan } from "../src/plan/schema.js";
import { jobKeyFor, jobManifestPathFor } from "../src/job-state.js";
import type { Embedded } from "../src/embed/engine.js";

let tmp: string;
let cwd: string;

beforeEach(async () => {
  // realpath so the directory has one spelling: macOS reaches os.tmpdir() through
  // the /var symlink, and a lockfile written from process.cwd() must be found by
  // a read that used the mkdtemp() string.
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-pipe-")));
  cwd = process.cwd();
  process.chdir(tmp);
  vi.resetModules();
});

afterEach(async () => {
  process.chdir(cwd);
  await fsp.rm(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface FakeDB {
  name: string;
  ensureCollection: ReturnType<typeof vi.fn>;
  describeCollection: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  updateMetadata?: ReturnType<typeof vi.fn>;
  deleteByIds: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  upserts: { collection: string; rows: { id: string }[] }[];
  metadataUpdates: { collection: string; rows: { id: string; meta: Record<string, unknown> }[] }[];
  /** What the collection actually holds, keyed by chunk id. */
  stored: Map<string, Record<string, unknown>>;
  /** Ordered log of the mutating calls, so ordering can be asserted. */
  writes: { op: "upsert" | "update" | "delete"; ids: string[] }[];
  targetIdentity?: () => string;
}

function makeFakeDb(
  opts: {
    canUpdateMetadata?: boolean;
    stored?: Map<string, Record<string, unknown>>;
    /** The adapter's own name, which is what a lockfile records as its target. */
    name?: string;
    /** The destination the adapter reports; absent means it reports none. */
    identity?: string;
  } = {},
): FakeDB {
  const upserts: { collection: string; rows: { id: string }[] }[] = [];
  const metadataUpdates: FakeDB["metadataUpdates"] = [];
  const stored = opts.stored ?? new Map<string, Record<string, unknown>>();
  const writes: FakeDB["writes"] = [];
  const db: FakeDB = {
    name: opts.name ?? "chroma",
    ensureCollection: vi.fn().mockResolvedValue(undefined),
    describeCollection: vi.fn().mockResolvedValue(null),
    // Merging semantics, like Chroma's upsert: a stored row keeps the keys a
    // previous payload had unless it is deleted first.
    upsert: vi.fn().mockImplementation(async (collection: string, rows: Embedded[]) => {
      upserts.push({ collection, rows: rows.map((r) => ({ id: r.id })) });
      writes.push({ op: "upsert", ids: rows.map((r) => r.id) });
      for (const row of rows) {
        stored.set(row.id, { ...(stored.get(row.id) ?? {}), ...row.meta });
      }
    }),
    deleteByIds: vi.fn().mockImplementation(async (_collection: string, ids: string[]) => {
      writes.push({ op: "delete", ids });
      for (const id of ids) stored.delete(id);
    }),
    close: vi.fn().mockResolvedValue(undefined),
    upserts,
    metadataUpdates,
    stored,
    writes,
  };
  if (opts.identity) db.targetIdentity = () => opts.identity!;
  if (opts.canUpdateMetadata !== false) {
    db.updateMetadata = vi.fn().mockImplementation(
      async (
        collection: string,
        rows: { id: string; meta: Record<string, unknown> }[],
      ) => {
        metadataUpdates.push({ collection, rows });
        writes.push({ op: "update", ids: rows.map((r) => r.id) });
        // Chroma merges here too: the stored row is never replaced.
        for (const row of rows) {
          stored.set(row.id, { ...(stored.get(row.id) ?? {}), ...row.meta });
        }
      },
    );
  }
  return db;
}

async function setupPipelineWithFakes(
  dim = 4,
  hooks: {
    writeLockfile?: () => Promise<string>;
    canUpdateMetadata?: boolean;
    /** Rows the collection already holds, so a second run sees the first one's data. */
    stored?: Map<string, Record<string, unknown>>;
    /** The adapter's own name; the run's resolved DB name is what it must match. */
    dbName?: string;
    /** The destination the adapter reports (host:port, persist path, …). */
    identity?: string;
  } = {},
) {
  const db = makeFakeDb({
    canUpdateMetadata: hooks.canUpdateMetadata,
    stored: hooks.stored,
    name: hooks.dbName,
    identity: hooks.identity,
  });
  const provider = {
    name: "openai", // must match resolved.provider so the integrity check passes
    defaultModel: "fake-model",
    defaultBatchSize: 16,
    embed: vi.fn(async (texts: string[]) => ({
      vectors: texts.map(() => Array.from({ length: dim }, () => 0.1)),
      usage: { promptTokens: 0, totalTokens: 0 },
    })),
    dimensions: () => dim,
  };

  vi.doMock("../src/providers/index.js", async () => {
    const actual = (await vi.importActual("../src/providers/index.js")) as object;
    return { ...actual, resolveProvider: async () => provider };
  });
  vi.doMock("../src/vector-dbs/index.js", async () => {
    const actual = (await vi.importActual("../src/vector-dbs/index.js")) as object;
    return { ...actual, resolveVectorDb: async () => db };
  });
  if (hooks.writeLockfile) {
    vi.doMock("../src/lockfile.js", async () => {
      const actual = (await vi.importActual("../src/lockfile.js")) as object;
      return { ...actual, writeLockfile: hooks.writeLockfile };
    });
  } else {
    vi.doUnmock("../src/lockfile.js");
  }

  const { runPipeline } = await import("../src/embed/pipeline.js");
  return { runPipeline, provider, db };
}

describe("runPipeline", () => {
  it("embeds chunks on a fresh run, writes a lockfile, and upserts", async () => {
    const file = path.join(tmp, "doc.txt");
    await fsp.writeFile(file, "alpha beta gamma delta epsilon zeta eta theta iota kappa.");
    const { runPipeline, provider, db } = await setupPipelineWithFakes();

    const outcome = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(outcome.kind).toBe("embedded");
    if (outcome.kind !== "embedded") throw new Error("type guard");
    expect(outcome.addedCount).toBeGreaterThanOrEqual(1);
    expect(provider.embed).toHaveBeenCalled();
    expect(db.upsert).toHaveBeenCalledTimes(1);
    expect(db.ensureCollection).toHaveBeenCalledWith(expect.any(String), 4);
    expect(db.close).toHaveBeenCalledTimes(1);
    // Lockfile exists
    const lockfiles = (await fsp.readdir(path.join(tmp, ".auto-embed"))).filter(
      (entry) => entry.endsWith(".lock.json"),
    );
    expect(lockfiles.length).toBe(1);
    expect(lockfiles[0]).toMatch(/\.lock\.json$/);
  });

  it("returns upToDate without provider or db calls on a second run", async () => {
    const file = path.join(tmp, "doc.txt");
    await fsp.writeFile(file, "the quick brown fox jumps over the lazy dog.");
    {
      const { runPipeline } = await setupPipelineWithFakes();
      const r = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
      expect(r.kind).toBe("embedded");
    }
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r2 = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });
    expect(r2.kind).toBe("upToDate");
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("regenerates and captures every vector when export is explicitly requested", async () => {
    const file = path.join(tmp, "doc.txt");
    await fsp.writeFile(file, "the quick brown fox jumps over the lazy dog.");
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const captured = vi.fn(async (_rows: readonly unknown[]) => undefined);
    const result = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      captureVectors: captured,
    });

    expect(result.kind).toBe("embedded");
    expect(provider.embed).toHaveBeenCalled();
    expect(db.upsert).toHaveBeenCalled();
    expect(captured).toHaveBeenCalledTimes(1);
    expect(captured.mock.calls[0]![0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ vector: [0.1, 0.1, 0.1, 0.1] })]),
    );
  });

  it("only re-embeds changed chunks after a content edit", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# A\nhello world\n\n# B\nfoo bar\n");
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }
    // Edit one section only
    await fsp.writeFile(file, "# A\nhello world\n\n# B\nfoo bar baz quux\n");
    vi.resetModules();
    const { runPipeline, provider } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });
    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    // Only one batch with one chunk re-embedded — not both
    const callsWithTexts = provider.embed.mock.calls.flatMap((c) => c[0] as string[]);
    expect(callsWithTexts.length).toBeLessThan(2);
  });

  it("re-embeds only the inserted section after an insertion near the top", async () => {
    const file = path.join(tmp, "guide.md");
    const sections = Array.from(
      { length: 12 },
      (_, i) =>
        `## Section ${i + 1}\n\nParagraph ${i + 1} explains one topic in enough words to form ` +
        `a chunk of its own, with a second sentence so the tokenizer treats it as prose.`,
    );
    const doc = (bodies: string[]) => `# Guide\n\n${bodies.join("\n\n")}\n`;
    await fsp.writeFile(file, doc(sections));
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    await fsp.writeFile(
      file,
      doc([sections[0]!, "## Newcomer\n\nA short inserted section.", ...sections.slice(1)]),
    );
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(r.addedCount).toBe(1);
    expect(r.removedCount).toBe(0);
    expect(r.keptCount).toBe(12);
    const embeddedTexts = provider.embed.mock.calls.flatMap((c) => c[0] as string[]);
    expect(embeddedTexts).toHaveLength(1);
    expect(embeddedTexts[0]).toContain("A short inserted section.");
    expect(db.upsert).toHaveBeenCalledTimes(1);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    // The 12 retained rows shift position, so their payloads are refreshed in
    // place: one metadata write per shifted chunk, no second embedding.
    const refreshed = db.metadataUpdates.flatMap((u) => u.rows);
    expect(refreshed.length).toBeGreaterThan(0);
    expect(refreshed.every((row) => !embeddedTexts.some((t) => t.includes(row.id)))).toBe(true);
  });

  it("re-embeds only the inserted CSV row, not the rows below it", async () => {
    const file = path.join(tmp, "people.csv");
    await fsp.writeFile(file, "id,name\n1,Ada\n2,Alan\n");
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    await fsp.writeFile(file, "id,name\n0,Inserted\n1,Ada\n2,Alan\n");
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(r.addedCount).toBe(1);
    expect(r.removedCount).toBe(0);
    expect(r.keptCount).toBe(2);
    const embeddedTexts = provider.embed.mock.calls.flatMap((c) => c[0] as string[]);
    expect(embeddedTexts).toHaveLength(1);
    expect(embeddedTexts[0]).toContain("Inserted");
    expect(db.deleteByIds).not.toHaveBeenCalled();
    // Both retained rows moved down one, so both are refreshed in place with
    // their new row numbers — and only those two rows.
    const refreshed = db.metadataUpdates.flatMap((u) => u.rows);
    expect(refreshed).toHaveLength(2);
    const ada = refreshed.find((row) => (row.meta.columns as { name?: string }).name === "Ada");
    const alan = refreshed.find((row) => (row.meta.columns as { name?: string }).name === "Alan");
    expect(ada?.meta.row).toBe(2);
    expect(alan?.meta.row).toBe(3);
    expect(new Set(refreshed.map((row) => row.id)).size).toBe(2);
  });

  it("re-embeds nothing when sections are only reordered", async () => {
    const file = path.join(tmp, "doc.md");
    const sections = ["# A", "alpha body text", "# B", "beta body text", "# C", "gamma body text"];
    await fsp.writeFile(file, `${sections.join("\n")}\n`);
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    await fsp.writeFile(
      file,
      ["# C", "gamma body text", "# A", "alpha body text", "# B", "beta body text"].join("\n") + "\n",
    );
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(r.addedCount).toBe(0);
    expect(r.keptCount).toBe(3);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.deleteByIds).not.toHaveBeenCalled();
  });

  it("keeps idempotency when the checkout moves, lockfiles included", async () => {
    const first = path.join(tmp, "checkout-a");
    const second = path.join(tmp, "checkout-b");
    await fsp.mkdir(first, { recursive: true });
    await fsp.writeFile(
      path.join(first, "guide.md"),
      "# Guide\n\nKubernetes operates containers in a cluster.\n",
    );
    {
      process.chdir(first);
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file: "guide.md",
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    // A move (or a fresh clone of the same layout) carries .auto-embed along.
    // Copy rather than rename: Windows cannot rename the process' cwd.
    await fsp.cp(first, second, { recursive: true });
    process.chdir(second);
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file: "guide.md",
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("upToDate");
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("keeps two files with an identical section in separate rows", async () => {
    const shared = "# Guide\n\n## Install\n\nRun bun install to fetch the toolchain.\n";
    const a = path.join(tmp, "alpha.md");
    const b = path.join(tmp, "beta.md");
    await fsp.writeFile(a, shared);
    await fsp.writeFile(b, shared);

    const { runPipeline, db } = await setupPipelineWithFakes();
    const first = await runPipeline({
      file: "alpha.md",
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });
    const second = await runPipeline({
      file: "beta.md",
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(first.kind).toBe("embedded");
    expect(second.kind).toBe("embedded");
    const ids = db.upserts.flatMap((u) => u.rows.map((r) => r.id));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("deletes only its own rows when a shared section changes in one file", async () => {
    const shared = "# Guide\n\n## Install\n\nRun bun install to fetch the toolchain.\n";
    const a = path.join(tmp, "alpha.md");
    const b = path.join(tmp, "beta.md");
    await fsp.writeFile(a, shared);
    await fsp.writeFile(b, shared);
    {
      const { runPipeline } = await setupPipelineWithFakes();
      for (const file of ["alpha.md", "beta.md"]) {
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
      }
    }

    await fsp.writeFile(a, `${shared}\nAlso install the CLI shim.\n`);
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes();
    await runPipeline({
      file: "alpha.md",
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    // beta.md's row survives: only the stale alpha.md row is deleted.
    const deleted = db.deleteByIds.mock.calls.flatMap((c) => c[1] as string[]);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatch(/^[0-9a-f]{16}$/);
  });

  it("migrates a legacy absolute-path lockfile and deletes its stale rows", async () => {
    const source = path.join(tmp, "guide.md");
    await fsp.writeFile(source, "# Guide\n\nKubernetes schedules containers.\n");

    // Simulate an install from before the relative-key change: the lockfile is
    // named from the absolute path and its chunks come from the old hash.
    const legacyPath = legacyLockfilePathFor(source, tmp);
    await fsp.mkdir(path.dirname(legacyPath), { recursive: true });
    await fsp.writeFile(
      legacyPath,
      JSON.stringify({
        version: 1,
        sourcePath: source,
        sourceHash: await hashFile(source),
        chunkerVersion: "5",
        embeddingProvider: "openai",
        embeddingModel: "fake-model",
        dimensions: 4,
        collection: "guide",
        vectorDb: "chroma",
        planHash: hashPlan(
          heuristicPlan({ sourcePath: source, embeddingModel: "fake-model" }),
        ),
        chunks: [{ id: "0123456789abcdef", meta: {} }],
        timestamp: "2026-01-01T00:00:00.000Z",
      }),
    );

    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file: "guide.md",
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    // The old rows must actually go away, not be orphaned by the rename.
    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(provider.embed).toHaveBeenCalled();
    expect(r.removedCount).toBe(1);
    expect(db.deleteByIds).toHaveBeenCalledWith(expect.any(String), ["0123456789abcdef"]);
    // The legacy filename is retired so the next run is idempotent again.
    expect(await readLockfile(source, tmp)).not.toBeNull();
    expect(await readLegacyLockfile(source, tmp)).toBeNull();
  });

  it("refreshes a retained chunk's shifted metadata without re-embedding it", async () => {
    const file = path.join(tmp, "guide.md");
    const sections = Array.from(
      { length: 6 },
      (_, i) =>
        `## Section ${i + 1}\n\nParagraph ${i + 1} is long enough to stand alone as a chunk ` +
        `with a follow-up sentence of its own.`,
    );
    const doc = (bodies: string[]) => `# Guide\n\n${bodies.join("\n\n")}\n`;
    await fsp.writeFile(file, doc(sections));
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }
    const before = await readLockfile(file, tmp);
    const ingested = new Map(before!.chunks.map((c) => [c.id, c.meta]));

    // Insert above every existing section, so each retained chunk's position
    // counters shift while its text does not.
    await fsp.writeFile(
      file,
      doc([sections[0]!, "## Inserted\n\nA new section appears here.", ...sections.slice(1)]),
    );
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(r.keptCount).toBe(sections.length);
    // Only the inserted section was embedded; the retained ones only moved.
    const embeddedTexts = provider.embed.mock.calls.flatMap((c) => c[0] as string[]);
    expect(embeddedTexts).toHaveLength(1);

    // Their payloads were refreshed in place, so the database is not stale and
    // the lockfile agrees with it. The first section keeps index 0; the rest shift
    // by one, so exactly those get a metadata write.
    const refreshed = db.metadataUpdates.flatMap((u) => u.rows);
    expect(refreshed).toHaveLength(sections.length - 1);
    expect(db.upsert).toHaveBeenCalledTimes(1);

    const after = await readLockfile(file, tmp);
    for (const chunk of after!.chunks) {
      const was = ingested.get(chunk.id);
      if (!was) continue;
      if (was.sectionIndex === chunk.meta.sectionIndex) {
        expect(refreshed.some((row) => row.id === chunk.id)).toBe(false);
        continue;
      }
      expect(chunk.meta).toEqual(refreshed.find((row) => row.id === chunk.id)!.meta);
    }
  });

  it("drops a retired metadata key by deleting then re-upserting the chunk", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    const rows = new Map<string, Record<string, unknown>>();
    {
      const { runPipeline, db } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
      const [id] = [...db.stored.keys()];
      expect(db.stored.get(id!)!.owner).toBe("ada");
      // Carry the row into the next run: the collection keeps its state between
      // runs, and an empty fake would pass whether or not the delete happened.
      for (const [rowId, meta] of db.stored) rows.set(rowId, { ...meta });
    }

    // Same text and chunker version, so the ID survives; `owner` disappears from
    // the plan. The fake DB merges payload keys on upsert and update exactly like
    // Chroma does, so only a delete followed by an upsert can remove the key.
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes(4, { stored: rows });
    expect([...db.stored.values()][0]).toHaveProperty("owner");
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    if (r.kind !== "embedded") throw new Error("type guard");
    expect(r.keptCount).toBe(1);
    expect(provider.embed).toHaveBeenCalled();
    expect(db.metadataUpdates).toHaveLength(0);

    const [id] = [...db.stored.keys()];
    expect(db.stored.size).toBe(1);
    expect(db.stored.get(id!)).not.toHaveProperty("owner");
    expect(db.stored.get(id!)!.sourcePath).toBe(file);

    // The delete must precede the upsert that brings the row back.
    const retireOps = db.writes.filter(
      (w) => w.op !== "update" && w.ids.includes(id!),
    );
    expect(retireOps.map((w) => w.op)).toEqual(["delete", "upsert"]);
  });

  it("stops vouching for a deleted row when the replacement upsert fails", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
    }

    // The delete for the wholesale replacement succeeds, then the upsert fails:
    // the row is gone but the previous lockfile still describes it.
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes();
    db.upsert.mockRejectedValueOnce(new Error("db rejected the replacement"));
    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/db rejected the replacement/);

    const lock = await readLockfile(file);
    // Whatever the lock claims must still be in the collection, and the row it
    // no longer vouches for is recorded as still needing its replacement.
    for (const chunk of lock?.chunks ?? []) {
      expect(db.stored.has(chunk.id)).toBe(true);
    }
    expect(lock?.chunks ?? []).toHaveLength(0);
    expect(lock?.pending ?? []).toHaveLength(1);
  });

  it("stops vouching for a row whose delete lands but never comes back", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    const rows = new Map<string, Record<string, unknown>>();
    {
      const { runPipeline, db } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
      for (const [rowId, meta] of db.stored) rows.set(rowId, { ...meta });
    }

    // The delete reaches the server and is applied, then the call throws: a
    // dropped connection after the write. The row is gone and the process never
    // hears about it, so the lockfile must already have stopped listing it.
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes(4, { stored: rows });
    db.deleteByIds.mockImplementationOnce(async (_collection: string, ids: string[]) => {
      for (const id of ids) db.stored.delete(id);
      throw new Error("connection reset after delete");
    });
    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/connection reset after delete/);

    const lock = await readLockfile(file);
    expect(db.stored.size).toBe(0);
    expect(lock?.chunks ?? []).toHaveLength(0);
    expect(lock?.pending ?? []).toHaveLength(1);
  });

  it("replaces a row a previous run retracted but never replaced", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    const rows = new Map<string, Record<string, unknown>>();
    let lock: Lockfile | null = null;
    {
      const { runPipeline, db } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
      for (const [rowId, meta] of db.stored) rows.set(rowId, { ...meta });
      lock = await readLockfile(file);
    }

    // The state a run leaves when it retracts a row and then dies before the
    // delete is committed: the lockfile no longer lists the chunk but the
    // collection still holds the old payload, and `pending` records the intent.
    const retracted = lock!.chunks.map((c) => c.id);
    await writeLockfile({ ...lock!, chunks: [], pending: retracted });
    expect([...rows.values()][0]).toHaveProperty("owner");

    // The chunk now looks like an addition, so only `pending` can tell the run
    // that a plain upsert would merge the stale owner key back into the row.
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes(4, { stored: rows });
    const r = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    expect(r.kind).toBe("embedded");
    const [id] = [...db.stored.keys()];
    expect(db.stored.get(id!)).not.toHaveProperty("owner");
    expect(db.writes.filter((w) => w.ids.includes(id!)).map((w) => w.op)).toEqual([
      "delete",
      "upsert",
    ]);
    expect((await readLockfile(file))?.pending).toEqual([]);
  });

  it("keeps an orphaned pending ID when a later run retracts and then fails", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    let lock: Lockfile | null = null;
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
      lock = await readLockfile(file);
    }

    // A run retracted the real chunk and died before replacing it; a later source
    // edit dropped a second chunk whose row also still needs deleting. Both are
    // outstanding, and the second is in neither the plan nor the lock's chunks.
    const [real] = lock!.chunks.map((c) => c.id);
    const orphan = "bbbbbbbbbbbbbbbb";
    await writeLockfile({ ...lock!, chunks: [], pending: [real!, orphan] });

    // This run still produces the real chunk, so it retracts it again and fails on
    // the upsert: the write before its delete must keep the orphan pending, not
    // replace the list with only what this plan retracts.
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes();
    db.upsert.mockRejectedValueOnce(new Error("db rejected the replacement"));
    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/db rejected the replacement/);

    expect((await readLockfile(file))?.pending).toEqual(expect.arrayContaining([real, orphan]));
  });

  it("resumes a retried retarget after the batch it committed", async () => {
    const file = path.join(tmp, "retarget.md");
    await fsp.writeFile(file, "# A\nalpha\n\n# B\nbeta\n\n# C\ngamma\n");
    {
      const { runPipeline } = await setupPipelineWithFakes(4, { dbName: "chroma" });
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { batchSize: 1, concurrency: 1 },
      });
    }

    // The retarget to pgvector commits one batch and dies. Its checkpoint is for
    // that destination, so the retry must continue it rather than pay for the
    // batch again — a retarget used to reset on the strength of the old lockfile
    // alone, which stays in place until the run publishes.
    vi.resetModules();
    let attempts = 0;
    {
      const { runPipeline, db } = await setupPipelineWithFakes(4, { dbName: "pgvector" });
      db.upsert.mockImplementation(async () => {
        attempts++;
        if (attempts === 2) throw new Error("injected upsert failure");
      });
      await expect(
        runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
          overrides: { batchSize: 1, concurrency: 1 },
        }),
      ).rejects.toThrow(/injected upsert failure/);
    }

    vi.resetModules();
    const third = await setupPipelineWithFakes(4, { dbName: "pgvector" });
    const result = await third.runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
      overrides: { batchSize: 1, concurrency: 1 },
    });

    expect(result.kind).toBe("embedded");
    const texts = third.provider.embed.mock.calls.flatMap((call) => call[0] as string[]);
    expect(texts).toHaveLength(2);
    expect(texts.join("\n")).not.toContain("# A");
  });

  it("re-embeds into a new target instead of retiring from the old lockfile", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    let lock: Lockfile | null = null;
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { collection: "first", metadata: { owner: "ada" } },
      });
      lock = await readLockfile(file);
      expect(lock!.collection).toBe("first");
    }

    // The lock is keyed by source, so it still describes the "first" collection.
    // Retiring from it here would delete the same chunk in "second" because a
    // payload written elsewhere dropped `owner`; refreshing it in place would
    // touch a row that does not exist in "second".
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes();
    db.stored.set(lock!.chunks[0]!.id, { ...lock!.chunks[0]!.meta });
    await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      overrides: { collection: "second" },
    });

    // Nothing in that lock vouches for rows in "second", so retirement is not
    // derived from it; but whoever wrote the target's row is unknown, so every
    // row is replaced rather than merged into.
    const id = lock!.chunks[0]!.id;
    expect(db.upserts.flatMap((u) => u.rows.map((r) => r.id))).toEqual([id]);
    expect(db.writes.filter((w) => w.ids.includes(id)).map((w) => w.op)).toEqual(["delete", "upsert"]);
    expect((await readLockfile(file))?.pending ?? []).toEqual([]);
    expect((await readLockfile(file))?.collection).toBe("second");
  });

  it("re-embeds when the lockfile names another vector DB for the same collection", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    let lock: Lockfile | null = null;
    {
      const { runPipeline } = await setupPipelineWithFakes(4, { dbName: "chroma" });
      const first = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { collection: "docs" },
      });
      expect(first.kind).toBe("embedded");
      lock = await readLockfile(file);
      expect(lock!.vectorDb).toBe("chroma");
    }

    // Same source, same collection, another vector DB: the lock describes rows
    // that only exist in chroma, so nothing this run targets is up to date.
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes(4, { dbName: "pgvector" });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let second: Awaited<ReturnType<typeof runPipeline>>;
    try {
      second = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
        overrides: { collection: "docs" },
      });
      // The summary line names the collection, which did not change, so the run
      // has to say which DB it moved to.
      expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/retargeting .*chroma to pgvector/));
    } finally {
      stderr.mockRestore();
    }

    expect(second.kind).toBe("embedded");
    expect(provider.embed).toHaveBeenCalled();
    expect(db.upserts.flatMap((u) => u.rows.map((r) => r.id))).toEqual(
      lock!.chunks.map((c) => c.id),
    );
    expect((await readLockfile(file))?.vectorDb).toBe("pgvector");
  });

  it("completes a retarget past a checkpoint for a smaller chunk set", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    let lock: Lockfile | null = null;
    {
      const { runPipeline } = await setupPipelineWithFakes(4, { dbName: "pgvector" });
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
        overrides: { collection: "docs" },
      });
      lock = await readLockfile(file);
    }

    // An incremental pgvector run on a grown source committed only the new chunk
    // and died, leaving a job whose target set is that chunk alone. The job key
    // does not cover the chunk set, so returning to pgvector after a chroma run
    // finds it: the retarget writes every chunk, and the stale checkpoint must
    // not turn that into an integrity failure.
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n\n## More\n\nNodes run pods.\n");
    const grown = heuristicPlan({
      sourcePath: file,
      embeddingModel: "fake-model",
      overrides: { collection: "docs" },
    });
    vi.resetModules();
    {
      const { runPipeline } = await setupPipelineWithFakes(4, { dbName: "pgvector" });
      const outcome = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
        overrides: { collection: "docs" },
      });
      expect(outcome.kind).toBe("embedded");
      const chunkIds = (await readLockfile(file))!.chunks.map((c) => c.id);
      const spec = {
        sourcePath: file,
        sourceHash: await hashFile(file),
        planHash: hashPlan(grown),
        embeddingProvider: "openai",
        embeddingModel: "fake-model",
        dimensions: 4,
        collection: "docs",
        vectorDb: "pgvector",
        // The job key carries the destination, so a checkpoint written for this
        // server is the one the retarget has to find.
        target: lock!.target,
        chunkerVersion: "7",
        targetChunkIds: [chunkIds[chunkIds.length - 1]!],
        removedChunkIds: [],
      };
      const staleJobPath = jobManifestPathFor(spec, process.cwd());
      await fsp.mkdir(path.dirname(staleJobPath), { recursive: true });
      await fsp.writeFile(
        staleJobPath,
        JSON.stringify(
          {
            version: 1,
            jobKey: jobKeyFor(spec),
            sourcePath: file,
            sourceHash: spec.sourceHash,
            planHash: spec.planHash,
            embeddingProvider: "openai",
            embeddingModel: "fake-model",
            dimensions: 4,
            collection: "docs",
            vectorDb: "pgvector",
            target: spec.target,
            chunkerVersion: "7",
            targetChunkIds: spec.targetChunkIds,
            removedChunkIds: [],
            completedChunkIds: [],
            timestamp: new Date().toISOString(),
          },
          null,
          2,
        ),
      );
    }

    // Look, then return: the lock now names chroma, so this run is a retarget
    // whose target set is every chunk — wider than the checkpoint's.
    vi.resetModules();
    {
      const { runPipeline } = await setupPipelineWithFakes(4, { dbName: "chroma" });
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { collection: "docs" },
      });
    }
    vi.resetModules();
    const { runPipeline, db } = await setupPipelineWithFakes(4, { dbName: "pgvector" });
    const outcome = await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "pgvector" },
      overrides: { collection: "docs" },
    });

    expect(outcome.kind).toBe("embedded");
    expect(db.upserts.flatMap((u) => u.rows.map((r) => r.id))).toEqual(
      (await readLockfile(file))!.chunks.map((c) => c.id),
    );
  });

  it("clears a completed checkpoint for a row it deletes", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
    let chunkId = "";
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "ada" } },
      });
      chunkId = (await readLockfile(file))!.chunks[0]!.id;
    }

    // Another job for this source recorded this chunk as written and then died
    // before publishing its lockfile; the lockfile still lists it as replaced.
    const jobsDir = path.join(tmp, ".auto-embed", "jobs");
    await fsp.mkdir(jobsDir, { recursive: true });
    const stale = {
      version: 1 as const,
      jobKey: "a".repeat(64),
      sourcePath: file,
      sourceHash: "b".repeat(64),
      planHash: "c".repeat(64),
      embeddingProvider: "openai",
      embeddingModel: "fake-model",
      dimensions: 4,
      collection: "doc",
      vectorDb: "fake-db",
      chunkerVersion: "7",
      targetChunkIds: [chunkId],
      removedChunkIds: [],
      completedChunkIds: [chunkId],
      timestamp: new Date().toISOString(),
    };
    const stalePath = path.join(jobsDir, "stale.job.json");
    await fsp.writeFile(stalePath, JSON.stringify(stale, null, 2));
    // A file this cleanup cannot read belongs to no run it is responsible for: it
    // must not fail the run after the rows are already deleted.
    await fsp.writeFile(path.join(jobsDir, "unreadable.job.json"), "{ not json");

    // The plan no longer produces the chunk, so this run deletes its row: the
    // checkpoint that says it exists must not survive.
    await fsp.writeFile(file, "# Guide\n");
    await writeLockfile({ ...(await readLockfile(file))!, pending: [chunkId] });
    vi.resetModules();
    const { runPipeline } = await setupPipelineWithFakes();
    await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    const kept = await fsp.readdir(jobsDir).then((entries) => entries.filter((e) => e.endsWith(".job.json")));
    expect(kept).toContain("unreadable.job.json");
    for (const entry of kept.filter((e) => e !== "unreadable.job.json")) {
      const manifest = JSON.parse(await readFile(path.join(jobsDir, entry), "utf8"));
      expect(manifest.completedChunkIds).not.toContain(chunkId);
    }
  });

  it("re-embeds a row a retargeted delete removed, on a retry of an older plan", async () => {
    const file = path.join(tmp, "doc.md");
    await fsp.writeFile(
      file,
      "# Guide\n\n## Alpha\n\nKubernetes schedules containers in a cluster.\n\n## Beta\n\nPostgres indexes rows in a heap.\n",
    );
    const resolved = { provider: "openai" as const, model: "fake-model", apiKey: "k", db: "chroma" as const };
    const first = "Kubernetes schedules containers in a cluster.";
    const second = "Postgres indexes rows in a heap.";

    // The source is locked into one collection.
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({ file, config: {}, env: {}, resolved, overrides: { collection: "first" } });
    }

    // Plan 1 targets another collection and checkpoints the first record, then
    // fails on the second: its job manifest survives, still listing that record.
    {
      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes();
      // The first record commits and is checkpointed; the second is rejected.
      let call = 0;
      db.upsert.mockImplementation(async (collection: string, rows: Embedded[]) => {
        call += 1;
        if (call > 1) throw new Error("db rejected beta");
        for (const row of rows) db.stored.set(row.id, { ...row.meta });
      });
      await expect(
        runPipeline({
          file,
          config: {},
          env: {},
          resolved,
          overrides: { collection: "second", batchSize: 1, concurrency: 1 },
        }),
      ).rejects.toThrow(/db rejected beta/);
    }

    // Plan 2 targets the same collection with different metadata: it deletes that
    // record before its upsert, and the upsert is rejected, so the row is gone.
    {
      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes();
      const rows = new Map<string, Record<string, unknown>>();
      for (const id of (await readLockfile(file))!.chunks.map((c) => c.id)) rows.set(id, {});
      db.upsert.mockRejectedValueOnce(new Error("db rejected the replacement"));
      await expect(
        runPipeline({
          file,
          config: {},
          env: {},
          resolved,
          overrides: { collection: "second", metadata: { tag: "x" }, batchSize: 1, concurrency: 1 },
        }),
      ).rejects.toThrow(/db rejected the replacement/);
    }

    // Plan 1 retries. Its checkpoint must not still list the deleted row, or this
    // run skips it and writes a lockfile naming a vector that is not there.
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    await runPipeline({
      file,
      config: {},
      env: {},
      resolved,
      overrides: { collection: "second", batchSize: 1, concurrency: 1 },
    });

    const embedded = provider.embed.mock.calls.flatMap((call) => call[0] as string[]);
    expect(embedded.some((text) => text.includes(first))).toBe(true);
    expect(embedded.some((text) => text.includes(second))).toBe(true);
    expect(db.stored.size).toBeGreaterThanOrEqual(2);
  });

  it("re-embeds retained chunks when the adapter cannot refresh metadata", async () => {
    const file = path.join(tmp, "guide.md");
    const sections = Array.from(
      { length: 4 },
      (_, i) =>
        `## Section ${i + 1}\n\nParagraph ${i + 1} is long enough to stand alone as a chunk ` +
        `with a follow-up sentence of its own.`,
    );
    const doc = (bodies: string[]) => `# Guide\n\n${bodies.join("\n\n")}\n`;
    await fsp.writeFile(file, doc(sections));
    {
      const { runPipeline } = await setupPipelineWithFakes();
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }

    await fsp.writeFile(
      file,
      doc([sections[0]!, "## Inserted\n\nA new section appears here.", ...sections.slice(1)]),
    );
    vi.resetModules();
    const { runPipeline, provider, db } = await setupPipelineWithFakes(4, {
      canUpdateMetadata: false,
    });
    await runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
    });

    // No metadata channel, so the shifted chunks are rewritten instead of left
    // with stale position counters.
    const embeddedTexts = provider.embed.mock.calls.flatMap((c) => c[0] as string[]);
    expect(embeddedTexts.length).toBeGreaterThan(1);
    expect(db.metadataUpdates).toHaveLength(0);
  });

  it("refuses to mix dimensions when the model dim changes", async () => {
    const file = path.join(tmp, "doc.txt");
    await fsp.writeFile(file, "hello world content for dimension test.");
    {
      const { runPipeline } = await setupPipelineWithFakes(4);
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
    }
    vi.resetModules();
    const { runPipeline } = await setupPipelineWithFakes(8); // different dim!
    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/dimensions changed/);
  });

  it("refuses if the existing collection dim differs from the model dim", async () => {
    const file = path.join(tmp, "doc.txt");
    await fsp.writeFile(file, "small content for the collection-dim guard.");
    const db = makeFakeDb();
    db.describeCollection.mockResolvedValue({ dim: 999 });
    const provider = {
      name: "fake",
      defaultModel: "fake-model",
      defaultBatchSize: 16,
      embed: vi.fn(async () => ({ vectors: [], usage: { promptTokens: 0, totalTokens: 0 } })),
      dimensions: () => 4,
    };
    vi.doMock("../src/providers/index.js", async () => {
      const actual = (await vi.importActual("../src/providers/index.js")) as object;
      return { ...actual, resolveProvider: async () => provider };
    });
    vi.doMock("../src/vector-dbs/index.js", async () => {
      const actual = (await vi.importActual("../src/vector-dbs/index.js")) as object;
      return { ...actual, resolveVectorDb: async () => db };
    });
    const { runPipeline } = await import("../src/embed/pipeline.js");
    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/dim 999.*dim 4/);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it("resumes after the last committed batch without re-embedding it", async () => {
    const file = path.join(tmp, "resume.md");
    await fsp.writeFile(file, "# A\nalpha\n\n# B\nbeta\n\n# C\ngamma\n");
    const first = await setupPipelineWithFakes();
    let upsertAttempt = 0;
    first.db.upsert.mockImplementation(async () => {
      upsertAttempt++;
      if (upsertAttempt === 2) throw new Error("injected upsert failure");
    });

    await expect(
      first.runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { batchSize: 1, concurrency: 1 },
      }),
    ).rejects.toThrow(/injected upsert failure/);
    expect(first.db.close).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toHaveLength(1);

    vi.resetModules();
    const second = await setupPipelineWithFakes();
    const result = await second.runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      overrides: { batchSize: 1, concurrency: 1 },
    });

    expect(result.kind).toBe("embedded");
    const resumedTexts = second.provider.embed.mock.calls.flatMap((call) => call[0] as string[]);
    expect(resumedTexts).toHaveLength(2);
    expect(resumedTexts.join("\n")).not.toContain("# A");
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toEqual([]);
  });

  it("defers removed-chunk deletion until replacement upserts succeed", async () => {
    const file = path.join(tmp, "replace.md");
    await fsp.writeFile(file, "# A\nkeep\n\n# B\nold value\n");
    {
      const first = await setupPipelineWithFakes();
      await first.runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { batchSize: 1, concurrency: 1 },
      });
    }

    await fsp.writeFile(file, "# A\nkeep\n\n# B\nnew value\n");
    vi.resetModules();
    const second = await setupPipelineWithFakes();
    second.db.upsert.mockRejectedValue(new Error("replacement upsert failed"));
    await expect(
      second.runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { batchSize: 1, concurrency: 1 },
      }),
    ).rejects.toThrow(/replacement upsert failed/);
    expect(second.db.deleteByIds).not.toHaveBeenCalled();
  });

  it("resumes after a final lockfile-write failure without new provider calls", async () => {
    const file = path.join(tmp, "lock-failure.md");
    await fsp.writeFile(file, "# A\nalpha\n\n# B\nbeta\n");
    const failedWrite = vi.fn(async () => {
      throw new Error("injected lockfile failure");
    });
    const first = await setupPipelineWithFakes(4, { writeLockfile: failedWrite });
    await expect(
      first.runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { batchSize: 1, concurrency: 1 },
      }),
    ).rejects.toThrow(/injected lockfile failure/);
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toHaveLength(1);

    vi.resetModules();
    const second = await setupPipelineWithFakes();
    const result = await second.runPipeline({
      file,
      config: {},
      env: {},
      resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      overrides: { batchSize: 1, concurrency: 1 },
    });
    expect(result.kind).toBe("embedded");
    expect(second.provider.embed).not.toHaveBeenCalled();
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toEqual([]);
  });

  it("preserves the primary pipeline error when cleanup also fails", async () => {
    const file = path.join(tmp, "cleanup.txt");
    await fsp.writeFile(file, "cleanup failure test");
    const { runPipeline, db } = await setupPipelineWithFakes();
    db.describeCollection.mockResolvedValue({ dim: 999 });
    db.close.mockRejectedValue(new Error("close also failed"));

    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/dim 999.*dim 4/);
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it("surfaces a cleanup failure after otherwise successful ingestion", async () => {
    const file = path.join(tmp, "cleanup-success.txt");
    await fsp.writeFile(file, "cleanup success-path test");
    const { runPipeline, db } = await setupPipelineWithFakes();
    db.close.mockRejectedValue(new Error("close failed"));

    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toMatchObject({ exitCode: 4, message: expect.stringMatching(/failed to close/i) });
  });

  it("checkpoints no vectors and closes the DB when interrupted before embedding", async () => {
    const file = path.join(tmp, "interrupt.txt");
    await fsp.writeFile(file, "interrupt test");
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const controller = new AbortController();
    // The signal lands while the first batch is with the provider, so the run
    // stops after the database is open — the state a real Ctrl-C leaves.
    provider.embed.mockImplementationOnce(async (texts: string[]) => {
      controller.abort();
      return {
        vectors: texts.map(() => [0.1, 0.1, 0.1, 0.1]),
        usage: { promptTokens: 0, totalTokens: 0 },
      };
    });

    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        signal: controller.signal,
      }),
    ).rejects.toThrow(/interrupted/i);
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toHaveLength(1);
    expect(await readLockfile(file)).toBeNull();
    // The lease is released on the way out, so the next run is not blocked.
    // The epoch floor beside the leases is bookkeeping meant to persist: it is
    // what stops a later run from reissuing an epoch a paused one still holds.
    expect(
      (await fsp.readdir(path.join(tmp, ".auto-embed"))).filter(
        (n) => n.includes(".run.lock") && !n.endsWith(".floor"),
      ),
    ).toEqual([]);
  });

  it("stops before opening a database when the signal is already aborted", async () => {
    const file = path.join(tmp, "interrupt-early.txt");
    await fsp.writeFile(file, "interrupt test");
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const controller = new AbortController();
    controller.abort();

    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        signal: controller.signal,
      }),
    ).rejects.toThrow(/interrupted/i);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.ensureCollection).not.toHaveBeenCalled();
    expect(db.close).not.toHaveBeenCalled();
  });

  it("closes the DB and keeps resumable state after a provider failure", async () => {
    const file = path.join(tmp, "provider-failure.txt");
    await fsp.writeFile(file, "provider failure test");
    const { runPipeline, provider, db } = await setupPipelineWithFakes();
    const failure = Object.assign(new Error("provider rejected input"), { retryable: false });
    provider.embed.mockRejectedValue(failure);

    await expect(
      runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      }),
    ).rejects.toThrow(/provider rejected input/);
    expect(db.close).toHaveBeenCalledTimes(1);
    expect(await fsp.readdir(path.join(tmp, ".auto-embed", "jobs"))).toHaveLength(1);
  });

  describe("destination identity (SEF-15)", () => {
    const twoSections = "# Guide\n\n## A\n\nKubernetes schedules containers in a cluster.\n\n## B\n\nPostgres stores rows in tables.\n";
    const oneSection = "# Guide\n\n## A\n\nKubernetes schedules containers in a cluster.\n";

    it("re-embeds into a repointed server instead of deleting that server's rows", async () => {
      const file = path.join(tmp, "guide.md");
      await fsp.writeFile(file, twoSections);
      let oldIds: string[] = [];
      let oldTarget = "";
      {
        const { runPipeline } = await setupPipelineWithFakes(4, {
          identity: "http://chroma-a:8000",
        });
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
        const lock = (await readLockfile(file))!;
        oldIds = lock.chunks.map((c) => c.id);
        oldTarget = lock.target!;
      }

      // The operator repoints CHROMA_URL at another server and drops section B.
      // Nothing here says server B ever held section B's row.
      await fsp.writeFile(file, oneSection);
      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes(4, {
        identity: "http://chroma-b:8000",
      });
      const r = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });

      const lock = (await readLockfile(file))!;
      const currentIds = new Set(lock.chunks.map((c) => c.id));
      const superseded = oldIds.filter((id) => !currentIds.has(id));
      expect(superseded).toHaveLength(1);
      expect(r.kind).toBe("embedded");
      // The old lockfile's removed ID is not deleted on the new server…
      const deleted = db.deleteByIds.mock.calls.flatMap((call) => call[1] as string[]);
      expect(deleted).not.toContain(superseded[0]);
      // …and the retained chunk is written there even though its ID survived.
      expect(db.upserts.flatMap((u) => u.rows.map((row) => row.id))).toContain(
        [...currentIds][0],
      );
      expect(lock.target).toBe(targetFingerprint(db as unknown as VectorDB));
      expect(lock.target).not.toBe(oldTarget);
    });

    it("reports the same server as up to date and records its fingerprint", async () => {
      const file = path.join(tmp, "same-server.md");
      await fsp.writeFile(file, twoSections);
      {
        const { runPipeline } = await setupPipelineWithFakes(4, { identity: "srv:8000" });
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
      }
      vi.resetModules();
      const { runPipeline, provider, db } = await setupPipelineWithFakes(4, {
        identity: "srv:8000",
      });
      const r = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
      expect(r.kind).toBe("upToDate");
      expect(provider.embed).not.toHaveBeenCalled();
      expect((await readLockfile(file))!.target).toBe(targetFingerprint(db as unknown as VectorDB));
    });

    it("never turns a version 1 retraction into a delete on another destination", async () => {
      const file = path.join(tmp, "v1-pending.md");
      await fsp.writeFile(file, twoSections);
      // The retraction the interesting case is about: an ID the *new* plan also
      // emits, taken from the generated chunk set rather than made up.
      let emitted = "";
      // A second retraction the current plan never emits.
      const stray = "ffffffffffffffff";
      {
        const { runPipeline } = await setupPipelineWithFakes();
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
          overrides: { collection: "docs" },
        });
        const lock = (await readLockfile(file))!;
        emitted = lock.chunks[0]!.id;
        // A 1.x lock whose deletes were recorded but never confirmed. It names
        // no destination, so this says only that the rows were meant to go.
        await writeLockfile({
          ...lock,
          version: 1 as unknown as 2,
          target: undefined,
          pending: [emitted, stray],
        });
      }

      // The next run targets another collection, where rows with those IDs are
      // live: a retraction of unknown origin must not delete either of them.
      const stored = new Map<string, Record<string, unknown>>([
        [emitted, { sourcePath: "x" }],
        [stray, { sourcePath: "x" }],
      ]);
      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes(4, {
        identity: "srv:8000",
        stored,
      });
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { collection: "other" },
      });

      const lock = (await readLockfile(file))!;
      // The ID this case is about really is emitted by the plan that just ran,
      // so a filter on "the new plan emits it" would have dropped the record.
      expect(lock.chunks.map((chunk) => chunk.id)).toContain(emitted);
      expect(lock.pending ?? []).toEqual([]);
      // Both records travel on, and neither authorized a delete here.
      expect([...(lock.legacyPending ?? [])].sort()).toEqual([emitted, stray].sort());
      expect(stored.has(emitted)).toBe(true);
      expect(stored.has(stray)).toBe(true);
      // The emitted ID may legitimately pass through delete-then-upsert, because
      // this run rewrites it here; the stray one must never be touched.
      for (const call of db.deleteByIds.mock.calls) {
        expect(call[1] as string[]).not.toContain(stray);
      }
    });

    it("re-embeds a version 1 lockfile rather than trust a destination it cannot name", async () => {
      const file = path.join(tmp, "v1-lock.md");
      await fsp.writeFile(file, twoSections);
      let oldIds: string[] = [];
      {
        const { runPipeline } = await setupPipelineWithFakes();
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
        const lock = (await readLockfile(file))!;
        oldIds = lock.chunks.map((c) => c.id);
        // Exactly what a 1.x/2.0 build left behind: no fingerprint, and a chunk
        // set this run no longer produces in full.
        await writeLockfile({ ...lock, version: 1 as unknown as 2, target: undefined });
      }
      await fsp.writeFile(file, oneSection);

      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes(4, { identity: "srv:8000" });
      const r = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });

      const lock = (await readLockfile(file))!;
      const currentIds = new Set(lock.chunks.map((c) => c.id));
      const superseded = oldIds.filter((id) => !currentIds.has(id));
      expect(superseded).toHaveLength(1);
      // Unknown identity means re-embed, never a delete on a server it cannot prove.
      expect(r.kind).toBe("embedded");
      const deleted = db.deleteByIds.mock.calls.flatMap((call) => call[1] as string[]);
      expect(deleted).not.toContain(superseded[0]);
      expect(lock.version).toBe(2);
      expect(lock.target).toBe(targetFingerprint(db as unknown as VectorDB));
    });
  });

  describe("run ownership (SEF-16)", () => {
    it("lets the second run of one source start only after the first published", async () => {
      const file = path.join(tmp, "shared.md");
      await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
      const { runPipeline, provider, db } = await setupPipelineWithFakes();
      const real = provider.embed.getMockImplementation() as (
        texts: string[],
      ) => Promise<{ vectors: number[][]; usage: { promptTokens: number; totalTokens: number } }>;
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let entered!: () => void;
      const inEmbed = new Promise<void>((resolve) => {
        entered = resolve;
      });
      provider.embed.mockImplementationOnce(async (texts: string[]) => {
        entered();
        await gate;
        return real(texts);
      });

      const first = runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
      // The first run is paused mid-embed with its lockfile not yet written.
      await inEmbed;
      const second = runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });
      // Long enough for an unserialised second run to reach its own embed call.
      await new Promise((resolve) => setTimeout(resolve, 300));
      open();
      const [a, b] = await Promise.all([first, second]);

      expect(a.kind).toBe("embedded");
      // Without a lease the second run reads the pre-run state and embeds the same
      // chunks a second time; with one it starts from what the first published.
      expect(b.kind).toBe("upToDate");
      expect(provider.embed).toHaveBeenCalledTimes(1);
      expect(db.upserts).toHaveLength(1);
    });
  });

  describe("durable refresh intent (SEF-17)", () => {
    it("replaces a row an interrupted refresh left inconsistent", async () => {
      const file = path.join(tmp, "refresh.md");
      await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
      let lock: Lockfile | null = null;
      {
        const { runPipeline } = await setupPipelineWithFakes();
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
        lock = await readLockfile(file);
      }
      const [id] = lock!.chunks.map((c) => c.id);
      const lockedMeta = lock!.chunks[0]!.meta;
      // The run refreshed the row in place with a plan that added a key, then died
      // before its final write. The lockfile records the old payload (no `owner`)
      // and the only evidence of the write is the intent. Restoring the old plan
      // makes plan metadata and lockfile agree exactly — which is why the intent
      // has to be acted on, and why a merge cannot repair it: `owner` is in the
      // collection and in neither the plan nor the lockfile.
      const stored = new Map([[id!, { ...lockedMeta, owner: "bob" }]]);
      await writeLockfile({ ...lock!, pendingRefresh: [id!] });

      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes(4, { stored });
      const r = await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
      });

      // Not "up to date": the abandoned refresh is repaired, not blessed, and it
      // is repaired by replacing the row so no merged-in key survives.
      expect(r.kind).toBe("embedded");
      expect(db.writes.filter((w) => w.ids.includes(id!)).map((w) => w.op)).toEqual([
        "delete",
        "upsert",
      ]);
      expect(db.stored.get(id!)).not.toHaveProperty("owner");
      expect((await readLockfile(file))!.pendingRefresh).toEqual([]);
    });

    it("carries a refresh intent this run does not queue", async () => {
      const file = path.join(tmp, "carry.md");
      const doc = (body: string) =>
        `# Guide\n\n## A\n\nKubernetes schedules containers in a cluster.\n\n## B\n\n${body}\n`;
      await fsp.writeFile(file, doc("Postgres stores rows in tables."));
      let lock: Lockfile | null = null;
      {
        const { runPipeline } = await setupPipelineWithFakes();
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        });
        lock = await readLockfile(file);
      }
      const ids = lock!.chunks.map((c) => c.id);
      expect(ids).toHaveLength(2);
      const [first, second] = ids as [string, string];
      // An interrupted run owes a refresh for the second chunk, which this run's
      // plan no longer produces — so this run queues no refresh of its own. The
      // interim write must not drop an intent it did not resolve.
      await writeLockfile({ ...lock!, pendingRefresh: [second] });

      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes();
      // This run queues a refresh of its own (A gained a metadata key) and then
      // fails, leaving only the interim write behind.
      db.updateMetadata!.mockRejectedValueOnce(new Error("db rejected the refresh"));
      await expect(
        runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
          overrides: { metadata: { owner: "bob" } },
        }),
      ).rejects.toThrow(/db rejected the refresh/);

      const during = await readLockfile(file);
      // Both intents survive: the one this run carried out and failed on, and the
      // one it never queued because its chunk is no longer in the plan.
      expect(during!.pendingRefresh).toEqual(expect.arrayContaining([first, second]));
    });

    it("writes the refresh intent before the metadata write", async () => {
      const file = path.join(tmp, "refresh-order.md");
      await fsp.writeFile(file, "# Guide\n\nKubernetes schedules containers in a cluster.\n");
      {
        const { runPipeline } = await setupPipelineWithFakes();
        await runPipeline({
          file,
          config: {},
          env: {},
          resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
          overrides: { metadata: { owner: "ada" } },
        });
      }
      const id = (await readLockfile(file))!.chunks[0]!.id;

      vi.resetModules();
      const { runPipeline, db } = await setupPipelineWithFakes();
      const seenDuringRefresh: string[][] = [];
      db.updateMetadata = vi.fn(async () => {
        const during = await readLockfile(file);
        seenDuringRefresh.push(during?.pendingRefresh ?? []);
      });
      await runPipeline({
        file,
        config: {},
        env: {},
        resolved: { provider: "openai", model: "fake-model", apiKey: "k", db: "chroma" },
        overrides: { metadata: { owner: "bob" } },
      });

      // The write that survives a crash between refresh and publish already names
      // what the refresh owes, and the completed run clears it.
      expect(seenDuringRefresh).toEqual([[id]]);
      expect((await readLockfile(file))!.pendingRefresh).toEqual([]);
    });
  });
});
