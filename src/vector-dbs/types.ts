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
  /** The chunk id this tool wrote, or the adapter's own id for a foreign row. */
  id: string;
  /**
   * Set when the adapter stores rows under an id of its own shape: qdrant
   * accepts only integers or UUIDs, so it remembers the point id here and
   * `deleteNativeIds` deletes by it. An id that came out of the collection goes
   * back into it unchanged, never re-derived from a string.
   */
  nativeId?: string | number;
  sourcePath?: string;
}

export interface VectorDB {
  readonly name: string;
  /**
   * Stable description of the destination this adapter writes to — host:port for
   * a remote server, the persist path for a local one — so a lockfile can tell
   * two servers of the same kind apart. Must be answerable from configuration
   * alone: no network, no credentials in the returned string (a lockfile stores
   * a hash of it, but the value is also readable in debug logs).
   *
   * Optional so a third-party adapter keeps working; without it the lockfile
   * records the adapter name only, exactly as version 1 did.
   */
  targetIdentity?(): string;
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
  /**
   * Delete rows a `scan` reported under an adapter-native id. Required whenever
   * `scan` may set `nativeId`; the caller never re-derives an id from a string.
   */
  deleteNativeIds?(collection: string, ids: ReadonlyArray<string | number>): Promise<void>;
  /** Optional lifecycle hook for adapters that spawn a subprocess (chroma local). */
  close?(): Promise<void>;
}
