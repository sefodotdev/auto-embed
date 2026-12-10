import { describe, expect, it } from "vitest";
import { VectorDbName } from "../src/config/schema.js";
import { AutoEmbedError } from "../src/errors.js";
import { deriveCollectionName } from "../src/plan/heuristic.js";
import {
  assertCollectionName,
  isValidCollectionName,
  normalizeCollectionName,
} from "../src/vector-dbs/naming.js";

const TARGETS: VectorDbName[] = ["chroma", "pgvector", "pinecone", "qdrant"];

interface Row {
  label: string;
  value: string;
  /** Expected deriveCollectionName(`${value}.md`, db) per target. */
  derived: Record<VectorDbName, string>;
  /** Whether an explicit --collection of `value` is legal for each target. */
  explicitLegal: Record<VectorDbName, boolean>;
}

const LONG = "x".repeat(513);

const ROWS: Row[] = [
  {
    label: "1-char name",
    value: "a",
    derived: { chroma: "a-docs", pgvector: "a", pinecone: "a", qdrant: "a" },
    explicitLegal: { chroma: false, pgvector: true, pinecone: true, qdrant: true },
  },
  {
    label: "2-char name",
    value: "ab",
    derived: { chroma: "ab-docs", pgvector: "ab", pinecone: "ab", qdrant: "ab" },
    explicitLegal: { chroma: false, pgvector: true, pinecone: true, qdrant: true },
  },
  {
    label: "hyphen",
    value: "my-doc",
    derived: { chroma: "my-doc", pgvector: "my_doc", pinecone: "my-doc", qdrant: "my-doc" },
    explicitLegal: { chroma: true, pgvector: false, pinecone: true, qdrant: true },
  },
  {
    label: "leading digit",
    value: "9lives",
    derived: { chroma: "9lives", pgvector: "_9lives", pinecone: "9lives", qdrant: "9lives" },
    explicitLegal: { chroma: true, pgvector: false, pinecone: true, qdrant: true },
  },
  {
    label: "uppercase",
    value: "MyDocs",
    derived: { chroma: "mydocs", pgvector: "mydocs", pinecone: "mydocs", qdrant: "mydocs" },
    explicitLegal: { chroma: true, pgvector: false, pinecone: false, qdrant: true },
  },
  {
    label: "spaces",
    value: "my docs",
    derived: { chroma: "my-docs", pgvector: "my_docs", pinecone: "my-docs", qdrant: "my-docs" },
    explicitLegal: { chroma: false, pgvector: false, pinecone: false, qdrant: true },
  },
  {
    label: "513 characters",
    value: LONG,
    derived: {
      chroma: "x".repeat(512),
      pgvector: "x".repeat(63),
      pinecone: "x".repeat(45),
      qdrant: "x".repeat(255),
    },
    explicitLegal: { chroma: false, pgvector: false, pinecone: false, qdrant: false },
  },
  {
    label: "pgvector truncation boundary",
    value: "a".repeat(62) + "_b",
    derived: {
      chroma: "a".repeat(62) + "_b",
      pgvector: "a".repeat(62) + "_",
      pinecone: "a".repeat(45),
      qdrant: "a".repeat(62) + "_b",
    },
    explicitLegal: { chroma: true, pgvector: false, pinecone: false, qdrant: true },
  },
  {
    label: "normal name",
    value: "handbook",
    derived: { chroma: "handbook", pgvector: "handbook", pinecone: "handbook", qdrant: "handbook" },
    explicitLegal: { chroma: true, pgvector: true, pinecone: true, qdrant: true },
  },
  {
    label: "dotted version",
    value: "docs.v1",
    derived: { chroma: "docs-v1", pgvector: "docs_v1", pinecone: "docs-v1", qdrant: "docs-v1" },
    explicitLegal: { chroma: true, pgvector: false, pinecone: false, qdrant: true },
  },
  {
    label: "double period",
    value: "a..b",
    derived: { chroma: "a-b", pgvector: "a_b", pinecone: "a-b", qdrant: "a-b" },
    explicitLegal: { chroma: false, pgvector: false, pinecone: false, qdrant: true },
  },
  {
    label: "IP address",
    value: "127.0.0.1",
    derived: {
      chroma: "127-0-0-1",
      pgvector: "_127_0_0_1",
      pinecone: "127-0-0-1",
      qdrant: "127-0-0-1",
    },
    explicitLegal: { chroma: false, pgvector: false, pinecone: false, qdrant: true },
  },
];

describe.each(TARGETS)("collection names for %s", (db) => {
  describe.each(ROWS)("$label", (row) => {
    it("derives a legal name deterministically", () => {
      const derived = deriveCollectionName(`${row.value}.md`, db);
      expect(derived).toBe(row.derived[db]);
      expect(isValidCollectionName(derived, db)).toBe(true);
      // A legal name is left untouched; an illegal one is rewritten.
      const normalized = normalizeCollectionName(row.value, db);
      expect(isValidCollectionName(normalized, db)).toBe(true);
      expect(normalized).toBe(row.explicitLegal[db] ? row.value : row.derived[db]);
      expect(deriveCollectionName(`${row.value}.md`, db)).toBe(derived);
    });

    it("accepts or rejects an explicit --collection value", () => {
      if (row.explicitLegal[db]) {
        expect(() => assertCollectionName(row.value, db)).not.toThrow();
        return;
      }
      expect(() => assertCollectionName(row.value, db)).toThrow(/invalid collection name/);
    });
  });
});

describe("assertCollectionName", () => {
  it("rejects qdrant path-segment names but keeps dotted names", () => {
    expect(() => assertCollectionName(".", "qdrant")).toThrow(/invalid collection name/);
    expect(() => assertCollectionName("..", "qdrant")).toThrow(/invalid collection name/);
    expect(() => assertCollectionName("docs.v1", "qdrant")).not.toThrow();
  });

  it("names the rule and suggests a legal alternative", () => {
    try {
      assertCollectionName("my-doc", "pgvector");
      throw new Error("expected assertCollectionName to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AutoEmbedError);
      const e = err as AutoEmbedError;
      expect(e.message).toContain("[a-z_][a-z0-9_]*");
      expect(e.hint).toContain("--collection my_doc");
    }
  });
});
