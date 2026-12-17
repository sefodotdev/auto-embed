import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSync } from "../src/embed/sync.js";
import { isAutoEmbedError } from "../src/errors.js";
import { lockfilePathFor, readLockfile, runLockPathFor } from "../src/lockfile.js";
import { manifestPathFor, readManifest } from "../src/manifest.js";
import { heuristicPlan } from "../src/plan/heuristic.js";
import { EmbedPlan } from "../src/plan/schema.js";

/**
 * Both seams are swapped through a holder rather than `vi.doMock` + re-import:
 * a single test drives two syncs, and a second module instance would hand the
 * pipeline a different fake than the one the assertions look at.
 */
const fake = vi.hoisted(() => ({
  db: null as null | Record<string, unknown>,
  provider: null as null | Record<string, unknown>,
}));

vi.mock("../src/providers/index.js", async () => {
  const actual = (await vi.importActual("../src/providers/index.js")) as object;
  return { ...actual, resolveProvider: async () => fake.provider };
});
vi.mock("../src/vector-dbs/index.js", async () => {
  const actual = (await vi.importActual("../src/vector-dbs/index.js")) as object;
  return { ...actual, resolveVectorDb: async () => fake.db };
});

let tmp: string;
let cwd: string;

beforeEach(async () => {
  // realpath so the directory has one spelling: macOS reaches os.tmpdir() through
  // the /var symlink, and .auto-embed written from process.cwd() must be found
  // by a read that used the mkdtemp() string.
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-sync-")));
  cwd = process.cwd();
  process.chdir(tmp);
  // A test that only needs call counts can rely on this default pair; one that
  // inspects stored rows installs its own.
  installFakes();
});

afterEach(async () => {
  process.chdir(cwd);
  await fsp.rm(tmp, { recursive: true, force: true });
  fake.db = null;
  fake.provider = null;
});

const MODEL = "text-embedding-3-small";
const COLLECTION = "handbook";

interface FakeDb {
  name: string;
  rows: Map<string, string>;
  /** sourcePath each stored row carries in its metadata, for the orphan scan. */
  sourcePaths: Map<string, string>;
  ensureCollection: ReturnType<typeof vi.fn>;
  describeCollection: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  deleteByIds: ReturnType<typeof vi.fn>;
  scan: ReturnType<typeof vi.fn>;
  deleteNativeIds: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  /** The destination the adapter reports; absent means it reports none. */
  targetIdentity?: () => string;
}

