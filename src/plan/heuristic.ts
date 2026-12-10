import path from "node:path";
import { VectorDbName } from "../config/schema.js";
import { contentExtension } from "../util/extensions.js";
import { assertCollectionName, normalizeCollectionName } from "../vector-dbs/naming.js";
import { EmbedPlan, EmbedPlanSchema, SplitterName } from "./schema.js";

interface HeuristicInput {
  sourcePath: string;
  embeddingModel: string;
  /** Target DB; drives which collection names are legal. Defaults to chroma. */
  db?: VectorDbName;
  /** Optional overrides from CLI flags. */
  overrides?: Partial<Pick<EmbedPlan, "splitter" | "chunkSize" | "overlap" | "collection" | "metadata">>;
}

const EXT_TO_SPLITTER: Record<string, SplitterName> = {
  ".md": "markdown",
  ".mdx": "markdown",
  ".markdown": "markdown",
  ".pdf": "pdf",
  ".html": "html",
  ".htm": "html",
  ".docx": "markdown", // mammoth → markdown
  ".csv": "csv",
  ".json": "recursive",
  ".jsonl": "jsonl",
  ".ndjson": "jsonl",
  ".txt": "recursive",
  ".text": "recursive",
  ".log": "recursive",
  ".ts": "code",
  ".tsx": "code",
  ".js": "code",
  ".jsx": "code",
  ".mjs": "code",
  ".cjs": "code",
  ".py": "code",
  ".go": "code",
  ".rs": "code",
  ".java": "code",
};

const DEFAULT_CHUNK_SIZE = 800;
const DEFAULT_OVERLAP = 100;

/** Per-splitter chunk-size override. CSV/JSONL chunks are row-sized; setting a
 *  huge cap lets even chatty rows through without splitting. */
const CHUNK_SIZE_OVERRIDES: Partial<Record<SplitterName, number>> = {
  csv: 4096,
  jsonl: 4096,
};

export function heuristicPlan(input: HeuristicInput): EmbedPlan {
  const ext = contentExtension(input.sourcePath);
  const splitter: SplitterName =
    input.overrides?.splitter ?? EXT_TO_SPLITTER[ext] ?? "recursive";
  const chunkSize =
    input.overrides?.chunkSize ?? CHUNK_SIZE_OVERRIDES[splitter] ?? DEFAULT_CHUNK_SIZE;
  const overlap = input.overrides?.overlap ?? DEFAULT_OVERLAP;
  const db = input.db ?? "chroma";
  const explicitCollection = input.overrides?.collection;
  if (explicitCollection !== undefined) assertCollectionName(explicitCollection, db);
  const collection = explicitCollection ?? deriveCollectionName(input.sourcePath, db);

  const plan: EmbedPlan = {
    version: 1,
    splitter,
    chunkSize,
    overlap,
    metadata: input.overrides?.metadata ?? {},
    collection,
    embeddingModel: input.embeddingModel,
  };

  return EmbedPlanSchema.parse(plan);
}

/**
 * Filename → kebab-case collection. "Foo Bar.PDF" → "foo-bar".
 * Strips the extension and any leading characters that the schema regex
 * forbids, then normalises the result into a name the target DB accepts
 * (pgvector, for example, uses "_" instead of "-").
 */
export function deriveCollectionName(sourcePath: string, db: VectorDbName = "chroma"): string {
  const base = path.basename(sourcePath, path.extname(sourcePath));
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^[^a-z0-9]+/, "");
  return normalizeCollectionName(slug || "default", db);
}
