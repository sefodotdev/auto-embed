import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandInputArgs, inputScopes } from "../src/commands/inputs.js";

let tmp: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-inputs-"));
  await fsp.mkdir(path.join(tmp, "docs", "nested"), { recursive: true });
  await fsp.mkdir(path.join(tmp, "docs", "node_modules", "pkg"), { recursive: true });
  await fsp.mkdir(path.join(tmp, "docs", ".git"), { recursive: true });
  await fsp.writeFile(path.join(tmp, "docs", "a.md"), "# A\n");
  await fsp.writeFile(path.join(tmp, "docs", "nested", "b.md"), "# B\n");
  await fsp.writeFile(path.join(tmp, "docs", "nested", "c.txt"), "C\n");
  await fsp.writeFile(path.join(tmp, "docs", "node_modules", "pkg", "hidden.md"), "ignored\n");
  await fsp.writeFile(path.join(tmp, "docs", ".git", "config"), "ignored\n");
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

describe("expandInputArgs", () => {
  it("expands a quoted glob into absolute, sorted files", async () => {
    const files = await expandInputArgs([path.join(tmp, "docs", "**", "*.md")]);
    expect(files).toEqual([
      path.join(tmp, "docs", "a.md"),
      path.join(tmp, "docs", "nested", "b.md"),
    ]);
  });

  it("recurses through directories with safe default ignores", async () => {
    const files = await expandInputArgs([path.join(tmp, "docs")]);
    expect(files).toEqual([
      path.join(tmp, "docs", "a.md"),
      path.join(tmp, "docs", "nested", "b.md"),
      path.join(tmp, "docs", "nested", "c.txt"),
    ]);
  });

  it("deduplicates overlaps between explicit, glob, and directory inputs", async () => {
    const explicit = path.join(tmp, "docs", "a.md");
    const files = await expandInputArgs([
      explicit,
      path.join(tmp, "docs", "*.md"),
      path.join(tmp, "docs"),
    ]);
    expect(files.filter((file) => file === explicit)).toHaveLength(1);
    expect(files).toHaveLength(3);
  });

  it("allows an explicitly named file inside an ignored directory", async () => {
    const explicit = path.join(tmp, "docs", "node_modules", "pkg", "hidden.md");
    await expect(expandInputArgs([explicit])).resolves.toEqual([explicit]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses to recurse through an explicitly named symlink directory",
    async () => {
      const link = path.join(tmp, "linked-docs");
      await fsp.symlink(path.join(tmp, "docs"), link, "dir");
      await expect(expandInputArgs([link])).rejects.toThrow(/symlinked directory/i);
    },
  );

  it("fails the whole resolution when any input has no matches", async () => {
    await expect(
      expandInputArgs([
        path.join(tmp, "docs", "a.md"),
        path.join(tmp, "docs", "**", "*.pdf"),
      ]),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/matched no files/i),
      hint: expect.stringMatching(/path or glob/i),
    });
  });

  it("can accept an existing empty directory, and still rejects a missing path", async () => {
    await fsp.mkdir(path.join(tmp, "empty"), { recursive: true });

    expect(await expandInputArgs([path.join(tmp, "empty")], tmp, {
      allowEmptyDirectory: true,
    })).toEqual([]);
    await expect(
      expandInputArgs([path.join(tmp, "empty")], tmp),
    ).rejects.toThrow(/matched no files/i);

    // A path that does not exist, or a glob that matches nothing, stays an error:
    // a typo must never be read as "every source is gone".
    await expect(
      expandInputArgs([path.join(tmp, "gone")], tmp, { allowEmptyDirectory: true }),
    ).rejects.toThrow(/matched no files/i);
    await expect(
      expandInputArgs([path.join(tmp, "docs", "**", "*.pdf")], tmp, {
        allowEmptyDirectory: true,
      }),
    ).rejects.toThrow(/matched no files/i);
  });
});

describe("inputScopes", () => {
  it("names a glob's static prefix rather than the pattern itself", async () => {
    expect(await inputScopes([path.join(tmp, "docs", "**", "*.md")])).toEqual([
      path.join(tmp, "docs"),
    ]);
    expect(await inputScopes(["docs/**/*.md"], tmp)).toEqual([path.join(tmp, "docs")]);
  });

  it("keeps a literal file or directory as its own scope", async () => {
    expect(await inputScopes(["docs/a.md"], tmp)).toEqual([path.join(tmp, "docs", "a.md")]);
    expect(await inputScopes(["docs"], tmp)).toEqual([path.join(tmp, "docs")]);
  });

  it("keeps an existing path literal even when its name looks like a pattern", async () => {
    // Discovery checks the filesystem before glob syntax, so an existing
    // `[slug]` directory is a literal input. Reading it as a pattern here would
    // widen its scope to `docs/` and let a prune reach a sibling.
    await fsp.mkdir(path.join(tmp, "docs", "[slug]"), { recursive: true });
    const scopes = await inputScopes(["docs/[slug]"], tmp);
    expect(scopes).toEqual([path.join(tmp, "docs", "[slug]")]);
  });
});
