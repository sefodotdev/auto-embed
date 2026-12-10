import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import url from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHUNKER_VERSION,
  chunkDocument,
  chunkId,
} from "../src/chunker/index.js";
import { countTokensSync, primeTokenizer } from "../src/chunker/tokens.js";
import {
  DEFAULT_SEPARATORS,
  recursiveSplit,
} from "../src/chunker/recursive.js";
import { splitMarkdownSection } from "../src/chunker/markdown.js";
import { parseFile } from "../src/parsers/index.js";
import { splitMarkdownByHeaders } from "../src/parsers/markdown.js";
import { heuristicPlan } from "../src/plan/heuristic.js";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const fx = (name: string) => path.join(here, "fixtures", "parsers", name);

describe("chunkId determinism", () => {
  it("is stable for the same (source, locator, ordinal, text)", () => {
    const a = chunkId("guide.md", 'header:["Guide"]', 0, "hello world");
    const b = chunkId("guide.md", 'header:["Guide"]', 0, "hello world");
    expect(a).toBe(b);
    expect(a).toHaveLength(16);
  });

  it("changes when the source, locator, ordinal, or text changes", () => {
    const base = chunkId("guide.md", 'header:["Guide"]', 0, "hello world");
    expect(chunkId("other.md", 'header:["Guide"]', 0, "hello world")).not.toBe(base);
    expect(chunkId("guide.md", 'header:["Appendix"]', 0, "hello world")).not.toBe(base);
    expect(chunkId("guide.md", 'header:["Guide"]', 1, "hello world")).not.toBe(base);
    expect(chunkId("guide.md", 'header:["Guide"]', 0, "hello world!")).not.toBe(base);
  });

  it("uses CHUNKER_VERSION in the hash", () => {
    expect(CHUNKER_VERSION).toBe("7");
  });
});

