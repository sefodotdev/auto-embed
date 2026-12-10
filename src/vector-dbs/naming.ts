import { isIP } from "node:net";
import { VectorDbName } from "../config/schema.js";
import { AutoEmbedError, ExitCode } from "../errors.js";

export interface CollectionNameRule {
  readonly minLength: number;
  readonly maxLength: number;
  /** Anchored pattern the whole name must match. */
  readonly pattern: RegExp;
  /** Separator used when a derived filename has to be normalised. */
  readonly separator: "-" | "_";
  /** Human-readable form of the rule, used in error messages. */
  readonly description: string;
  /** Extra DB-specific restrictions the pattern cannot express. */
  readonly extra?: (name: string) => boolean;
}

/**
 * What each vector DB actually accepts as a collection / index / table name.
 * Kept in one place so plan-time validation matches every adapter.
 */
export const COLLECTION_NAME_RULES: Record<VectorDbName, CollectionNameRule> = {
  // Chroma 3.x server error: "Expected a name containing 3-512 characters
  // from [a-zA-Z0-9._-], starting and ending with a character in [a-zA-Z0-9]".
  // Its validator (rust/types/src/validators.rs) also rejects names containing
  // ".." and names that parse as an IP address.
  chroma: {
    minLength: 3,
    maxLength: 512,
    pattern: /^[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9]$/,
    separator: "-",
    description:
      '3-512 characters from [a-zA-Z0-9._-], starting and ending with an alphanumeric character, without ".." and not an IP address',
    extra: (name) => !name.includes("..") && isIP(name) === 0,
  },
  // pgvector tables are PostgreSQL identifiers. The adapter quotes the name
  // but rejects anything outside [a-z_][a-z0-9_]* (VALID_TABLE in
  // src/vector-dbs/pgvector.ts); PostgreSQL truncates identifiers past
  // NAMEDATALEN-1 = 63 bytes.
  pgvector: {
    minLength: 1,
    maxLength: 63,
    pattern: /^[a-z_][a-z0-9_]*$/,
    separator: "_",
    description: "[a-z_][a-z0-9_]* (at most 63 characters)",
  },
  // Pinecone CreateIndexRequest docs (in @pinecone-database/pinecone): "1-45
  // characters long, start and end with an alphanumeric character, and
  // consist only of lower case alphanumeric characters or '-'".
  pinecone: {
    minLength: 1,
    maxLength: 45,
    pattern: /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    separator: "-",
    description:
      "1-45 lowercase alphanumeric characters or '-', starting and ending with an alphanumeric character",
  },
  // Qdrant's StrictCollectionPath allows 1-255 characters and
  // validate_collection_name rejects < > : " / \ | ? * and NUL
  // (lib/common/common/src/validation.rs in qdrant/qdrant).
  qdrant: {
    minLength: 1,
    maxLength: 255,
    pattern: /^[^<>:"/\\|?*\0]{1,255}$/,
    separator: "-",
    description: '1-255 characters without < > : " / \\ | ? * or NUL, excluding "." and ".."',
    // The REST client inserts the name straight into /collections/{name}, so
    // "." and ".." would be resolved as path segments by the HTTP client.
    extra: (name) => name !== "." && name !== "..",
  },
};

export function isValidCollectionName(name: string, db: VectorDbName): boolean {
  const rule = COLLECTION_NAME_RULES[db];
  return (
    name.length >= rule.minLength &&
    name.length <= rule.maxLength &&
    rule.pattern.test(name) &&
    (rule.extra?.(name) ?? true)
  );
}

function trimSeparators(name: string, separator: "-" | "_"): string {
  return name.replace(separator === "_" ? /^_+|_+$/g : /^-+|-+$/g, "");
}

/**
 * Reduce a derived name into something the target DB accepts. Deterministic:
 * the same input and target always produce the same name.
 */
export function normalizeCollectionName(raw: string, db: VectorDbName): string {
  const rule = COLLECTION_NAME_RULES[db];
  if (isValidCollectionName(raw, db)) return raw;

  let name = raw.toLowerCase().replace(/[^a-z0-9]+/g, rule.separator);
  name = trimSeparators(name, rule.separator);
  // pgvector identifiers may not start with a digit; "_" is a legal prefix.
  if (db === "pgvector" && /^[0-9]/.test(name)) name = "_" + name;
  if (!name) name = "default";

  if (name.length > rule.maxLength) {
    name = name.slice(0, rule.maxLength);
    // PostgreSQL truncates long identifiers at 63 bytes itself; a trailing
    // "_" is legal there, so keep it to preserve the physical table name.
    // Chroma/Pinecone reject a trailing "-", hence the trim fallback.
    if (!isValidCollectionName(name, db)) name = trimSeparators(name, rule.separator);
  }
  if (name.length < rule.minLength) {
    name = (name + rule.separator + "docs").slice(0, rule.maxLength);
  }
  return isValidCollectionName(name, db) ? name : "default";
}

/**
 * Throw an AutoEmbedError when a user-supplied name is illegal for the target,
 * suggesting the normalised form as the fix.
 */
export function assertCollectionName(name: string, db: VectorDbName): void {
  if (isValidCollectionName(name, db)) return;
  const rule = COLLECTION_NAME_RULES[db];
  throw new AutoEmbedError(
    `${db}: invalid collection name "${name}" — must be ${rule.description}.`,
    ExitCode.UserConfig,
    `Use --collection ${normalizeCollectionName(name, db)} instead.`,
  );
}
