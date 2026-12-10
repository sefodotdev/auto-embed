import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSync } from "../src/embed/sync.js";
import { isAutoEmbedError } from "../src/errors.js";
import { readLockfile } from "../src/lockfile.js";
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
  ensureCollection: ReturnType<typeof vi.fn>;
  describeCollection: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  deleteByIds: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function installFakes(
  dim = 4,
  store?: Map<string, string>,
): { db: FakeDb; provider: { embed: ReturnType<typeof vi.fn> } } {
  const rows = store ?? new Map<string, string>();
  const db: FakeDb = {
    name: "chroma",
    rows,
    ensureCollection: vi.fn().mockResolvedValue(undefined),
    describeCollection: vi.fn().mockResolvedValue(null),
    upsert: vi.fn(async (collection: string, batch: { id: string }[]) => {
      for (const row of batch) rows.set(row.id, collection);
    }),
    deleteByIds: vi.fn(async (_collection: string, ids: string[]) => {
      for (const id of ids) rows.delete(id);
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
    const { db } = installFakes(4, first.db.rows);
    const report = await runSync(syncInput(["a.md"], { prune: true }));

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
    const report = await runSync(syncInput(["moved.md"], { prune: true }));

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
    await runSync(syncInput(["a.md"], { prune: true }));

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
    const report = await runSync(syncInput(["a.md"], { prune: true, dryRun: true }));

    expect(report.dryRun).toBe(true);
    expect(report.pruned).toEqual([{ sourcePath: "b.md", vectors: bIds.length }]);
    expect(report.vectorsWouldDelete).toBe(bIds.length);
    expect(report.vectorsDeleted).toBe(0);
    expect(provider.embed).not.toHaveBeenCalled();
    expect(db.deleteByIds).not.toHaveBeenCalled();
    expect(await fsp.readFile(manifestPath, "utf8")).toBe(before);
  });
});
