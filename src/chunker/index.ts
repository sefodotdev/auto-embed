import crypto from "node:crypto";
import { ParsedDocument, ParsedSection, ParsedSource } from "../parsers/types.js";
import { EmbedPlan } from "../plan/schema.js";
import { separatorsForLanguage } from "./code.js";
import { splitMarkdownSection } from "./markdown.js";
import { DEFAULT_SEPARATORS, recursiveSplit, TokenCounter } from "./recursive.js";
import { countTokensSync, primeTokenizer } from "./tokens.js";
import { lockfileSourceKey } from "../lockfile.js";

/** Bump on ANY chunker algorithm change. Invalidates all lockfiles. */
export const CHUNKER_VERSION = "7";

export interface Chunk {
  id: string;
  text: string;
  meta: Record<string, unknown>;
}

/**
 * A chunk's place in the document's *structure* rather than in its byte stream:
 * the heading breadcrumb for markdown/html/docx, the page for pdf, the JSON path
 * for structured documents. A csv row or jsonl line has no structure beyond
 * itself — its row/line number is only its position in the current file — so it
 * contributes the constant "record" locator and is identified by its text, with
 * the ordinal separating byte-identical records. Unstructured sources fall back
 * to one "block" locator. Deliberately excludes document-wide chunk offsets and
 * record positions: inserting a section or a record must not shift any other
 * chunk's locator.
 */
function structuralLocator(meta: Record<string, unknown>): string {
  if (Array.isArray(meta.headerPath)) {
    const headers = meta.headerPath.filter(
      (header): header is string => typeof header === "string" && header.trim() !== "",
    );
    return `header:${JSON.stringify(headers)}`;
  }
  if (typeof meta.pageNumber === "number") return `page:${meta.pageNumber}`;
  if (typeof meta.keyPath === "string") return `key:${meta.keyPath}`;
  if (typeof meta.row === "number") return "record";
  if (typeof meta.line === "number") return "record";
  return "block";
}

/**
 * ID source for the chunks of one document. The in-block ordinal counts how many
 * byte-identical chunks already claimed the same structural locator: it keeps a
 * structural unit split across several chunks, and two copies of the same
 * paragraph in different sections, distinct. Any edit elsewhere in the document
 * leaves a chunk's locator and ordinal alone, so its ID survives.
 */
function createChunkIdFor(sourceKey: string): (locator: string, text: string) => string {
  // Counting keys are the ordinal-0 digest rather than the text itself: a large
  // JSONL or text source would otherwise keep every chunk's full text reachable
  // for the whole pass, defeating the streaming memory bound.
  const claimed = new Map<string, number>();
  return (locator, text) => {
    const base = chunkId(sourceKey, locator, 0, text);
    const ordinal = claimed.get(base) ?? 0;
    claimed.set(base, ordinal + 1);
    return ordinal === 0 ? base : chunkId(sourceKey, locator, ordinal, text);
  };
}

export interface ChunkSourceOptions {
  /**
   * Namespace for chunk IDs; defaults to the cwd-relative source path. It is the
   * same identity the lockfile is keyed by, so IDs stay stable when the checkout
   * moves but never collide between two distinct files.
   */
  sourceKey?: string;
}

export async function chunkDocument(
  document: ParsedDocument,
  plan: EmbedPlan,
  opts: ChunkSourceOptions = {},
): Promise<Chunk[]> {
  const out: Chunk[] = [];
  const source: ParsedSource = {
    sourcePath: document.sourcePath,
    contentType: document.contentType,
    mode: "sections",
    async *sections() {
      for (const section of document.sections) yield section;
    },
  };
  for await (const chunk of chunkSource(source, plan, opts)) out.push(chunk);
  return out;
}

export async function* chunkSource(
  source: ParsedSource,
  plan: EmbedPlan,
  opts: ChunkSourceOptions = {},
): AsyncGenerator<Chunk> {
  await primeTokenizer();
  const countTokens = cachedTokenCounter(countTokensSync);
  const sourceKey = opts.sourceKey ?? lockfileSourceKey(source.sourcePath);
  if (source.mode === "stream-text") {
    yield* chunkStreamingText(source, plan, countTokens, sourceKey);
    return;
  }

  const chunkIds = createChunkIdFor(sourceKey);
  let sectionIndex = 0;
  let chunkIndex = 0;
  for await (const section of source.sections()) {
    const document = documentShape(source);
    const pieces = await splitSection(section, document, plan, countTokens);
    let chunkInSection = 0;
    for (const text of pieces) {
      const chunk = createChunk(
        source,
        plan,
        section.meta,
        sectionIndex,
        chunkInSection,
        chunkIndex,
        text,
        chunkIds,
      );
      if (!chunk) continue;
      yield chunk;
      chunkInSection++;
      chunkIndex++;
    }
    sectionIndex++;
  }
}

