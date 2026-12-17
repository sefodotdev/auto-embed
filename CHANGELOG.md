# Changelog

All notable changes to `@seifkhaled/auto-embed` are documented here. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- **Lockfile schema version 2.** A lockfile now records the destination it wrote
  to — the adapter plus a fingerprint of the server (host:port, which for a local
  Chroma is its daemon endpoint) — a durable `pendingRefresh` intent for metadata
  rewrites done in place, and refuses a version it does not understand instead of
  parsing it with a schema that would drop the fields it carries. A version 1
  lockfile is migrated in memory; its `pending` keeps its meaning, and because it
  names no server, the first run over it re-embeds the source once rather than
  trusting a destination it cannot identify. A retraction that v1 lockfile still
  recorded — which names no destination — is carried into the version 2 file as
  `legacyPending`: it is kept as a record of a delete that never landed and never
  authorizes one, so `pending` stays reserved for this destination's own
  unfinished work. Nothing a run does retires an entry, because writing a row
  here says nothing about the row it named elsewhere. Recovering those rows is
  manual and partial: `--prune-orphans` scans one destination, so a row that
  moved from A to B has to be looked for on A, and the sweep skips IDs the
  current manifest claims — it cannot find every recorded retraction.
- **One run per source.** The pipeline holds an exclusive lease at
  `.auto-embed/<source id>.run.lock.<n>` for the whole run, so two invocations
  over one source can no longer interleave: the second waits for the first to
  publish, then starts from what it published. A lease is reclaimed as soon as
  its holder's process is gone, and after two hours for a lease left by another
  machine — and it refreshes its lease while it runs, so a healthy run that lasts
  longer than that window is not reclaimed out from under itself. Ownership is
  checked before every batch write and once after it, so a holder that loses the
  lease stops without recording or publishing that batch. Two windows remain and
  neither can be fenced through the adapters' APIs. A holder suspended past the
  expiry can land a store mutation it had already sent, or one it dispatches in
  the moment before its next ownership check; ownership is asserted before each
  mutation and again after it, so such a run can neither checkpoint nor publish
  over its successor. And publication is a check followed by a write: once
  `assertHeld()` has returned, a remote holder's lease can still expire and a
  successor publish before this run's lockfile lands, which then replaces the
  successor's file. No adapter offers a conditional write, and a re-run with
  `--force` rewrites the affected rows.

### Fixed

- A retried retarget resumes the batches it already wrote. The in-progress job
  key now carries the destination, so a retarget's checkpoint belongs to the
  server it was written for: a run that dies mid-retarget continues instead of
  re-embedding every chunk on each attempt.
- A repointed vector DB of the same kind with a collection of the same name is no
  longer mistaken for the previous destination, and rows the old lockfile
  superseded are no longer deleted on a server this run cannot prove it wrote to.
- A run that dies after refreshing metadata in place no longer leaves the payload
  it wrote unrecorded: the intent is written before the refresh, the up-to-date
  check refuses while it is set, and the next run repairs the row by replacing it.
  Replacing rather than re-merging is what removes a metadata key the abandoned
  run added: Chroma, Qdrant and Pinecone merge payload keys on update.
- A downgrade from a lockfile carrying a replacement intent no longer loses that
  intent: a build that does not understand the version refuses (exit `5`) rather
  than rewriting the file without it.
- A prune no longer deletes a lockfile that belongs to another destination. A
  lockfile is keyed by source, so the same source synced to two servers has one
  lockfile, and it may be the second server's only record of an interrupted
  refresh. `--prune` and `--prune-orphans` now drop a lockfile only when it names
  this collection on this server; a foreign one is kept, and the orphan sweep
  says so instead of staying silent.
- A destination is fingerprinted by the host as written: only case and the
  brackets around an IPv6 literal are folded, because only the resolver knows
  where `localhost` lands — it may answer `::1`, where a second listener on the
  same port serves another database. Folding any spelling into another would let
  a run report that destination up to date and write nothing; respelling a host
  instead re-embeds once. A pgvector destination is resolved with `pg`'s own
  parser and then `pg`'s defaults (`PGUSER`, `PGDATABASE`, `PGPORT`, `PGHOST`,
  `PGOPTIONS`, then `USER`/`USERNAME` and the platform account), so a query
  `user`/`port`, a `socket:` URL and an encoded database name all fingerprint as
  the driver reads them; the path names the database and `?dbname=` does not
  override it. The role is part of the identity because unqualified table names
  resolve through `search_path`, which starts at `"$user"`, and the connection is
  opened from that same resolution, so an adapter given a particular environment
  cannot fingerprint one destination and write another.
