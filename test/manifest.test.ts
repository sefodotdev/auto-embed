import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutoEmbedError } from "../src/errors.js";
import {
  CollectionManifest,
  MANIFEST_DIR,
  manifestPathFor,
  readManifest,
  writeManifest,
} from "../src/manifest.js";

let tmp: string;
let cwd: string;

beforeEach(async () => {
  tmp = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-manifest-")));
  cwd = process.cwd();
  process.chdir(tmp);
});

afterEach(async () => {
  process.chdir(cwd);
  await fsp.rm(tmp, { recursive: true, force: true });
});

function manifest(overrides: Partial<CollectionManifest> = {}): CollectionManifest {
  return {
    version: 1,
    vectorDb: "chroma",
    collection: "handbook",
    sources: [
      {
        sourcePath: "docs/b.md",
        sourceHash: "a".repeat(64),
        planHash: "b".repeat(64),
        embeddingProvider: "openai",
        embeddingModel: "text-embedding-3-small",
        dimensions: 1536,
        chunkIds: ["0".repeat(16)],
        ingestedAt: "2026-12-10T10:00:00.000Z",
      },
      {
        sourcePath: "docs/a.md",
        sourceHash: "c".repeat(64),
        planHash: "d".repeat(64),
        embeddingProvider: "openai",
        embeddingModel: "text-embedding-3-small",
        dimensions: 1536,
        chunkIds: ["1".repeat(16)],
        ingestedAt: "2026-12-10T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("collection manifest", () => {
  it("round-trips through .auto-embed/manifests, sorted by source path", async () => {
    const written = await writeManifest(manifest());
    expect(written).toContain(path.join(".auto-embed", MANIFEST_DIR));
    expect(written).toBe(manifestPathFor("handbook", "chroma"));

    const read = await readManifest("handbook", "chroma");
    expect(read?.sources.map((source) => source.sourcePath)).toEqual(["docs/a.md", "docs/b.md"]);
    // Byte-stable: the same content written twice is the same file.
    const first = await fsp.readFile(written, "utf8");
    await writeManifest(manifest());
    expect(await fsp.readFile(written, "utf8")).toBe(first);
  });

  it("addresses one file per (collection, vector DB) pair", () => {
    const handbook = manifestPathFor("handbook", "chroma");
    expect(manifestPathFor("manual", "chroma")).not.toBe(handbook);
    expect(manifestPathFor("handbook", "qdrant")).not.toBe(handbook);
    // Case-only differences collide on case-insensitive filesystems, so the
    // digest — not the name — has to tell them apart.
    expect(manifestPathFor("Handbook", "chroma")).not.toBe(handbook);
    expect(path.basename(handbook)).toMatch(/^chroma-[0-9a-f]{16}\.manifest\.json$/);
  });

  it("reports a missing manifest as null instead of an error", async () => {
    expect(await readManifest("nothing", "chroma")).toBeNull();
  });

  it("rejects invalid JSON with an integrity error and a hint", async () => {
    const manifestPath = manifestPathFor("handbook", "chroma");
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    await fsp.writeFile(manifestPath, "{ not json");

    const error = await readManifest("handbook", "chroma").catch((err) => err);
    expect(error).toBeInstanceOf(AutoEmbedError);
    expect(error.exitCode).toBe(5);
    expect(error.hint).toMatch(/Delete the manifest/);
  });

  it("rejects a manifest that describes a different collection", async () => {
    const manifestPath = manifestPathFor("handbook", "chroma");
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    await fsp.writeFile(manifestPath, JSON.stringify(manifest({ collection: "other" })));

    const error = await readManifest("handbook", "chroma").catch((err) => err);
    expect(error).toBeInstanceOf(AutoEmbedError);
    expect(error.message).toMatch(/describes chroma:"other"/);
  });

  it("rejects a manifest whose entries no longer match the schema", async () => {
    const manifestPath = manifestPathFor("handbook", "chroma");
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    const broken = manifest();
    await fsp.writeFile(
      manifestPath,
      JSON.stringify({ ...broken, sources: [{ ...broken.sources[0], chunkIds: ["short"] }] }),
    );

    const error = await readManifest("handbook", "chroma").catch((err) => err);
    expect(error).toBeInstanceOf(AutoEmbedError);
    expect(error.message).toMatch(/invalid/);
  });
});