async function* chunkStreamingText(
  source: ParsedSource,
  plan: EmbedPlan,
  countTokens: TokenCounter,
  sourceKey: string,
): AsyncGenerator<Chunk> {
  const chunkIds = createChunkIdFor(sourceKey);
  let buffer = "";
  let baseMeta: Record<string, unknown> = {};
  let chunkIndex = 0;
  const flushAtChars = Math.max(plan.chunkSize * 8, 4096);

  for await (const section of source.sections()) {
    baseMeta = { ...baseMeta, ...section.meta };
    buffer += section.text;
    if (buffer.length < flushAtChars) continue;

    const pieces = await splitStreamingBuffer(buffer, baseMeta, source, plan, countTokens);
    if (pieces.length < 2) continue;
    const carry = pieces.pop() ?? "";
    for (const piece of pieces) {
      const chunk = createChunk(source, plan, baseMeta, 0, chunkIndex, chunkIndex, piece, chunkIds);
      if (!chunk) continue;
      yield chunk;
      chunkIndex++;
    }
    buffer = carry;
  }

  for (const piece of await splitStreamingBuffer(buffer, baseMeta, source, plan, countTokens)) {
    const chunk = createChunk(source, plan, baseMeta, 0, chunkIndex, chunkIndex, piece, chunkIds);
    if (!chunk) continue;
    yield chunk;
    chunkIndex++;
  }
}

async function splitStreamingBuffer(
  text: string,
  meta: Record<string, unknown>,
  source: ParsedSource,
  plan: EmbedPlan,
  countTokens: TokenCounter,
): Promise<string[]> {
  if (!text) return [];
  const effectivePlan = plan.splitter === "csv" || plan.splitter === "jsonl"
    ? { ...plan, splitter: "recursive" as const }
    : plan;
  return splitSection(
    { text, meta },
    documentShape(source),
    effectivePlan,
    countTokens,
  );
}

function cachedTokenCounter(base: TokenCounter): TokenCounter {
  const cache = new Map<string, number>();
  return (text: string) => {
    if (text.length > 4096) return base(text);
    const cached = cache.get(text);
    if (cached !== undefined) return cached;
    const count = base(text);
    if (cache.size >= 4096) cache.clear();
    cache.set(text, count);
    return count;
  };
}

function createChunk(
  source: ParsedSource,
  plan: EmbedPlan,
  sectionMeta: Record<string, unknown>,
  sectionIndex: number,
  chunkInSection: number,
  chunkIndex: number,
  text: string,
  chunkIds: (locator: string, text: string) => string,
): Chunk | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const meta: Record<string, unknown> = {
    ...sectionMeta,
    ...plan.metadata,
    sectionIndex,
    chunkInSection,
    sourcePath: source.sourcePath,
    contentType: source.contentType,
    chunkIndex,
  };
  return {
    id: chunkIds(structuralLocator(sectionMeta), trimmed),
    text: trimmed,
    meta,
  };
}

function documentShape(source: ParsedSource): ParsedDocument {
  return {
    sourcePath: source.sourcePath,
    contentType: source.contentType,
    sections: [],
  };
}

async function splitSection(
  section: ParsedSection,
  document: ParsedDocument,
  plan: EmbedPlan,
  countTokens: TokenCounter,
): Promise<string[]> {
  const pieces = await splitSectionSemantically(section, document, plan, countTokens);
  return pieces.flatMap((piece) => enforceAtomicLimit(piece, plan.chunkSize, countTokens));
}

