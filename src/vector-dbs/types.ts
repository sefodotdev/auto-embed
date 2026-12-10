import { Embedded } from "../embed/engine.js";

export interface CollectionInfo {
  dim: number;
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
  /** Optional lifecycle hook for adapters that spawn a subprocess (chroma local). */
  close?(): Promise<void>;
}
