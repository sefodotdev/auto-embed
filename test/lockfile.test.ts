import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  diffChunks,
  hashFile,
  Lockfile,
  lockfileExists,
  legacyLockfilePathFor,
  lockfilePathFor,
  lockfileSourceKey,
  readLegacyLockfile,
  readLockfile,
  writeLockfile,
} from "../src/lockfile.js";

let tmp: string;

beforeEach(async () => {
  // realpath: macOS reaches os.tmpdir() through the /var symlink, so a lockfile
  // keyed from process.cwd() must match one keyed from this string.
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-lock-")));
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

function fakeLock(overrides: Partial<Lockfile> = {}): Lockfile {
  return {
    version: 2,
    sourcePath: path.join(tmp, "input.txt"),
    sourceHash: "a".repeat(64),
    chunkerVersion: "1",
    embeddingProvider: "openai",
    embeddingModel: "text-embedding-3-small",
    dimensions: 1536,
    collection: "test",
    vectorDb: "chroma",
    target: "c".repeat(16),
    planHash: "b".repeat(64),
    chunks: [
      { id: "0123456789abcdef", meta: {} },
      { id: "fedcba9876543210", meta: { page: 2 } },
    ],
    timestamp: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("lockfilePathFor", () => {
  it("lives in <baseDir>/.auto-embed/<16-hex>.lock.json", () => {
    const p = lockfilePathFor("/abs/path/to/file.md", tmp);
    expect(p.startsWith(path.join(tmp, ".auto-embed"))).toBe(true);
    expect(p.endsWith(".lock.json")).toBe(true);
    const base = path.basename(p, ".lock.json");
    expect(base).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is stable for the same absolute path", () => {
    expect(lockfilePathFor("/abs/x.md", tmp)).toBe(lockfilePathFor("/abs/x.md", tmp));
  });

  it("differs across distinct paths", () => {
    expect(lockfilePathFor("/abs/x.md", tmp)).not.toBe(lockfilePathFor("/abs/y.md", tmp));
  });
});

describe("lockfile identity across checkouts", () => {
  it("keys the same file the same way in a different checkout directory", async () => {
    const a = path.join(tmp, "checkout-a");
    const b = path.join(tmp, "checkout-b");
    await fsp.mkdir(a, { recursive: true });
    await fsp.mkdir(b, { recursive: true });
    await fsp.writeFile(path.join(a, "guide.md"), "# guide");
    await fsp.writeFile(path.join(b, "guide.md"), "# guide");

    expect(path.basename(lockfilePathFor(path.join(a, "guide.md"), a))).toBe(
      path.basename(lockfilePathFor(path.join(b, "guide.md"), b)),
    );
  });

  it("persists the source path relative to the base directory", async () => {
    const dir = path.join(tmp, "docs");
    await fsp.mkdir(dir, { recursive: true });
    const source = path.join(dir, "guide.md");
    await fsp.writeFile(source, "# guide");

    await writeLockfile(fakeLock({ sourcePath: source }), tmp);
    const back = await readLockfile(source, tmp);
    // Stored with forward slashes so a lockfile committed on Windows is byte-
    // identical to one written on POSIX.
    expect(back?.sourcePath).toBe(["docs", "guide.md"].join("/"));
  });

  it("falls back to the absolute path for a source outside the base directory", () => {
    const outside = path.join(os.tmpdir(), "elsewhere", "guide.md");
    expect(lockfileSourceKey(outside, tmp)).toBe(outside);
  });
});

describe("legacy lockfile filename", () => {
  it("still resolves the pre-relative-key absolute-path name", () => {
    const source = path.join(tmp, "guide.md");
    const legacy = legacyLockfilePathFor(source, tmp);
    expect(legacy).not.toBe(lockfilePathFor(source, tmp));
    expect(path.dirname(legacy)).toBe(path.join(tmp, ".auto-embed"));
    expect(path.basename(legacy)).toMatch(/^[0-9a-f]{16}\.lock\.json$/);
  });

  it("is readable through readLegacyLockfile", async () => {
    const source = path.join(tmp, "guide.md");
    await fsp.writeFile(source, "# guide");
    const legacyPath = legacyLockfilePathFor(source, tmp);
    await fsp.mkdir(path.dirname(legacyPath), { recursive: true });
    await fsp.writeFile(legacyPath, JSON.stringify(fakeLock({ sourcePath: source })));

    expect(await readLegacyLockfile(source, tmp)).toMatchObject({ sourcePath: source });
    // Reading the current (relative-keyed) name stays a miss, so the pipeline
    // knows it must fall back.
    expect(await readLockfile(source, tmp)).toBeNull();
  });
});

describe("hashFile", () => {
  it("is the same for two reads of the same file", async () => {
    const file = path.join(tmp, "x.txt");
    await fsp.writeFile(file, "hello world");
    expect(await hashFile(file)).toBe(await hashFile(file));
  });

  it("streams content instead of calling readFile", async () => {
    const file = path.join(tmp, "streamed.txt");
    await fsp.writeFile(file, "stream me");
    const readFile = vi.spyOn(fsp, "readFile");
    try {
      await expect(hashFile(file)).resolves.toMatch(/^[a-f0-9]{64}$/);
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      readFile.mockRestore();
    }
  });

  it("changes when the file content changes", async () => {
    const file = path.join(tmp, "x.txt");
    await fsp.writeFile(file, "hello");
    const a = await hashFile(file);
    await fsp.writeFile(file, "world");
    const b = await hashFile(file);
    expect(a).not.toBe(b);
  });

  it("throws AutoEmbedError when the file is missing", async () => {
    await expect(hashFile(path.join(tmp, "ghost.txt"))).rejects.toThrow(/not found/i);
  });
});

describe("read/write lockfile", () => {
  it("round-trips through disk", async () => {
    const lock = fakeLock();
    const written = await writeLockfile(lock, tmp);
    expect(lockfileExists(lock.sourcePath, tmp)).toBe(true);
    const back = await readLockfile(lock.sourcePath, tmp);
    // The persisted sourcePath is relative to the lockfile's base directory.
    expect(back).toEqual({ ...lock, sourcePath: path.relative(tmp, lock.sourcePath) });
    expect(written).toBe(lockfilePathFor(lock.sourcePath, tmp));
  });

  it("returns null when no lockfile exists", async () => {
    expect(await readLockfile("/no/such/file.md", tmp)).toBeNull();
  });

  it("rejects a malformed lockfile JSON", async () => {
    const lock = fakeLock();
    const lockPath = lockfilePathFor(lock.sourcePath, tmp);
    await fsp.mkdir(path.dirname(lockPath), { recursive: true });
    await fsp.writeFile(lockPath, "{ not json");
    await expect(readLockfile(lock.sourcePath, tmp)).rejects.toThrow(/not valid JSON/);
  });

  it("rejects a lockfile that fails the schema", async () => {
    const lock = fakeLock();
    const lockPath = lockfilePathFor(lock.sourcePath, tmp);
    await fsp.mkdir(path.dirname(lockPath), { recursive: true });
    await fsp.writeFile(lockPath, JSON.stringify({ ...lock, dimensions: -1 }));
    await expect(readLockfile(lock.sourcePath, tmp)).rejects.toThrow(/invalid/);
  });
});

/**
 * The version 1 reader, copied verbatim from `src/lockfile.ts` at 4db0646 (the
 * 2.0.0 release). Kept here as a literal rather than read from git so the test
 * runs in a shallow checkout and from the published tarball: what it proves is
 * that the *shipped* v1 schema refuses a v2 lockfile instead of stripping the
 * fields it does not know, which is the SEF-18 downgrade hazard.
 */
const ShippedV1Schema = z.object({
  version: z.literal(1),
  sourcePath: z.string(),
  sourceHash: z.string().length(64),
  chunkerVersion: z.string(),
  embeddingProvider: z.string(),
  embeddingModel: z.string(),
  dimensions: z.number().int().positive(),
  collection: z.string(),
  vectorDb: z.string(),
  planHash: z.string().length(64),
  chunks: z.array(
    z.object({
      id: z.string().length(16),
      meta: z.record(z.unknown()),
    }),
  ),
  pending: z.array(z.string().length(16)).optional(),
  timestamp: z.string().datetime(),
});

describe("lockfile version contract", () => {
  it("refuses a v2 lockfile through the shipped v1 schema instead of dropping pending", () => {
    // The 4db0646 failure: a v6 build parsed a v7 lock, Zod stripped `pending`,
    // and the replacement intent vanished. A v2 file must not parse at all.
    const v2 = {
      ...fakeLock(),
      pending: ["0123456789abcdef"],
      pendingRefresh: ["fedcba9876543210"],
    };
    expect(ShippedV1Schema.safeParse(v2).success).toBe(false);
    // The property that made the v1 schema lossy: it strips `pending` outright
    // when the version happens to match, which is why the version had to move.
    const smuggledIntoV1 = ShippedV1Schema.safeParse({ ...v2, version: 1 });
    expect(smuggledIntoV1.success).toBe(true);
    expect(smuggledIntoV1.success && "pendingRefresh" in smuggledIntoV1.data).toBe(false);
  });

  it("migrates a v1 lockfile in memory and keeps its pending intent as a record", async () => {
    const source = path.join(tmp, "input.txt");
    const v1 = {
      version: 1,
      sourcePath: source,
      sourceHash: "a".repeat(64),
      chunkerVersion: "7",
      embeddingProvider: "openai",
      embeddingModel: "text-embedding-3-small",
      dimensions: 1536,
      collection: "test",
      vectorDb: "chroma",
      planHash: "b".repeat(64),
      chunks: [{ id: "0123456789abcdef", meta: {} }],
      pending: ["fedcba9876543210"],
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    const lockPath = lockfilePathFor(source, tmp);
    await fsp.mkdir(path.dirname(lockPath), { recursive: true });
    await fsp.writeFile(lockPath, JSON.stringify(v1));

    const read = await readLockfile(source, tmp);
    expect(read?.version).toBe(2);
    // The retraction is kept, but where a version 1 lockfile cannot say which
    // destination it belongs to: `pending` authorizes a delete here and
    // `legacyPending` is only evidence.
    expect(read?.pending).toEqual([]);
    expect(read?.legacyPending).toEqual(["fedcba9876543210"]);
    expect(read?.pendingRefresh).toEqual([]);
    // No destination was recorded, so none is invented: absent means unknown.
    expect(read?.target).toBeUndefined();
  });

  it("refuses a lockfile version this build does not understand", async () => {
    const source = path.join(tmp, "input.txt");
    const lockPath = lockfilePathFor(source, tmp);
    await fsp.mkdir(path.dirname(lockPath), { recursive: true });
    await fsp.writeFile(lockPath, JSON.stringify({ ...fakeLock(), version: 3 }));

    await expect(readLockfile(source, tmp)).rejects.toThrow(/schema version 3.*version 2/);
  });
});

describe("diffChunks", () => {
  it("identifies added, removed, and kept by ID", () => {
    const diff = diffChunks(["a", "b", "c"], ["b", "c", "d"]);
    expect(diff.added).toEqual(["d"]);
    expect(diff.removed).toEqual(["a"]);
    expect(diff.kept).toEqual(["b", "c"]);
  });

  it("returns empty diff when ids are identical", () => {
    expect(diffChunks(["x", "y"], ["x", "y"])).toEqual({
      added: [],
      removed: [],
      kept: ["x", "y"],
    });
  });

  it("handles a totally new set", () => {
    expect(diffChunks([], ["a"])).toEqual({ added: ["a"], removed: [], kept: [] });
    expect(diffChunks(["a"], [])).toEqual({ added: [], removed: ["a"], kept: [] });
  });
});
