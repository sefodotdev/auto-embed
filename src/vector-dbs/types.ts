import { Embedded } from "../embed/engine.js";

export interface CollectionInfo {
  dim: number;
}

/**
 * One row as the collection itself remembers it. `sourcePath` is the value the
 * chunker stamped into the payload, so a collection can be attributed back to
 * sources even when the manifest that recorded them is gone.
 */
export interface StoredRow {
  id: string;
  sourcePath?: string;
}

export interface VectorDB {
  readonly name: string;
  ensureCollection(name: string, dim: number): Promise<void>;
  describeCollection(name: string): Promise<CollectionInfo | null>;
  upsert(collection: string, rows: Embedded[]): Promise<void>;
  deleteByIds(collection: string, ids: string[]): Promise<void>;
  /**
   * Rewrite payload metadata for existing rows without touching their vectors.
   * Used to keep retained chunks' metadata in step with a re-chunked document.
   * Adapters that cannot do this cheaply omit it; the pipeline then re-embeds.
   */
  updateMetadata?(
    collection: string,
    rows: ReadonlyArray<{ id: string; meta: Record<string, unknown> }>,
  ): Promise<void>;
  /**
   * Every row the collection holds, id plus the source path its metadata names.
   * Used to find rows no manifest entry claims (`--prune-orphans`) after a
   * manifest was lost, which no id list in `.auto-embed/` can reach. Adapters
   * that cannot enumerate rows omit it, and the option then refuses.
   */
  scan?(collection: string): Promise<readonly StoredRow[]>;
  /** Optional lifecycle hook for adapters that spawn a subprocess (chroma local). */
  close?(): Promise<void>;
}