async function splitSectionSemantically(
  section: ParsedSection,
  _document: ParsedDocument,
  plan: EmbedPlan,
  countTokens: TokenCounter,
): Promise<string[]> {
  if (
    section.meta.structuralFormat === "markdown" &&
    (plan.splitter === "html" || plan.splitter === "markdown")
  ) {
    return splitMarkdownSection(section.text, {
      chunkSize: plan.chunkSize,
      overlap: plan.overlap,
      countTokens,
      headerPath: Array.isArray(section.meta.headerPath)
        ? section.meta.headerPath.filter((header): header is string => typeof header === "string")
        : [],
    });
  }
  switch (plan.splitter) {
    case "csv":
    case "jsonl":
      // Parser already emitted one section per row / line. The outer hard
      // guard still divides a pathological atomic record that exceeds the cap.
      return [section.text];
    case "markdown":
      return splitMarkdownSection(section.text, {
        chunkSize: plan.chunkSize,
        overlap: plan.overlap,
        countTokens,
        headerPath: Array.isArray(section.meta.headerPath)
          ? section.meta.headerPath.filter((header): header is string => typeof header === "string")
          : [],
      });
    case "code": {
      const language = String(section.meta.language ?? "unknown");
      return runRecursive(section.text, separatorsForLanguage(language), plan, countTokens);
    }
    case "html":
      return runRecursive(section.text, DEFAULT_SEPARATORS.html!, plan, countTokens);
    case "pdf":
    case "recursive":
    default:
      return runRecursive(section.text, DEFAULT_SEPARATORS.recursive!, plan, countTokens);
  }
}

function enforceAtomicLimit(
  text: string,
  chunkSize: number,
  countTokens: TokenCounter,
): string[] {
  if (countTokens(text) <= chunkSize) return [text];
  const semanticFallback = recursiveSplit(text, {
    // Stop at word boundaries here. If a single word/line is still too large,
    // the code-point fallback below handles it without the recursive
    // splitter's expensive character-by-character merge path.
    separators: ["\n\n", "\n", ". ", " "],
    chunkSize,
    overlap: 0,
    countTokens,
  });
  return semanticFallback.flatMap((piece) =>
    countTokens(piece) <= chunkSize
      ? [piece]
      : splitByCodePointBudget(piece, chunkSize, countTokens),
  );
}

function splitByCodePointBudget(
  text: string,
  chunkSize: number,
  countTokens: TokenCounter,
): string[] {
  const characters = Array.from(text);
  const out: string[] = [];
  let start = 0;
  const totalTokens = Math.max(1, countTokens(text));
  const estimatedSpan = Math.max(
    1,
    Math.floor((characters.length / totalTokens) * chunkSize * 0.9),
  );
  while (start < characters.length) {
    let best = Math.min(characters.length, start + estimatedSpan);
    let low = start + 1;
    let high = best;
    if (countTokens(characters.slice(start, best).join("")) <= chunkSize) {
      low = best + 1;
      high = Math.min(characters.length, start + Math.ceil(estimatedSpan / 0.9));
    } else {
      best = start;
    }
    while (low <= high) {
      const end = Math.floor((low + high) / 2);
      const candidate = characters.slice(start, end).join("");
      if (countTokens(candidate) <= chunkSize) {
        best = end;
        low = end + 1;
      } else {
        high = end - 1;
      }
    }
    // A positive chunk size normally fits at least one code point. Retaining
    // one indivisible point is the only non-corrupting fallback if it does not.
    if (best === start) best = start + 1;
    const fragment = characters.slice(start, best).join("").trim();
    if (fragment) out.push(fragment);
    start = best;
  }
  return out;
}

function runRecursive(
  text: string,
  separators: string[],
  plan: EmbedPlan,
  countTokens: TokenCounter,
): string[] {
  if (countTokens(text) <= plan.chunkSize) return [text];
  return recursiveSplit(text, {
    separators,
    chunkSize: plan.chunkSize,
    overlap: plan.overlap,
    countTokens,
  });
}

/**
 * Deterministic chunk ID, and the collection-wide row key:
 * sha256(domain + chunkerVersion + sourceKey + locator + ordinal + text)[:16].
 *
 * Content-addressed on top of a structural locator, so an edit re-embeds only the
 * chunks whose text or structure changed and a moved checkout re-embeds nothing.
 * `sourceKey` is the cwd-relative source path: two different files must never
 * share an ID, because sharing one would make them overwrite and delete each
 * other's vectors, while a relative path keeps a relocated checkout identical.
 * Renaming a file therefore re-embeds it — it is a different source.
 *
 * Must not depend on Date.now(), Math.random(), the absolute source path, or any
 * other ambient input.
 */
export function chunkId(sourceKey: string, locator: string, ordinal: number, text: string): string {
  const h = crypto.createHash("sha256");
  h.update("auto-embed:chunk:v1");
  h.update("\u0000");
  h.update(CHUNKER_VERSION);
  h.update("\u0000");
  h.update(sourceKey);
  h.update("\u0000");
  h.update(locator);
  h.update("\u0000");
  h.update(String(ordinal));
  h.update("\u0000");
  h.update(text);
  return h.digest("hex").slice(0, 16);
}