- A source whose rows a sweep or a prune deleted no longer keeps a checkpoint
  claiming them: a retried run embeds them again instead of resuming past rows
  that are gone. A sweep deletes rows by the id the adapter stored them under —
  never by a re-derived one — and counts only what it actually removed, so
  `--prune-orphans` no longer reports a source it skipped for its lease. Rows
  that belong to no source at all are deleted too, by either kind of id.
- The run-lock epoch floor is written on the first acquisition too, so a
  directory that has just been created can never issue epoch `1` twice.
- A prune takes each source's lease *before* it deletes anything — the same lease
  `runPipeline` holds while publishing — and holds it across the delete, the
  checkpoint cleanup and the unlink. A source another run is working on is left
  whole, rows and lockfile alike, rather than losing its rows behind a lockfile
  that still vouches for them.

## 2.0.0 — 2026-12-10

A single release makes re-ingestion cheap and deterministic. Chunk identity stops
depending on a document's absolute path and chunk index, a new `sync` command
reconciles a collection against a manifest, and collection names are validated
per vector DB before anything is embedded. The new behaviour costs existing users
one re-embed (see Breaking).

### Added

- **`sync` command with `--prune` and `--dry-run`.** `auto-embed sync <inputs> --collection <name>`
  reconciles one collection against a durable manifest at
  `.auto-embed/manifests/<vector-db>-<hash>.manifest.json`. It reports each source
  as added, updated, unchanged or missing, and `--prune` deletes the vectors of a
  source this run covers that no longer exists. Prune is bounded by the inputs the
  run named — a missing source outside them is never deleted, and a run that would
  have to decide about one is refused (exit `1`) before it embeds anything;
  `--prune-all` is the explicit opt-in for reconciling the whole collection.
  `--dry-run` counts what a real run would add, update, re-embed and delete
  without embedding, deleting or writing a manifest. It reads the lockfile the
  pipeline reads, so it reports a re-embed when the lockfile names another
  collection or vector DB (a source synced to A and then to B previews as
  `updated` under A, matching the real run) and predicts the integrity refusal
  (exit `5`) the real run would hit instead of reporting the source as merely
  `updated`. Three previews remain approximate, all narrow. When the preview treats
  a source as retargeted it skips the integrity check while the real run still
  applies it, so a source whose lockfile also names another collection (including
  a `1.2.x` legacy lock) can preview as an add where the real run exits `5`. A
  deletion count derived from a manifest entry that disagrees with the source's
  lockfile can under-report the rows the real run removes. And the preview compares
  content, plan and chunk IDs but not the stored payload, so a chunk whose metadata
  alone changed previews as unchanged while the real run rewrites it. A first
  `--prune` run without a manifest refuses instead of guessing, a run with no
  collection name
  refuses, and an existing empty directory is a legal sync source so the last
  deleted document can still be pruned. See [`docs/sync.md`](./docs/sync.md).
- **`--prune-orphans`.** Deleting a manifest leaves its vectors behind, unnamed by
  anything on disk. This scans the collection, keeps every row the resulting
  manifest claims and deletes the rest, reporting them grouped by source path.
  Chunk metadata carries its `sourcePath` for exactly this. Adapters gained an
  optional `scan`: paged for Chroma, native for pgvector, scroll/payload for
  Qdrant, `listPaginated` + `fetch` for Pinecone, and a clear refusal on an adapter
  that cannot enumerate.
- **Per-vector-DB collection-name validation at plan time.** Chroma, pgvector,
  Pinecone and Qdrant each accept a different name grammar. An explicit
  `--collection` is now checked against the selected DB's real rule — length,
  charset, leading/trailing character, plus Chroma's `..`/IP-address and Qdrant's
  path-segment restrictions and pgvector's 63-byte PostgreSQL truncation — before
  the planner or any provider call runs, so an illegal name fails fast instead of
  at the adapter after spend.
- **`test/collection-name.test.ts`** covering derived-name normalisation and
  rejected explicit names for every supported DB.

### Changed

- **Chunk IDs are content-addressed, not positional.** A chunk's ID is now a hash
  of `CHUNKER_VERSION`, the source's cwd-relative path, a structural locator and
  the chunk text (plus an in-block ordinal when one structural unit splits into
  several chunks). The structural locator is the heading breadcrumb for
  markdown/html/docx, the page for PDF and the JSON path for structured documents;
  unstructured sources fall back to a single `block` locator. The absolute source
  path and the document-wide chunk index are gone from the hash. Inserting a
  markdown section re-embeds that section instead of everything after it,
  reordering sections that keep their own text costs zero provider calls (text
  that moves between sections — a preamble absorbed by whichever section now
  follows it — is new text and is embedded), and the same bytes at a different
  checkout path produce the same IDs.