function installFakes(
  // Must match MODEL_DIMENSIONS for MODEL: the preview derives a model's
  // dimension from the same table the real run's provider reads.
  dim = 1536,
  store?: Map<string, string>,
  sourcePaths = new Map<string, string>(),
  nativeRows: Array<{ id: string; nativeId: string | number; sourcePath?: string }> = [],
  // The adapter's own name, which is what a lockfile records as its target.
  dbName = "chroma",
): { db: FakeDb; provider: { embed: ReturnType<typeof vi.fn> } } {
  const rows = store ?? new Map<string, string>();
  const db: FakeDb = {
    name: dbName,
    rows,
    sourcePaths,
    ensureCollection: vi.fn().mockResolvedValue(undefined),
    describeCollection: vi.fn().mockResolvedValue(null),
    upsert: vi.fn(
      async (collection: string, batch: Array<{ id: string; meta?: Record<string, unknown> }>) => {
        for (const row of batch) {
          rows.set(row.id, collection);
          const sourcePath = row.meta?.sourcePath;
          if (typeof sourcePath === "string") sourcePaths.set(row.id, sourcePath);
        }
      },
    ),
    deleteByIds: vi.fn(async (_collection: string, ids: string[]) => {
      for (const id of ids) {
        rows.delete(id);
        sourcePaths.delete(id);
      }
    }),
    scan: vi.fn(async () => [
      ...[...rows.keys()].map((id) => ({ id, sourcePath: sourcePaths.get(id) })),
      ...nativeRows,
    ]),
    deleteNativeIds: vi.fn(async (_collection: string, ids: Array<string | number>) => {
      for (const id of ids) {
        const index = nativeRows.findIndex((row) => row.nativeId === id);
        if (index >= 0) nativeRows.splice(index, 1);
      }
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const provider = {
    name: "openai",
    defaultModel: MODEL,
    defaultBatchSize: 16,
    embed: vi.fn(async (texts: string[]) => ({
      vectors: texts.map(() => Array.from({ length: dim }, () => 0.1)),
      usage: { promptTokens: 0, totalTokens: 0 },
    })),
    dimensions: () => dim,
  };
  fake.db = db as unknown as Record<string, unknown>;
  fake.provider = provider as unknown as Record<string, unknown>;
  return { db, provider };
}

function planFor(file: string, collection = COLLECTION): EmbedPlan {
  return heuristicPlan({
    sourcePath: file,
    embeddingModel: MODEL,
    db: "chroma",
    overrides: { collection, chunkSize: 64, overlap: 0 },
  });
}

function syncInput(files: string[], opts: Record<string, unknown> = {}) {
  return {
    files: files.map((file) => ({ file, plan: planFor(file) })),
    collection: COLLECTION,
    config: {},
    env: {},
    resolved: { provider: "openai", model: MODEL, apiKey: "k", db: "chroma" },
    ...opts,
  } as Parameters<typeof runSync>[0];
}

async function writeSource(name: string, body: string): Promise<string> {
  await fsp.mkdir(path.dirname(path.join(tmp, name)), { recursive: true });
  await fsp.writeFile(path.join(tmp, name), body);
  return name;
}

async function manifestSourcePaths(collection = COLLECTION): Promise<string[]> {
  const manifest = await readManifest(collection, "chroma", tmp);
  return (manifest?.sources ?? []).map((source) => source.sourcePath).sort();
}

async function lockIds(name: string): Promise<string[]> {
  const lock = await readLockfile(path.join(tmp, name), tmp);
  return lock!.chunks.map((chunk) => chunk.id);
}

describe("runSync", () => {
  it("prunes only the removed source's vectors and leaves the rest untouched", async () => {
    await writeSource("a.md", "# A\n\nalpha body text for the first document.\n");
    await writeSource("b.md", "# B\n\nbeta body text for the second document.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));
    expect(first.db.rows.size).toBe(2);
    const aIds = await lockIds("a.md");
    const bIds = await lockIds("b.md");
    expect(await manifestSourcePaths()).toEqual(["a.md", "b.md"]);

    await fsp.rm(path.join(tmp, "b.md"));
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));

    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(report.vectorsDeleted).toBe(bIds.length);
    expect(db.deleteByIds).toHaveBeenCalledTimes(1);
    expect(db.deleteByIds.mock.calls[0]![1]).toEqual(bIds);
    for (const id of bIds) expect(db.rows.has(id)).toBe(false);
    for (const id of aIds) expect(db.rows.has(id)).toBe(true);
    expect(await manifestSourcePaths()).toEqual(["a.md"]);
  });

  it("treats a moved file with different content as remove plus add, never a rename", async () => {
    await writeSource("old.md", "# Old\n\ncontent that will not survive the move.\n");
    await runSync(syncInput(["old.md"]));
    await fsp.rm(path.join(tmp, "old.md"));
    await writeSource("moved.md", "# New\n\nentirely different content at the new path.\n");

    const { db } = installFakes();
    const report = await runSync(syncInput(["moved.md"], { prune: true, scopes: [tmp] }));

    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "moved.md", status: "added" }),
    ]);
    expect(report.renames).toEqual([]);
    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["old.md"]);
    expect(db.deleteByIds).toHaveBeenCalledTimes(1);
    expect(await manifestSourcePaths()).toEqual(["moved.md"]);
  });

  it("reports a likely rename without reconciling it", async () => {
    const body = "# Same\n\nidentical bytes at both paths.\n";
    await writeSource("docs/original.md", body);
    await runSync(syncInput(["docs/original.md"]));
    await fsp.rm(path.join(tmp, "docs/original.md"));
    await writeSource("docs/copied.md", body);

    const { db } = installFakes();
    const report = await runSync(syncInput(["docs/copied.md"]));

    expect(report.renames).toEqual([{ from: "docs/original.md", to: "docs/copied.md" }]);
    expect(report.missing.map((entry) => entry.sourcePath)).toEqual(["docs/original.md"]);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await manifestSourcePaths()).toEqual(["docs/copied.md", "docs/original.md"]);
  });

  it("reports a missing source without --prune and changes nothing", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    await runSync(syncInput(["a.md", "b.md"]));
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const before = await fsp.readFile(manifestPath, "utf8");
    await fsp.rm(path.join(tmp, "b.md"));

    const { db } = installFakes();
    const report = await runSync(syncInput(["a.md"]));

    expect(report.missing.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(report.pruned).toEqual([]);
    expect(report.vectorsDeleted).toBe(0);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
  });

  it("leaves vectors and manifest untouched when an upsert fails", async () => {
    await writeSource("a.md", "# A\n\noriginal body text.\n");
    await runSync(syncInput(["a.md"]));
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const before = await fsp.readFile(manifestPath, "utf8");
    await writeSource("a.md", "# A\n\nrewritten body text that must not be committed.\n");

    const { db } = installFakes();
    db.upsert.mockRejectedValueOnce(new Error("provider exploded"));
    await expect(runSync(syncInput(["a.md"]))).rejects.toThrow("provider exploded");

    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("keeps one manifest per collection so two collections never interfere", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    expect(manifestPathFor("handbook", "chroma", tmp)).not.toBe(
      manifestPathFor("manual", "chroma", tmp),
    );

    await runSync(syncInput(["a.md"]));
    await runSync({
      ...syncInput([]),
      files: [{ file: "b.md", plan: planFor("b.md", "manual") }],
      collection: "manual",
    });

    expect(await manifestSourcePaths()).toEqual(["a.md"]);
    expect(await manifestSourcePaths("manual")).toEqual(["b.md"]);

    // Pruning one collection must not reach into the other's manifest.
    await fsp.rm(path.join(tmp, "b.md"));
    const report = await runSync({
      ...syncInput([]),
      collection: "manual",
      prune: true,
      scopes: [tmp],
    });
    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(await manifestSourcePaths()).toEqual(["a.md"]);
    expect(await manifestSourcePaths("manual")).toEqual([]);
  });

  it("is a no-op on a second run, with zero provider calls", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const before = await fsp.readFile(manifestPath, "utf8");

    const { db, provider } = installFakes();
    const report = await runSync(syncInput(["a.md"]));

    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "unchanged", embeddedCount: 0 }),
    ]);
    expect(report.tokensReused).toBeGreaterThan(0);
    expect(report.usdSaved).toBeGreaterThan(0);
    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
  });

  it("refuses to prune when no manifest exists", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const { db } = installFakes();

    const error = await runSync(syncInput(["a.md"], { prune: true })).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(1);
    expect(error.hint).toMatch(/without --prune/);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await readManifest(COLLECTION, "chroma", tmp)).toBeNull();
  });

  it("re-embeds a source that is pruned and then comes back", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text that returns one day.\n");
    await runSync(syncInput(["a.md", "b.md"]));
    await fsp.rm(path.join(tmp, "b.md"));
    await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));

    // Pruning drops the vectors *and* the lockfile, so the same bytes coming
    // back must re-embed instead of looking up to date.
    await writeSource("b.md", "# B\n\nbeta body text that returns one day.\n");
    const { db, provider } = installFakes();
    const report = await runSync(syncInput(["a.md", "b.md"]));

    expect(provider.embed).toHaveBeenCalled();
    expect(report.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourcePath: "b.md", status: "added" }),
      ]),
    );
    const restored = await lockIds("b.md");
    expect(restored.every((id) => db.rows.has(id))).toBe(true);
    expect(await manifestSourcePaths()).toEqual(["a.md", "b.md"]);
  });

  it("deletes the vectors a source left behind in a collection it returns to", async () => {
    await writeSource("a.md", "# A\n\nfirst wording of the document body.\n");
    await runSync(syncInput(["a.md"]));
    const v1Ids = await lockIds("a.md");

    await writeSource("a.md", "# A\n\ncompletely rewritten wording, nothing shared.\n");
    await runSync({
      ...syncInput([]),
      files: [{ file: "a.md", plan: planFor("a.md", "manual") }],
      collection: "manual",
    });
    const v2Ids = await lockIds("a.md");
    expect(v2Ids).not.toEqual(v1Ids);

    const { db } = installFakes();
    const report = await runSync(syncInput(["a.md"]));

    const deleted = db.deleteByIds.mock.calls.flatMap((call) => call[1] as string[]);
    // The stale ids go first, from sync's manifest reconciliation. The live ones
    // are then deleted and re-upserted by the pipeline: this run returns to a
    // collection an earlier run already wrote, so its rows are replaced rather
    // than merged into.
    for (const id of v1Ids) expect(deleted).toContain(id);
    expect(new Set(deleted)).toEqual(new Set([...v1Ids, ...v2Ids]));
    expect(report.sources[0]!.vectorsDeleted).toBe(v1Ids.length);
    expect(report.vectorsDeleted).toBe(v1Ids.length);
  });

  it("re-embeds into another vector DB that keeps the collection name", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));
    expect(first.db.rows.size).toBe(1);
    const ids = await lockIds("a.md");

    // Same source and collection name, other DB: the lock describes rows that
    // exist only in chroma, so this run must write rather than report the
    // source unchanged.
    const { db, provider } = installFakes(1536, undefined, undefined, [], "pgvector");
    const report = await runSync({
      ...syncInput(["a.md"]),
      resolved: { provider: "openai", model: MODEL, apiKey: "k", db: "pgvector" },
    });

    expect(provider.embed).toHaveBeenCalled();
    expect(db.upsert).toHaveBeenCalled();
    expect(db.rows.size).toBe(ids.length);
    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "added", embeddedCount: ids.length }),
    ]);
    expect((await readLockfile(path.join(tmp, "a.md"), tmp))?.vectorDb).toBe("pgvector");
  });

  it("previews that same retarget rather than calling the source unchanged", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    const ids = await lockIds("a.md");

    const { provider } = installFakes(1536, undefined, undefined, [], "pgvector");
    const report = await runSync({
      ...syncInput(["a.md"], { dryRun: true }),
      resolved: { provider: "openai", model: MODEL, apiKey: "k", db: "pgvector" },
    });

    expect(provider.embed).not.toHaveBeenCalled();
    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "added", embeddedCount: ids.length }),
    ]);
  });

  it("counts stale vectors in a forced dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text before the rewrite.\n");
    await runSync(syncInput(["a.md"]));
    const before = await lockIds("a.md");
    await writeSource("a.md", "# A\n\nrewritten body text, nothing shared with before.\n");

    const report = await runSync(syncInput(["a.md"], { force: true, dryRun: true }));

    expect(report.sources[0]!.status).toBe("updated");
    expect(report.vectorsWouldDelete).toBe(before.length);
  });

  it("honours --force in a dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));

    const { provider } = installFakes();
    const report = await runSync(syncInput(["a.md"], { force: true, dryRun: true }));

    expect(report.sources).toEqual([
      expect.objectContaining({
        sourcePath: "a.md",
        status: "updated",
        embeddedCount: 1,
        tokensReused: 0,
      }),
    ]);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("prunes the last source when the run has nothing left to ingest", async () => {
    await writeSource("only.md", "# Only\n\nthis document is about to disappear.\n");
    await runSync(syncInput(["only.md"]));
    const onlyIds = await lockIds("only.md");
    await fsp.rm(path.join(tmp, "only.md"));

    const { db } = installFakes();
    const report = await runSync(syncInput([], { prune: true, scopes: [tmp] }));

    expect(report.pruned).toEqual([{ sourcePath: "only.md", vectors: onlyIds.length }]);
    expect(db.deleteByIds).toHaveBeenCalledTimes(1);
    expect(await manifestSourcePaths()).toEqual([]);
  });

  it("refuses a zero-input prune whose inputs do not cover the collection", async () => {
    await writeSource("docs/a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["docs/a.md"]));
    await fsp.mkdir(path.join(tmp, "empty-dir"), { recursive: true });

    const { db } = installFakes();
    const error = await runSync(
      syncInput([], { prune: true, scopes: [path.join(tmp, "empty-dir")] }),
    ).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(1);
    expect(error.message).toMatch(/outside this run's inputs/);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await manifestSourcePaths()).toEqual(["docs/a.md"]);
  });

  it("counts a source's stale vectors in a dry run", async () => {
    await writeSource("a.md", "# A\n\nfirst wording of the document body.\n");
    await runSync(syncInput(["a.md"]));
    const v1Ids = await lockIds("a.md");
    await writeSource("a.md", "# A\n\ncompletely rewritten wording, nothing shared.\n");
    await runSync({
      ...syncInput([]),
      files: [{ file: "a.md", plan: planFor("a.md", "manual") }],
      collection: "manual",
    });

    const { db } = installFakes();
    const report = await runSync(syncInput(["a.md"], { dryRun: true }));

    expect(report.vectorsWouldDelete).toBe(v1Ids.length);
    expect(report.sources[0]!.vectorsDeleted).toBe(v1Ids.length);
    expect(db.deleteByIds).not.toHaveBeenCalled();
  });

  it("shows exactly what a --prune dry run would delete without deleting it", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    await runSync(syncInput(["a.md", "b.md"]));
    const bIds = await lockIds("b.md");
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const before = await fsp.readFile(manifestPath, "utf8");
    await fsp.rm(path.join(tmp, "b.md"));

    const { db, provider } = installFakes();
    const report = await runSync(syncInput(["a.md"], { prune: true, dryRun: true, scopes: [tmp] }));

    expect(report.dryRun).toBe(true);
    expect(report.pruned).toEqual([{ sourcePath: "b.md", vectors: bIds.length }]);
    expect(report.vectorsWouldDelete).toBe(bIds.length);
    expect(report.vectorsDeleted).toBe(0);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
  });
  it("refuses to prune a sibling source a subset run does not name", async () => {
    await writeSource("docs/api/a.md", "# A\n\nalpha body text.\n");
    await writeSource("docs/guides/b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["docs/api/a.md", "docs/guides/b.md"]));
    const bIds = await lockIds("docs/guides/b.md");

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const error = await runSync(
      syncInput(["docs/api/a.md"], {
        prune: true,
        scopes: [path.join(tmp, "docs", "api")],
      }),
    ).catch((err) => err);


    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(1);
    expect(error.message).toMatch(/outside this run's inputs/);
    expect(error.message).toContain("docs/guides/b.md");
    expect(error.hint).toMatch(/--prune-all/);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await manifestSourcePaths()).toEqual(["docs/api/a.md", "docs/guides/b.md"]);
    for (const id of bIds) expect(db.rows.has(id)).toBe(true);
  });

  it("refuses a subset prune before it embeds anything", async () => {
    await writeSource("docs/api/a.md", "# A\n\nalpha body text.\n");
    await writeSource("docs/guides/b.md", "# B\n\nbeta body text.\n");
    await runSync(syncInput(["docs/api/a.md", "docs/guides/b.md"]));
    await writeSource("docs/api/a.md", "# A\n\nalpha body rewritten, still about alpha.\n");

    const { db, provider } = installFakes();
    await expect(
      runSync(
        syncInput(["docs/api/a.md"], {
          prune: true,
          scopes: [path.join(tmp, "docs", "api")],
        }),
      ),
    ).rejects.toThrow(/outside this run's inputs/);

    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
    expect(db.deleteByIds).not.toHaveBeenCalled();
  });

  it("reconciles the whole collection when --prune-all is set", async () => {
    await writeSource("docs/api/a.md", "# A\n\nalpha body text.\n");
    await writeSource("docs/guides/b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["docs/api/a.md", "docs/guides/b.md"]));
    const bIds = await lockIds("docs/guides/b.md");

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(
      syncInput(["docs/api/a.md"], {
        prune: true,
        pruneAll: true,
        scopes: [path.join(tmp, "docs", "api")],
      }),
    );

    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["docs/guides/b.md"]);
    for (const id of bIds) expect(db.rows.has(id)).toBe(false);
    expect(await manifestSourcePaths()).toEqual(["docs/api/a.md"]);
  });

  it("predicts the model change refusal in a dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const before = await fsp.readFile(manifestPath, "utf8");

    const { provider } = installFakes();
    const error = await runSync(
      syncInput([], {
        dryRun: true,
        resolved: {
          provider: "openai",
          model: "text-embedding-3-large",
          apiKey: "k",
          db: "chroma",
        },
        files: [
          {
            file: "a.md",
            plan: heuristicPlan({
              sourcePath: "a.md",
              embeddingModel: "text-embedding-3-large",
              db: "chroma",
              overrides: { collection: COLLECTION, chunkSize: 64, overlap: 0 },
            }),
          },
        ],
      }),
    ).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(5);
    expect(error.message).toMatch(/Embedding model changed/);
    expect(error.message).toMatch(/Would refuse/);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
  });

  it("predicts a provider-only change in a dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));

    const { provider } = installFakes();
    const error = await runSync(
      syncInput(["a.md"], {
        dryRun: true,
        resolved: { provider: "local", model: MODEL, apiKey: "", db: "chroma" },
      }),
    ).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(5);
    expect(error.message).toMatch(/provider changed/);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("predicts a dimensions-only change in a dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    lock.dimensions = 384;
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    const error = await runSync(syncInput(["a.md"], { dryRun: true })).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(5);
    expect(error.message).toMatch(/dimensions changed/);
  });

  it("still predicts the integrity refusal when only the destination moved", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));

    // The server is repointed *and* the model changes. The real run is not
    // forced (its retarget covers collection and DB only), so its integrity
    // check still refuses; the preview must not turn that into "updated".
    const { db, provider } = installFakes();
    db.targetIdentity = () => "http://another-server:8000";
    const error = await runSync(
      syncInput(["a.md"], {
        dryRun: true,
        files: [
          {
            file: "a.md",
            plan: heuristicPlan({
              sourcePath: "a.md",
              embeddingModel: "text-embedding-3-large",
              db: "chroma",
              overrides: { collection: COLLECTION, chunkSize: 64, overlap: 0 },
            }),
          },
        ],
      }),
    ).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(5);
    expect(error.message).toMatch(/Embedding model changed/);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("previews a moved destination as updated without a database to fingerprint", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));

    // A dry run may not have a destination to construct at all (no API key, no
    // URL): it reports what it can instead of failing the report.
    const { db, provider } = installFakes();
    db.targetIdentity = () => {
      throw new Error("no credential");
    };
    const report = await runSync(syncInput(["a.md"], { dryRun: true }));

    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "unchanged" }),
    ]);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("previews a recovered refresh as re-embedded, not kept", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    lock.pendingRefresh = [lock.chunks[0].id];
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    const { provider } = installFakes();
    const report = await runSync(syncInput(["a.md"], { dryRun: true }));

    // The real run replaces that row, so the preview must not report it as kept
    // with its tokens saved.
    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "updated", embeddedCount: 1, tokensReused: 0 }),
    ]);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it("does not predict a refusal for a source with no lockfile", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const { db, provider } = installFakes();
    const report = await runSync(syncInput(["a.md"], { dryRun: true }));

    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "added", embeddedCount: 1 }),
    ]);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.upsert).not.toHaveBeenCalled();
  });

  it("a dry run re-embeds a source whose lockfile is gone, matching the real run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));
    await fsp.rm(lockfilePathFor(path.join(tmp, "a.md"), tmp), { force: true });

    const report = await runSync(syncInput(["a.md"], { dryRun: true }));

    expect(report.sources).toEqual([
      expect.objectContaining({ sourcePath: "a.md", status: "updated", embeddedCount: 1 }),
    ]);
  });

  it("keeps another destination's lockfile when pruning orphans", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));

    // Only b.md is recorded now, so a.md's rows are orphans on this endpoint.
    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["b.md"]));

    // a.md also lives on another server: its lockfile names this collection and
    // the same ids, but a destination this prune never touched.
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    lock.target = "ffffffffffffffff";
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    const prune = installFakes(1536, db.rows, db.sourcePaths);
    const report = await runSync(syncInput(["b.md"], { pruneOrphans: true }));

    // The rows were pruned here, but the lockfile belongs to the other server —
    // and it is the only record of the refresh intent a crashed run left there.
    expect(report.orphans.map((o) => o.sourcePath)).toEqual(["a.md"]);
    expect(prune.db.deleteByIds).toHaveBeenCalled();
    expect(JSON.parse(await fsp.readFile(lockPath, "utf8")).target).toBe("ffffffffffffffff");
  });

  it("keeps a named destination's lockfile when this run cannot name its own", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await runSync(syncInput(["a.md"]));

    // A manifest entry with no ids: pruning it resolves no database, so this run
    // never learns its own destination. The lockfile still names another one.
    const manifestPath = manifestPathFor(COLLECTION, "chroma", tmp);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    manifest.sources = manifest.sources.map((source: { chunkIds: string[] }) => ({
      ...source,
      chunkIds: [],
    }));
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    lock.target = "ffffffffffffffff";
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    await fsp.rm(path.join(tmp, "a.md"));
    // resolveVectorDb returning nothing makes the run's own fingerprint unknown.
    fake.db = null;
    const report = await runSync(syncInput([], { prune: true, scopes: [tmp] }));

    expect(report.pruned).toEqual([{ sourcePath: "a.md", vectors: 0 }]);
    // Nothing proves the lockfile is this destination's, so it is left alone.
    expect(JSON.parse(await fsp.readFile(lockPath, "utf8")).target).toBe("ffffffffffffffff");
  });

  it("forgets a swept row's checkpoint so a later run embeds it again", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));
    const bIds = await lockIds("b.md");

    // A checkpoint vouching for b.md's rows, as a run that died mid-batch leaves.
    const jobPath = path.join(tmp, ".auto-embed", "jobs", `${"a".repeat(64)}.job.json`);
    await fsp.mkdir(path.dirname(jobPath), { recursive: true });
    await fsp.writeFile(
      jobPath,
      JSON.stringify({
        version: 1,
        jobKey: "a".repeat(64),
        sourcePath: path.join(tmp, "b.md"),
        sourceHash: "b".repeat(64),
        planHash: "c".repeat(64),
        embeddingProvider: "openai",
        embeddingModel: MODEL,
        dimensions: 1536,
        collection: COLLECTION,
        vectorDb: "chroma",
        chunkerVersion: "7",
        targetChunkIds: bIds,
        removedChunkIds: [],
        completedChunkIds: bIds,
        timestamp: new Date().toISOString(),
      }),
    );

    // b.md is out of the manifest, so its rows are orphans on this endpoint.
    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });
    installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"]));
    const prune = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"], { pruneOrphans: true }));
    expect(prune.db.deleteByIds).toHaveBeenCalled();

    // The rows are gone, so the checkpoint must not still claim them: a retry of
    // the job would skip them and publish a lockfile certifying missing rows.
    const after = JSON.parse(await fsp.readFile(jobPath, "utf8"));
    expect(after.completedChunkIds).toEqual([]);
  });

  it("keeps a lockfile a successor publishes while the prune is deleting", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));

    await fsp.rm(path.join(tmp, "b.md"));
    const lockPath = lockfilePathFor(path.join(tmp, "b.md"), tmp);
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    // b.md comes back and is published for another server while this run deletes
    // its rows here: the prune's preflight compared a lockfile that no longer
    // exists, so the unlink has to look again before it removes anything.
    db.deleteByIds.mockImplementation(async () => {
      const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
      await fsp.writeFile(lockPath, JSON.stringify({ ...lock, target: "ffffffffffffffff" }, null, 2));
    });

    const report = await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));

    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(JSON.parse(await fsp.readFile(lockPath, "utf8")).target).toBe("ffffffffffffffff");
  });

  it("leaves a source another run is working on untouched", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));
    const aIds = await lockIds("a.md");
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);

    // Another run holds this source's lease. Deleting its rows here while it
    // writes would leave a lockfile that outlives them, so the prune waits and
    // then leaves the source whole.
    await fsp.mkdir(path.dirname(runLockPathFor(path.join(tmp, "a.md"))), { recursive: true });
    await fsp.writeFile(
      `${runLockPathFor(path.join(tmp, "a.md"))}.1`,
      JSON.stringify({
        version: 1,
        pid: process.pid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        token: "another-run",
      }),
    );

    await fsp.rm(path.join(tmp, "a.md"));
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput([], { prune: true, scopes: [tmp] }));

    expect(report.pruned).toEqual([]);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    for (const id of aIds) expect(db.rows.has(id)).toBe(true);
    expect(await readLockfile(path.join(tmp, "a.md"), tmp)).not.toBeNull();
    expect(await manifestSourcePaths()).toEqual(["a.md"]);
    expect(lockPath).toContain(".lock.json");
  });

  it("refuses an unreadable lockfile before deleting the rows it describes", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));
    const aIds = await lockIds("a.md");

    // A lockfile from a newer build: this one must refuse rather than rewrite
    // it. The refusal has to come before the delete, or the run dies with the
    // collection reconciled and the manifest still claiming those rows.
    const lockPath = lockfilePathFor(path.join(tmp, "a.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    await fsp.writeFile(lockPath, JSON.stringify({ ...lock, version: 3 }, null, 2));

    await fsp.rm(path.join(tmp, "a.md"));
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const error = await runSync(syncInput([], { prune: true, scopes: [tmp] })).catch((err) => err);

    expect(isAutoEmbedError(error)).toBe(true);
    expect(error.exitCode).toBe(5);
    expect(error.message).toMatch(/schema version 3/);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    for (const id of aIds) expect(db.rows.has(id)).toBe(true);
  });

  it("keeps another destination's lockfile, emptied, when a manifest prune deletes its rows", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));

    // b.md is synced to another server too: its lockfile names this collection
    // and carries this collection's ids, but a destination --prune never touched.
    const lockPath = lockfilePathFor(path.join(tmp, "b.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    lock.target = "ffffffffffffffff";
    lock.pendingRefresh = [lock.chunks[0].id];
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    await fsp.rm(path.join(tmp, "b.md"));
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));

    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(db.deleteByIds).toHaveBeenCalled();
    // The other server's rows here were deleted, so its lockfile must stop
    // claiming them — but it survives with its destination and the refresh a
    // crashed run left there, because those are the other server's records.
    const after = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    expect(after.target).toBe("ffffffffffffffff");
    expect(after.pendingRefresh).toEqual([lock.chunks[0].id]);
    expect(after.chunks).toEqual([]);
  });

  it("cannot leave a lockfile that reports a source up to date after a prune on another name", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    first.db.targetIdentity = () => "http://name-one:8000";
    await runSync(syncInput(["a.md", "b.md"]));
    const bIds = await lockIds("b.md");

    // The same collection is reachable under a second name, which fingerprints
    // differently. The manifest records the adapter and the collection, not the
    // destination, so a prune under that name reconciles the same rows.
    await fsp.rm(path.join(tmp, "b.md"));
    const second = installFakes(1536, first.db.rows, first.db.sourcePaths);
    second.db.targetIdentity = () => "http://name-two:8000";
    const report = await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));
    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    for (const id of bIds) expect(second.db.rows.has(id)).toBe(false);

    // b.md's lockfile names the first destination, so this prune cannot delete
    // it — but it must not go on claiming rows that are gone, or returning to
    // the first name would report the source up to date with nothing stored.
    const after = await readLockfile(path.join(tmp, "b.md"), tmp);
    expect(after!.chunks).toEqual([]);

    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const third = installFakes(1536, second.db.rows, second.db.sourcePaths);
    third.db.targetIdentity = () => "http://name-one:8000";
    const again = await runSync(syncInput(["a.md", "b.md"]));
    expect(again.sources.map((s) => [s.sourcePath, s.status])).toContainEqual(["b.md", "added"]);
    expect(third.provider.embed).toHaveBeenCalled();
    for (const id of bIds) expect(third.db.rows.has(id)).toBe(true);
  });

  it("keeps a pruned lockfile's legacy retractions", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));
    const lockPath = lockfilePathFor(path.join(tmp, "b.md"), tmp);
    const lock = JSON.parse(await fsp.readFile(lockPath, "utf8"));
    // A migrated version 1 lockfile: the only record of a row it meant to delete
    // on a destination no v2 run can see.
    lock.legacyPending = ["0123456789abcdef"];
    await fsp.writeFile(lockPath, JSON.stringify(lock, null, 2));

    await fsp.rm(path.join(tmp, "b.md"));
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { prune: true, scopes: [tmp] }));

    expect(report.pruned.map((entry) => entry.sourcePath)).toEqual(["b.md"]);
    expect(db.deleteByIds).toHaveBeenCalled();
    // This run deleted b.md's rows here, but it cannot prove what the v1 record
    // intended elsewhere: the file is emptied rather than removed.
    const after = await readLockfile(path.join(tmp, "b.md"), tmp);
    expect(after!.legacyPending).toEqual(["0123456789abcdef"]);
    expect(after!.chunks).toEqual([]);
  });

  it("deletes rows no manifest entry claims when --prune-orphans is set", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("lost.md", "# Lost\n\nthe manifest that recorded me was deleted.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "lost.md"]));
    const lostIds = await lockIds("lost.md");

    // The manifest is rebuilt by a later subset run: only a.md is recorded, so
    // lost.md's rows are named by nothing on disk.
    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"]));
    expect(await manifestSourcePaths()).toEqual(["a.md"]);

    const pruneRun = installFakes(1536, db.rows, db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true }));

    expect(report.orphans).toEqual([{ sourcePath: "lost.md", vectors: lostIds.length }]);
    expect(report.orphanVectors).toBe(lostIds.length);
    // Orphan deletions are counted separately from manifest-attributed ones.
    expect(report.vectorsDeleted).toBe(0);
    for (const id of lostIds) expect(pruneRun.db.rows.has(id)).toBe(false);
    expect((await lockIds("a.md")).every((id) => pruneRun.db.rows.has(id))).toBe(true);
  });

  it("reports orphaned rows without deleting them in a dry run", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("lost.md", "# Lost\n\nrows whose manifest entry is gone.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "lost.md"]));
    const lostIds = await lockIds("lost.md");
    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"]));

    const { db: scanDb } = installFakes(1536, db.rows, db.sourcePaths);
    const before = scanDb.rows.size;
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true, dryRun: true }));

    expect(report.dryRun).toBe(true);
    // The row a.md claims is not an orphan; only the lost source's rows are.
    expect(report.orphans).toEqual([{ sourcePath: "lost.md", vectors: lostIds.length }]);
    expect(report.orphanVectors).toBe(lostIds.length);
    expect(report.vectorsDeleted).toBe(0);
    expect(scanDb.deleteByIds).not.toHaveBeenCalled();
    expect(scanDb.rows.size).toBe(before);
  });

  it("keeps every row a manifest entry claims when pruning orphans", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text, retained by its entry.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));
    await fsp.rm(path.join(tmp, "b.md"));

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true, scopes: [tmp] }));

    expect(report.orphans).toEqual([]);
    expect(report.orphanVectors).toBe(0);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await manifestSourcePaths()).toEqual(["a.md", "b.md"]);
  });
  it("drops the lockfile of a source whose rows an orphan prune deleted", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("gone.md", "# Gone\n\nrows with no manifest entry left.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "gone.md"]));
    const goneIds = await lockIds("gone.md");
    const goneLock = lockfilePathFor(path.join(tmp, "gone.md"), tmp);
    expect(await fsp.stat(goneLock).catch(() => null)).not.toBeNull();

    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"]));
    await runSync(syncInput(["a.md"], { pruneOrphans: true }));

    for (const id of goneIds) expect(db.rows.has(id)).toBe(false);
    // Its lockfile must go too: left behind, the source would return as
    // "up to date" and be recorded without embedding the missing rows again.
    expect(await fsp.stat(goneLock).catch(() => null)).toBeNull();

    await writeSource("gone.md", "# Gone\n\nrows with no manifest entry left.\n");
    const { provider } = installFakes();
    await runSync(syncInput(["a.md", "gone.md"]));
    expect(provider.embed).toHaveBeenCalled();
  });

  it("keeps the lockfile of a source that still has claimed rows", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));
    const aLock = lockfilePathFor(path.join(tmp, "a.md"), tmp);

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    await runSync(syncInput(["a.md"], { pruneOrphans: true }));

    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await fsp.stat(aLock).catch(() => null)).not.toBeNull();
  });

  it("previews orphans against the manifest the run would write", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("lost.md", "# Lost\n\nrows whose entry is gone.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "lost.md"]));
    const lostIds = await lockIds("lost.md");
    await fsp.rm(manifestPathFor(COLLECTION, "chroma", tmp), { force: true });

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true, dryRun: true }));

    // a.md's rows are what the rebuilt manifest would claim; only lost.md's are
    // orphans, exactly as the real run would find them.
    expect(report.orphans).toEqual([{ sourcePath: "lost.md", vectors: lostIds.length }]);
    expect(report.orphanVectors).toBe(lostIds.length);
    expect(db.deleteByIds).not.toHaveBeenCalled();
  });

  it("does not count a pruned source's rows as orphans as well", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    await writeSource("b.md", "# B\n\nbeta body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md", "b.md"]));
    const bIds = await lockIds("b.md");
    await fsp.rm(path.join(tmp, "b.md"));

    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths);
    const report = await runSync(
      syncInput(["a.md"], { prune: true, pruneOrphans: true, dryRun: true, scopes: [tmp] }),
    );

    expect(report.pruned).toEqual([{ sourcePath: "b.md", vectors: bIds.length }]);
    expect(report.orphans).toEqual([]);
    expect(report.orphanVectors).toBe(0);
    expect(report.vectorsWouldDelete).toBe(bIds.length);
    expect(db.deleteByIds).not.toHaveBeenCalled();
  });
  it("deletes an unattributed row that carries an ordinary id", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));

    // A row the collection holds with no source path and a chunk-shaped id: it
    // belongs to no group a lockfile could speak for, and it still has to go.
    const stray = "0123456789abcdef";
    const rows = new Map(first.db.rows);
    rows.set(stray, COLLECTION);
    const { db } = installFakes(1536, rows, first.db.sourcePaths);
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true }));

    expect(report.orphanVectors).toBe(1);
    expect(report.orphans).toEqual([{ sourcePath: null, vectors: 1 }]);
    expect(db.deleteByIds).toHaveBeenCalledWith(COLLECTION, [stray]);
    expect(db.rows.has(stray)).toBe(false);
  });

  it("deletes a foreign row by the adapter's own id, never a re-derived one", async () => {
    await writeSource("a.md", "# A\n\nalpha body text.\n");
    const first = installFakes();
    await runSync(syncInput(["a.md"]));

    const uuid = "3f2a1b4c-5d6e-7f80-9a0b-1c2d3e4f5061";
    const foreign: Array<{ id: string; nativeId: string | number }> = [
      { id: uuid, nativeId: uuid },
      { id: "42", nativeId: 42 },
    ];
    const { db } = installFakes(1536, first.db.rows, first.db.sourcePaths, [...foreign]);
    const report = await runSync(syncInput(["a.md"], { pruneOrphans: true }));

    expect(report.orphanVectors).toBe(2);
    expect(db.deleteByIds).not.toHaveBeenCalled();
    const calls = db.deleteNativeIds.mock.calls as unknown as Array<[string, Array<string | number>]>;
    expect(calls[0]![0]).toBe(COLLECTION);
    expect(calls[0]![1]).toEqual([uuid, 42]);
  });

});