describe("splitMarkdownSection", () => {
  const fakeTokens = (text: string) => text.length;

  it("splits oversized indented JSON fences into valid, contextual JSON excerpts", async () => {
    const values = Array.from({ length: 12 }, (_, index) => ({
      name: `field-${index}`,
      type: "text",
      required: index % 2 === 0,
    }));
    const indentedJson = [
      "    ```json expandable",
      ...JSON.stringify(values, null, 2).split("\n").map((line) => `    ${line}`),
      "    ```",
    ].join("\n");
    const text = `### v1\n\n${indentedJson}`;
    const chunks = await splitMarkdownSection(text, {
      chunkSize: 220,
      overlap: 0,
      countTokens: fakeTokens,
      headerPath: ["Guide", "Fields", "v1"],
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.startsWith("# Guide\n\n## Fields\n\n### v1"))).toBe(true);
    const jsonBodies = chunks.flatMap((chunk) =>
      [...chunk.matchAll(/```json expandable\n([\s\S]*?)\n```/g)].map((match) => match[1]!),
    );
    expect(jsonBodies.length).toBeGreaterThan(1);
    for (const body of jsonBodies) expect(() => JSON.parse(body)).not.toThrow();
    expect(chunks.every((chunk) => (chunk.match(/^```/gm)?.length ?? 0) % 2 === 0)).toBe(true);
  });

  it("re-fences oversized code excerpts instead of emitting an oversized block", async () => {
    const code = [
      "~~~typescript",
      ...Array.from({ length: 18 }, (_, index) => `export const value${index} = ${index};`),
      "~~~",
    ].join("\n");
    const chunks = await splitMarkdownSection(`Before.\n\n${code}\n\nAfter.`, {
      chunkSize: 140,
      overlap: 0,
      countTokens: fakeTokens,
    });

    const excerpts = chunks.filter((chunk) => chunk.includes("Code excerpt (typescript)"));
    expect(excerpts.length).toBeGreaterThan(1);
    expect(excerpts.every((chunk) => (chunk.match(/^```/gm)?.length ?? 0) === 2)).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 140)).toBe(true);
  });

  it("closes and safely divides an unclosed source fence", async () => {
    const unfinishedSource = [
      "Prose before the example.",
      "",
      "```python",
      "def greet(name):",
      '    return f"Hello, {name}"',
      "# the Markdown source itself forgot its closing fence",
    ].join("\n");
    const chunks = await splitMarkdownSection(unfinishedSource, {
      chunkSize: 100,
      overlap: 0,
      countTokens: fakeTokens,
    });

    const reconstructed = chunks
      .flatMap((chunk) => [...chunk.matchAll(/```python\n([\s\S]*?)\n```/g)].map((match) => match[1]!))
      .join(" ")
      .replace(/\s+/g, " ");
    expect(reconstructed).toContain("# the Markdown source itself forgot its closing fence");
    expect(chunks.every((chunk) => (chunk.match(/^```/gm)?.length ?? 0) % 2 === 0)).toBe(true);
  });

  it("hard-splits a single enormous JSON scalar into bounded valid JSON excerpts", async () => {
    const text = `\`\`\`json\n${JSON.stringify({ payload: "x".repeat(4_000) })}\n\`\`\``;
    const chunks = await splitMarkdownSection(text, {
      chunkSize: 180,
      overlap: 0,
      countTokens: fakeTokens,
    });

    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((chunk) => chunk.length <= 180)).toBe(true);
    expect(chunks.every((chunk) => chunk.includes("JSON excerpt:"))).toBe(true);
    for (const chunk of chunks) {
      const body = /```json\n([\s\S]*?)\n```/.exec(chunk)?.[1];
      expect(body).toBeDefined();
      expect(() => JSON.parse(body!)).not.toThrow();
    }
  });

  it("recognizes fenced examples indented inside MDX components", async () => {
    const text = [
      "<Tabs>",
      '  <Tab title="Example.tsx">',
      "    ```tsx theme={null}",
      '    import { Button } from "@acme/ui";',
      "",
      "    export const Example = () => <Button>Save</Button>;",
      "    ```",
      "  </Tab>",
      "</Tabs>",
    ].join("\n");
    const chunks = await splitMarkdownSection(text, {
      chunkSize: 1_000,
      overlap: 0,
      countTokens: fakeTokens,
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("```tsx theme={null}");
    expect(chunks[0]).toContain('import { Button } from "@acme/ui";');
    expect(chunks[0]).toContain("#### Example.tsx");
    expect(chunks[0]).not.toMatch(/<\/?Tabs?>/);
    expect(chunks[0]).not.toContain("```text");
    expect(chunks[0]!.match(/^```/gm)).toHaveLength(2);
  });

  it("repeats table headers when an oversized Markdown table is divided", async () => {
    const header = "| Name | Description |";
    const delimiter = "| -------------------- | ------------------------------ |";
    const normalizedDelimiter = "| --- | --- |";
    const rows = Array.from(
      { length: 8 },
      (_, index) => `| field_${index} | ${`description-${index} `.repeat(5)}|`,
    );
    const chunks = await splitMarkdownSection(
      ["Table introduction.", "", header, delimiter, ...rows, "", "After the table."].join("\n"),
      {
        chunkSize: 180,
        overlap: 0,
        countTokens: fakeTokens,
      },
    );
    const tableChunks = chunks.filter((chunk) => chunk.includes("| field_"));

    expect(tableChunks.length).toBeGreaterThan(1);
    expect(tableChunks.every((chunk) => chunk.includes(`${header}\n${normalizedDelimiter}`))).toBe(
      true,
    );
    expect(chunks.every((chunk) => chunk.length <= 180)).toBe(true);
  });

  it("preserves deep heading markers across prose splits", async () => {
    const text = [
      "Introductory material. ".repeat(12),
      "",
      "#### Disconnect the app",
      "",
      "Disconnect the integration from the settings page. ".repeat(8),
    ].join("\n");
    const chunks = await splitMarkdownSection(text, {
      chunkSize: 180,
      overlap: 0,
      countTokens: fakeTokens,
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.some((chunk) => chunk.includes("#### Disconnect the app"))).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 180)).toBe(true);
  });

  it("removes empty heading markers and labels documentation callouts", async () => {
    const chunks = await splitMarkdownSection(
      ["<Warning>", "Keep the access token secret.", "</Warning>", "", "###"].join("\n"),
      {
        chunkSize: 180,
        overlap: 0,
        countTokens: fakeTokens,
      },
    );

    expect(chunks.join("\n")).toContain("**Warning:**");
    expect(chunks.join("\n")).not.toMatch(/<\/?Warning>|^###$/m);
  });
});

describe("recursiveSplit", () => {
  const fakeTokens = (s: string) => s.length;

  it("returns one chunk when text fits within chunkSize", () => {
    const out = recursiveSplit("hello world", {
      separators: DEFAULT_SEPARATORS.recursive!,
      chunkSize: 100,
      overlap: 0,
      countTokens: fakeTokens,
    });
    expect(out).toEqual(["hello world"]);
  });

  it("prefers coarser separators first", () => {
    const text = "para1.\n\npara2.\n\npara3.";
    const out = recursiveSplit(text, {
      separators: DEFAULT_SEPARATORS.recursive!,
      chunkSize: 8,
      overlap: 0,
      countTokens: fakeTokens,
    });
    expect(out.every((c) => c.length <= 12)).toBe(true);
    expect(out.join(" ")).toContain("para1");
    expect(out.join(" ")).toContain("para3");
  });

  it("recurses to finer separators when one paragraph is too big", () => {
    const longLine = "a ".repeat(60).trim();
    const out = recursiveSplit(longLine, {
      separators: DEFAULT_SEPARATORS.recursive!,
      chunkSize: 20,
      overlap: 0,
      countTokens: fakeTokens,
    });
    expect(out.length).toBeGreaterThan(1);
    for (const chunk of out) {
      expect(chunk.length).toBeLessThanOrEqual(20);
    }
  });

  it("emits empty array for empty input", () => {
    expect(
      recursiveSplit("", {
        separators: DEFAULT_SEPARATORS.recursive!,
        chunkSize: 10,
        overlap: 0,
        countTokens: fakeTokens,
      }),
    ).toEqual([]);
  });

  it("produces overlap-carrying chunks (last fragments persist)", () => {
    // Sentences separated by ". " — chunkSize 10 forces re-emit; we want to
    // see that the carry mechanism does NOT exceed chunkSize.
    const text = "alpha. beta. gamma. delta. epsilon. zeta.";
    const out = recursiveSplit(text, {
      separators: [". ", " ", ""],
      chunkSize: 12,
      overlap: 4,
      countTokens: fakeTokens,
    });
    for (const chunk of out) {
      expect(chunk.length).toBeLessThanOrEqual(14);
    }
    expect(out.join(" ")).toContain("alpha");
    expect(out.join(" ")).toContain("zeta");
  });
});

describe("chunkDocument", () => {
  it("produces deterministic chunk IDs across two runs", async () => {
    const doc = await parseFile(fx("sample.md"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
    });
    const a = await chunkDocument(doc, plan);
    const b = await chunkDocument(doc, plan);
    expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
    expect(a.map((c) => c.text)).toEqual(b.map((c) => c.text));
  });

  it("emits one chunk per markdown section for the small fixture", async () => {
    const doc = await parseFile(fx("sample.md"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
    });
    const chunks = await chunkDocument(doc, plan);
    expect(chunks).toHaveLength(8);
    expect(chunks[0]!.meta.headerPath).toEqual(["Onboarding Handbook"]);
    expect(chunks[2]!.meta.headerPath).toEqual([
      "Onboarding Handbook",
      "Setup",
      "Toolchain",
    ]);
  });

  it("passes csv rows through one-to-one (no recursive split)", async () => {
    const doc = await parseFile(fx("sample.csv"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
    });
    const chunks = await chunkDocument(doc, plan);
    expect(chunks).toHaveLength(10);
    expect(chunks[0]!.meta.row).toBe(1);
    expect(chunks[9]!.meta.row).toBe(10);
  });

  it("preserves pageNumber meta for pdf chunks", async () => {
    const doc = await parseFile(fx("sample.pdf"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
    });
    const chunks = await chunkDocument(doc, plan);
    expect(chunks).toHaveLength(3);
    expect(chunks.map((c) => c.meta.pageNumber)).toEqual([1, 2, 3]);
    expect(chunks.every((c) => c.meta.pageCount === 3)).toBe(true);
  });

  it("monotonically assigns chunkIndex across all sections", async () => {
    const doc = await parseFile(fx("sample.md"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
    });
    const chunks = await chunkDocument(doc, plan);
    chunks.forEach((c, i) => expect(c.meta.chunkIndex).toBe(i));
  });

  it("splits oversized text into multiple chunks", async () => {
    const doc = await parseFile(fx("sample.txt"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
      overrides: { chunkSize: 50, overlap: 10 },
    });
    const chunks = await chunkDocument(doc, plan);
    expect(chunks.length).toBeGreaterThan(3);
    await primeTokenizer();
    for (const chunk of chunks) {
      expect(countTokensSync(chunk.text)).toBeLessThanOrEqual(60);
    }
  });

  it("attaches plan.metadata to every chunk", async () => {
    const doc = await parseFile(fx("sample.md"));
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
      overrides: { metadata: { project: "alpha", owner: "ada" } },
    });
    const chunks = await chunkDocument(doc, plan);
    for (const chunk of chunks) {
      expect(chunk.meta.project).toBe("alpha");
      expect(chunk.meta.owner).toBe("ada");
    }
  });

  it("hard-limits a pathological single JSONL record", async () => {
    const doc = {
      sourcePath: "captured.jsonl",
      contentType: "json" as const,
      sections: [{ text: JSON.stringify({ payload: "x".repeat(1_000) }), meta: { line: 1 } }],
    };
    const plan = heuristicPlan({
      sourcePath: doc.sourcePath,
      embeddingModel: "text-embedding-3-small",
      overrides: { chunkSize: 100, overlap: 0 },
    });
    const chunks = await chunkDocument(doc, plan);

    expect(chunks.length).toBeGreaterThan(1);
    await primeTokenizer();
    expect(chunks.every((chunk) => countTokensSync(chunk.text) <= 100)).toBe(true);
  });
});

describe("content-addressed chunk identity", () => {
  const sections = Array.from(
    { length: 12 },
    (_, index) =>
      `## Section ${index + 1}\n\n` +
      `Paragraph ${index + 1} of the guide explains one topic in enough words to form a chunk ` +
      `on its own, with a second sentence so the tokenizer treats it as prose.`,
  );
  const doc = (bodies: string[]) => `# Guide\n\n${bodies.join("\n\n")}\n`;
  const plan = () =>
    heuristicPlan({ sourcePath: "guide.md", embeddingModel: "text-embedding-3-small" });
  const ids = async (sourcePath: string, text: string): Promise<string[]> => {
    const chunks = await chunkDocument(
      { sourcePath, contentType: "markdown", sections: await splitMarkdownByHeaders(text) },
      plan(),
    );
    return chunks.map((chunk) => chunk.id);
  };

  it("keeps every other chunk when a section is inserted near the top", async () => {
    const before = await ids("guide.md", doc(sections));
    const after = await ids(
      "guide.md",
      doc([sections[0]!, "## Newcomer\n\nA short inserted section.", ...sections.slice(1)]),
    );

    const afterSet = new Set(after);
    expect(before.length).toBe(12);
    expect(after.length).toBe(13);
    expect(before.filter((id) => afterSet.has(id))).toHaveLength(12);
  });

  it("does not depend on where the checkout lives", async () => {
    // A moved checkout keeps the source's relative path, so its IDs are unchanged.
    const text = doc(sections);
    const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-move-")));
    const cwd = process.cwd();
    try {
      const collect = async (checkout: string) => {
        const dir = path.join(root, checkout, "docs");
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(path.join(dir, "guide.md"), text);
        process.chdir(path.join(root, checkout));
        return ids("docs/guide.md", text);
      };
      expect(await collect("checkout-a")).toEqual(await collect("checkout-b"));
    } finally {
      process.chdir(cwd);
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("distinguishes byte-identical chunks in different sections", async () => {
    const body = { summary: "Identical body text that appears twice in one document." };
    const chunks = await chunkDocument(
      {
        sourcePath: "guide.json",
        contentType: "json",
        sections: [
          { text: JSON.stringify(body, null, 2), meta: { keyPath: "first" } },
          { text: JSON.stringify(body, null, 2), meta: { keyPath: "second" } },
        ],
      },
      heuristicPlan({ sourcePath: "guide.json", embeddingModel: "text-embedding-3-small" }),
    );
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.text).toBe(chunks[1]!.text);
    expect(chunks[0]!.id).not.toBe(chunks[1]!.id);
  });

  it("re-embeds nothing when sections are merely reordered", async () => {
    const before = await ids("guide.md", doc(sections));
    const after = await ids("guide.md", doc([...sections].reverse()));
    expect(after).not.toEqual(before);
    expect([...after].sort()).toEqual([...before].sort());
  });
});

describe("record identity for CSV and JSONL", () => {
  const parseRecords = async (name: string, body: string) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "auto-embed-records-"));
    const file = path.join(dir, name);
    await fsp.writeFile(file, body);
    return { dir, doc: await parseFile(file) };
  };
  // The source key is pinned so IDs do not depend on the temp directory.
  const chunkRecords = async (name: string, body: string) => {
    const { dir, doc } = await parseRecords(name, body);
    try {
      return await chunkDocument(doc, heuristicPlan({ sourcePath: name, embeddingModel: "text-embedding-3-small" }), {
        sourceKey: name,
      });
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  };
  const byText = (chunks: { id: string; text: string }[]) =>
    new Map(chunks.map((chunk) => [chunk.text, chunk.id]));

  const csv = (...rows: string[]) => ["id,name", ...rows].join("\n") + "\n";
  const jsonl = (...lines: object[]) => lines.map((line) => JSON.stringify(line)).join("\n") + "\n";

  it("keeps CSV row IDs when a row is inserted at the top", async () => {
    const before = await chunkRecords("people.csv", csv("1,Ada", "2,Alan", "3,Grace"));
    const after = await chunkRecords("people.csv", csv("0,Inserted", "1,Ada", "2,Alan", "3,Grace"));

    expect(before).toHaveLength(3);
    expect(after).toHaveLength(4);
    const afterIds = byText(after);
    for (const chunk of before) expect(afterIds.get(chunk.text)).toBe(chunk.id);
    // The row number is still there for display, it just is not the identity:
    // Alan moved from row 2 to row 3 and kept his ID.
    expect(after[2]!.meta.row).toBe(3);
    expect(after[0]!.meta.row).toBe(1);
  });

  it("keeps JSONL line IDs when a line is inserted at the top", async () => {
    const before = await chunkRecords(
      "events.jsonl",
      jsonl({ id: 1, name: "Ada" }, { id: 2, name: "Alan" }),
    );
    const after = await chunkRecords(
      "events.jsonl",
      jsonl({ id: 0, name: "Inserted" }, { id: 1, name: "Ada" }, { id: 2, name: "Alan" }),
    );

    expect(before).toHaveLength(2);
    expect(after).toHaveLength(3);
    const afterIds = byText(after);
    for (const chunk of before) expect(afterIds.get(chunk.text)).toBe(chunk.id);
    expect(after[1]!.meta.line).toBe(2);
  });

  it("keeps byte-identical duplicate records distinct on both sides of a CSV", async () => {
    const chunks = await chunkRecords("dupes.csv", csv("1,Ada", "2,Alan", "1,Ada"));
    expect(chunks).toHaveLength(3);
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(3);
    expect(chunks[0]!.text).toBe(chunks[2]!.text);
    expect(chunks[0]!.id).not.toBe(chunks[2]!.id);
  });

  it("keeps duplicate JSONL lines distinct and stable under an insertion above them", async () => {
    const before = await chunkRecords("dupes.jsonl", jsonl({ id: 1 }, { id: 1 }));
    const after = await chunkRecords("dupes.jsonl", jsonl({ id: 0 }, { id: 1 }, { id: 1 }));

    expect(before).toHaveLength(2);
    expect(before[0]!.id).not.toBe(before[1]!.id);
    expect(after).toHaveLength(3);
    expect(after.slice(1).map((chunk) => chunk.id)).toEqual(before.map((chunk) => chunk.id));
  });

  it("retires the deleted row's ID and leaves every other row alone", async () => {
    const before = await chunkRecords("people.csv", csv("1,Ada", "2,Alan", "3,Grace"));
    const after = await chunkRecords("people.csv", csv("1,Ada", "3,Grace"));

    const removed = before.filter((chunk) => !after.some((kept) => kept.id === chunk.id));
    expect(removed).toHaveLength(1);
    expect(removed[0]!.text).toContain("Alan");
    const beforeIds = new Set(before.map((chunk) => chunk.id));
    // The remaining rows keep their IDs; nothing re-points at the deleted one.
    for (const chunk of after) expect(beforeIds.has(chunk.id)).toBe(true);
  });

  it("keeps one ID per surviving copy when a duplicate row is deleted", async () => {
    const before = await chunkRecords("dupes.csv", csv("1,Ada", "2,Alan", "1,Ada"));
    const after = await chunkRecords("dupes.csv", csv("1,Ada", "2,Alan"));

    expect(after).toHaveLength(2);
    expect(after.map((chunk) => chunk.id).sort()).toEqual(
      before.slice(0, 2).map((chunk) => chunk.id).sort(),
    );
  });

  it("gives a changed record a new ID without disturbing its neighbours", async () => {
    const before = await chunkRecords("people.csv", csv("1,Ada", "2,Alan", "3,Grace"));
    const after = await chunkRecords("people.csv", csv("1,Ada", "2,Alan Turing", "3,Grace"));

    const afterIds = byText(after);
    expect(afterIds.get(before[0]!.text)).toBe(before[0]!.id);
    expect(afterIds.get(before[2]!.text)).toBe(before[2]!.id);
    expect(afterIds.get(before[1]!.text)).toBeUndefined();
  });
});