- **CSV rows and JSONL lines are content-addressed too.** A record has no
  structure beyond itself, so it now contributes the constant `record` locator and
  is identified by its text plus the ordinal that separates byte-identical copies.
  Inserting a record above others no longer re-embeds the whole file; the row and
  line numbers stay in chunk metadata for display and `--show-chunks` only. A
  duplicate pair is inherently interchangeable — deleting one leaves the survivor
  wearing the removed record's ID — but the bytes and vectors are identical, so
  nothing is re-embedded.
- **Lockfiles are keyed by the cwd-relative source path** and persist that relative
  path, so a moved checkout keeps its idempotency state. A fresh clone keeps it only
  if the lockfiles travel with it — they are ignored by default, and a clone without
  them re-embeds. A lockfile written under the old absolute-path name is read on
  first access, its chunk IDs are retired after the replacements land, and the legacy
  file is removed. Sources outside the working directory still key on the absolute
  path.
- **Chunk diffing is set-based.** The pipeline chooses what to embed and takes the
  `up to date` shortcut by set membership rather than by position, so an unchanged
  chunk keeps its row regardless of where it moved in the document.
- **Retained rows get their shifted metadata refreshed in place.** The vector-DB
  interface gains an optional `updateMetadata`, implemented for pgvector, Chroma,
  Qdrant and Pinecone; a retained chunk whose position metadata moved is updated
  without paying for an embedding, and re-embedded on adapters that cannot. Chroma
  validates every write against the server's `max_batch_size`, so a refresh
  covering a whole document is sent in chunks.
- **A row that lost a metadata key is replaced, not merged over.** Several adapters
  merge payload keys instead of replacing the stored payload, so a key a new plan no
  longer emits would survive on the stored row and disagree with the lockfile. Which
  adapters merge, and on which call, is in each adapter's page under
  [`docs/vector-dbs/`](./docs/vector-dbs/). Such a row is now deleted and
  re-upserted, and the lockfile records a `pending` list of IDs whose payload is
  mid-replacement so a run that dies between the delete and the upsert re-embeds
  instead of reporting the chunk unchanged. The "up to date" fast path refuses while
  a replacement is outstanding.
- **`fastembed` moved from 2.1.x to `^3.0.0`.** fastembed 2.1.x downloaded model
  tarballs from `storage.googleapis.com/qdrant-fastembed`, which now returns 403
  AccessDenied; `--local` died with `TAR_BAD_ARCHIVE` on a fresh install. fastembed
  3.0.0 pulls the ONNX weights from the Hugging Face hub instead. A model-load
  failure is now an `AutoEmbedError` naming the model and pointing at the network,
  `HF_ENDPOINT` and the cache directory, instead of a raw archive error.
- **The `--local` model cache is user-level, not per working directory.** Weights
  now live in one directory shared by every project — `$XDG_CACHE_HOME/auto-embed`
  (or `~/.cache/auto-embed`), or `$HF_HOME/auto-embed` when you already manage
  Hugging Face models through `HF_HOME`, with `AUTO_EMBED_CACHE_DIR` overriding
  both. Previously each working directory downloaded its own copy, so a second cwd
  paid ~65 MB again. Two first-use runs on one machine that start at the same moment
  now serialise on a lock inside the cache — the loser of that race used to die on a
  bare `ENOENT` from fastembed's `.part` rename — and a cache that is already
  complete takes no lock and makes no network request. The lock does not coordinate
  two machines sharing one cache. Six local models are now registered rather than
  one: `BAAI/bge-small-en-v1.5`, `BAAI/bge-base-en-v1.5`, `BAAI/bge-small-en`,
  `BAAI/bge-base-en`, `sentence-transformers/all-MiniLM-L6-v2` and
  `intfloat/multilingual-e5-large`, with dimensions read from fastembed's own model
  metadata.
- **`--plan <file>` honours an explicit `--collection`.** A saved plan used to
  replace `--collection` silently; the CLI flag now wins, is validated like every
  other explicit name, and a value that only came from stored config defaults no
  longer overrides the loaded plan. The interactive flow follows the same rule.
- **CI runs on every push to `main` and every pull request.** The
  `endsWith(head_commit.message, '[trigger-cd]')` gate is gone, so the suite is no
  longer skipped on ordinary pushes. CI installs with `npm ci` from a committed
  `package-lock.json` and runs four legs (Ubuntu Node 22 and 24, macOS 22,
  Windows 22).
- **Documentation rewrite.** The README and `docs/` now describe what the tool
  actually does: per-DB collection-name rules, sync and prune semantics, the
  chunk-ID fields, the re-run and crash-recovery guarantees, exit codes, and the
  measured archive and cold-start figures with the commands that produced them. A
  new [`examples/sync-a-folder`](./examples/sync-a-folder/README.md) walkthrough
  reproduces the prune flow end to end.
