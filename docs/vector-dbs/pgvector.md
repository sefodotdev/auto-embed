# pgvector

## Quick start

```bash
export DATABASE_URL=postgres://user:pass@localhost:5432/mydb
npx @seifkhaled/auto-embed embed ./docs/handbook.md --db pgvector --collection handbook
```

## Config keys

| Path | Env var | Notes |
|---|---|---|
| `dbs.pgvector.url` | `DATABASE_URL` | standard libpq URL |

## Collection names

The table name must match `[a-z_][a-z0-9_]*` and fit in 63 bytes, the PostgreSQL
identifier limit. A name derived from a filename is normalised into that shape
(`my-doc.md` becomes `my_doc`); an explicit `--collection` that breaks the rule
exits `1` with the normalised form in the hint.

## Schema

The first run creates the table:

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS "<collection>" (
  id        TEXT PRIMARY KEY,
  embedding vector(<dim>) NOT NULL,
  content   TEXT NOT NULL,
  metadata  JSONB NOT NULL DEFAULT '{}'::jsonb
);
```

Re-runs use `INSERT … ON CONFLICT (id) DO UPDATE` so the upsert is idempotent.

## Gotchas

- The Postgres server must have the `pgvector` extension installed (`CREATE EXTENSION IF NOT EXISTS vector` runs on every connection). Hosted Postgres providers expose this as a checkbox; for self-hosted, follow the [pgvector installation guide](https://github.com/pgvector/pgvector#installation).
- pgvector **replaces** `metadata` on both paths: `INSERT … ON CONFLICT (id) DO UPDATE SET metadata = EXCLUDED.metadata` for an upsert, and `UPDATE … SET metadata` for a metadata refresh. A key another tool added to a row auto-embed writes is gone afterwards.
- The integrity guard reads the column's `vector(N)` dimension via `pg_attribute.atttypmod`. If a non-superuser can't read `pg_attribute`, the guard falls back to "unknown" rather than crashing — so the lockfile-side check remains the canonical safety net.
- Index recommendations (HNSW or IVFFlat) are not added automatically; create the index that fits your query workload separately:
  ```sql
  CREATE INDEX ON "handbook" USING hnsw (embedding vector_cosine_ops);
  ```