- **`engines.node` is now `>=22`.** `unpdf` 1.8.1 declares `>=22`, so the old
  `>=20` floor advertised support the dependency graph never had. The build target
  moves to Node 22 to match.

### Fixed

- **PDF parsing on the CI matrix.** `unpdf` 1.9.x bundles a PDF.js build that uses
  ES Iterator helpers and throws `ReferenceError: Iterator is not defined` on
  Node 20; it is pinned to 1.8.1 with the reason recorded beside the import.
- **Windows path assertions.** Interactive tests normalise `path.relative` output
  to POSIX separators instead of assuming `/`, so the Windows leg tests behaviour
  rather than the host's separator.
- **Derived names legal on the target DB.** `deriveCollectionName` no longer emits names
  like `h.md` (too short for Chroma) or `my-doc` (illegal in pgvector); derived
  names are normalised per target before validation.
- **Embedding into a different collection or vector DB actually writes the rows.** A
  lockfile is keyed by source, not by target, so a run pointed at a new collection
  treated the old lock's chunks as already present: it refreshed metadata for rows
  that collection did not hold, wrote a lockfile claiming them, and a later run
  returned up-to-date with an empty collection. The no-work fast path compared the
  source hash and the plan, and the plan names the collection but not the vector DB,
  so pointing one source at another DB with the same collection name wrote nothing
  there either. Both now re-embed every chunk and replace the destination's rows: the
  fast path requires the lock's recorded DB to be the DB the run resolved.
  Retirement intent — the `pending` replacement list and the payload-key check —
  is derived only when the lock's target matches the run's, so a key that another
  collection's payload lost can no longer trigger a delete here. That is not a
  guarantee that a retarget deletes nothing: the stale-ID set (`diff.removed`)
  still comes from the previous target's lock and is deleted in the destination,
  because a chunk ID is scoped to its source, not to a collection. What a run
  touches in the destination is exactly what it can name: it deletes
  `diff.removed` plus `orphanedPending`, both derived from the source's own
  lockfile. On a retarget it replaces every row it writes, deleting it first, so a
  row that already held that chunk under another destination's lock or under
  another tool's write comes back with this plan's payload and nothing else. A row
  this run neither writes nor deletes is left as it was. So a retarget does re-embed
  and replace every chunk it writes, but the destination holds exactly this run's
  chunks only if nothing else had written to it.
- **A pruned source's lockfile is dropped with its vectors**, so re-adding the file
  re-embeds instead of trusting state whose rows were just deleted; and a
  checkpoint whose job has been deleted no longer lets a resumed run skip a row
  that no longer exists. The job checkpoint key includes `CHUNKER_VERSION`, so a
  run cannot adopt another chunker version's pending work.

### Breaking

- **`CHUNKER_VERSION` 5 → 7 invalidates every existing lockfile.** `1.2.x` keyed
  lockfiles at version `5`; this release keys them at `7` (6 with the
  content-addressed IDs, 7 with content-addressed CSV/JSONL records). The first run
  after upgrading re-embeds each file once and deletes the superseded rows after
  the replacements land; subsequent runs are incremental again. This is a one-time
  cost, not a permanent regression. The automatic cleanup of the old rows happens
  only when the upgrade runs from the checkout's original path and against the same
  database endpoint: the legacy lockfile name is derived from the **absolute**
  source path, so a checkout moved before upgrading does not find it and has no old
  chunk IDs to retire — and a changed URL or host selects a different server, where
  the deletes either find nothing or remove the wrong rows, leaving the original
  ones in place. Either way the `1.2.x` rows remain for you to delete by hand.
  `--prune-orphans` reaches them too, but only if the run is pointed at the
  endpoint and collection the old rows actually live in: it scans the database the
  run resolves, so a cleanup launched at the new endpoint sees none of them. It
  also deletes every row in that collection the resulting manifest does not claim —
  including rows written by another source or another application that shares the
  collection. Confirm the collection holds nothing else you need before using it.
  Two cases leave rows the upgrade cannot reach: a source you had already retargeted
  under `1.2.x` (embedded into A and then B) leaves rows in A, since the lockfile
  now names B; and if the upgrade run itself targets a collection other than the one
  the legacy lock names (a C chosen now), the cleanup runs against C and the rows in
  B remain. Clean up each previous target as well.
- **`--yes` / `-y` is removed** from `embed` and `sync`. It was parsed but never
  read — the CLI is already non-interactive in pipes and CI — so passing it is now
  an unknown-option error.
- **`engines.node` is `>=22`.** Node 20 is no longer supported in the engine field
  or in CI, because `unpdf` 1.8.1 requires it.
