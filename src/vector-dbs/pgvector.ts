import os from "node:os";
import { AutoEmbedError, ExitCode } from "../errors.js";
import { Embedded } from "../embed/engine.js";
import { canonicalHost } from "./identity.js";
import { CollectionInfo, StoredRow, VectorDB } from "./types.js";

interface PgArgs {
  url: string;
  /** The environment `pg` itself reads its defaults from. */
  env?: NodeJS.ProcessEnv;
}

interface PgClientLike {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

interface PgClientCtor {
  new (config: {
    connectionString: string;
    user?: string;
    port?: number;
    database?: string;
    options?: string;
  }): PgClientLike;
}

const VALID_TABLE = /^[a-z_][a-z0-9_]*$/;

/**
 * Query parameters that can still change which server a connection reaches once
 * the user, port and database are resolved. Anything else
 * (`application_name`, `statement_timeout`, …) is session decoration and stays
 * out of the identity.
 */
const ADDRESSING_PARAMS = new Set(["host", "hostaddr", "options", "search_path"]);

/**
 * Everything `pg` fills in around the connection string, resolved exactly as
 * `pg-connection-string` and `pg` resolve it: a query parameter first, then the
 * documenting environment variable, then the platform default.
 */
interface PgDestination {
  user: string;
  host: string;
  port: string;
  database: string;
  /** Startup `options`, which is how `PGOPTIONS` selects a namespace. */
  options: string;
  /** Query parameters that are still addressing once the rest is resolved. */
  params: string;
}

function resolveDestination(url: string, env: NodeJS.ProcessEnv): PgDestination | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const query = new URLSearchParams(u.search);
  const first = (...values: Array<string | undefined>): string =>
    values.find((value) => value !== undefined && value !== "") ?? "";
  const user = first(
    query.get("user") ?? undefined,
    decodeURIComponent(u.username),
    env.PGUSER,
    // `pg`'s own default: `USER` on POSIX, `USERNAME` on Windows.
    process.platform === "win32" ? env.USERNAME : env.USER,
    platformUser(),
  );
  const options = first(query.get("options") ?? undefined, env.PGOPTIONS);
  const params = new URLSearchParams();
  for (const [key, value] of query) {
    if (ADDRESSING_PARAMS.has(key) && key !== "options") params.set(key, value);
  }
  return {
    user,
    host: u.hostname,
    port: first(u.port, query.get("port") ?? undefined, env.PGPORT, "5432"),
    database: first(
      decodeURIComponent(u.pathname).replace(/^\/+/, ""),
      query.get("dbname") ?? undefined,
      env.PGDATABASE,
      user,
    ),
    options,
    params: params.toString(),
  };
}

/** The account `pg` names last: the platform user, when no variable does. */
function platformUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function quoteIdent(name: string): string {
  if (!VALID_TABLE.test(name)) {
    throw new AutoEmbedError(
      `pgvector: invalid collection name "${name}" — must match [a-z_][a-z0-9_]*`,
      ExitCode.UserConfig,
    );
  }
  return `"${name}"`;
}

/**
 * Format a JS number[] as pgvector's text literal: '[1,2,3]'.
 * Avoiding NaN / Infinity preserves the column's NOT NULL semantics.
 */
function formatVector(vec: number[]): string {
  let out = "[";
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    if (!Number.isFinite(v)) {
      throw new AutoEmbedError(
        "pgvector: vector contains non-finite values",
        ExitCode.Integrity,
      );
    }
    out += i === 0 ? String(v) : "," + String(v);
  }
  out += "]";
  return out;
}

class PgvectorAdapter implements VectorDB {
  readonly name = "pgvector";
  private clientPromise: Promise<PgClientLike> | null = null;

  constructor(private readonly args: PgArgs) {}

  /**
   * Who and where `pg` will actually connect to: the resolved user, host, port
   * and database, plus the parameters that can redirect the connection or change
   * which table an unqualified name reaches.
   *
   * Every part is a default `pg` fills in, so it has to be resolved the way `pg`
   * resolves it, or two different destinations share one fingerprint and the
   * second is reported up to date without a write: the port falls back to
   * `PGPORT`, the user to `PGUSER` and then the platform user, and the database
   * to `PGDATABASE` and then the user name.
   *
   * The user is part of the destination because the table is unqualified and
   * `search_path` starts at `"$user"`: two roles can own a same-named table in
   * their own schema. The password never is.
   */
  targetIdentity(): string {
    const destination = resolveDestination(this.args.url, this.args.env ?? process.env);
    if (!destination) {
      // A `host=… dbname=…` DSN has no URL form: keep the addressing half and
      // drop anything that looks like a password.
      return this.args.url.replace(/\bpassword\s*=\s*\S+/gi, "password=***");
    }
    const parts: string[] = [];
    if (destination.params) parts.push(destination.params);
    if (destination.options) {
      parts.push(new URLSearchParams({ options: destination.options }).toString());
    }
    const at = destination.user ? `${encodeURIComponent(destination.user)}@` : "";
    const query = parts.join("&");
    return `postgres://${at}${canonicalHost(destination.host)}:${destination.port}/${destination.database}${query ? `?${query}` : ""}`;
  }

  private async client(): Promise<PgClientLike> {
    if (this.clientPromise) return this.clientPromise;
    this.clientPromise = (async () => {
      let pg: { Client: PgClientCtor };
      try {
        pg = (await import("pg")) as unknown as { Client: PgClientCtor };
      } catch (err) {
        throw new AutoEmbedError(
          `pgvector: failed to load pg: ${(err as Error).message}`,
          ExitCode.VectorDb,
        );
      }
      // The destination resolved for the fingerprint is the one to connect to:
      // `pg` would otherwise fill omitted fields from `process.env`, which is not
      // the environment this adapter was given, and the run would write to one
      // table while its lockfile names another.
      const destination = resolveDestination(this.args.url, this.args.env ?? process.env);
      const client = new pg.Client({
        connectionString: this.args.url,
        ...(destination
          ? {
              user: destination.user || undefined,
              port: Number(destination.port) || undefined,
              database: destination.database || undefined,
              options: destination.options || undefined,
            }
          : {}),
      });
      try {
        await (client as unknown as { connect(): Promise<void> }).connect();
      } catch (err) {
        throw new AutoEmbedError(
          `pgvector: connect failed: ${(err as Error).message}`,
          ExitCode.VectorDb,
          "Verify DATABASE_URL and that the Postgres server is reachable.",
        );
      }
      try {
        await client.query("CREATE EXTENSION IF NOT EXISTS vector");
      } catch (err) {
        throw new AutoEmbedError(
          `pgvector: failed to ensure the "vector" extension: ${(err as Error).message}`,
          ExitCode.VectorDb,
          "Install pgvector on the server (https://github.com/pgvector/pgvector).",
        );
      }
      return client;
    })();
    return this.clientPromise;
  }

  async ensureCollection(name: string, dim: number): Promise<void> {
    const table = quoteIdent(name);
    const c = await this.client();
    try {
      await c.query(
        `CREATE TABLE IF NOT EXISTS ${table} (
           id TEXT PRIMARY KEY,
           embedding vector(${dim}) NOT NULL,
           content TEXT NOT NULL,
           metadata JSONB NOT NULL DEFAULT '{}'::jsonb
         )`,
      );
    } catch (err) {
      throw new AutoEmbedError(
        `pgvector: failed to create table "${name}": ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
  }

  async describeCollection(name: string): Promise<CollectionInfo | null> {
    const c = await this.client();
    let rows: Array<Record<string, unknown>>;
    try {
      const result = await c.query(
        `SELECT udt_name, character_maximum_length
           FROM information_schema.columns
          WHERE table_name = $1 AND column_name = 'embedding'`,
        [name],
      );
      rows = result.rows;
    } catch (err) {
      throw new AutoEmbedError(
        `pgvector: failed to describe collection "${name}": ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
    if (rows.length === 0) return null;
    // Postgres exposes vector(N) via atttypmod; information_schema doesn't.
    // Re-query pg_attribute to get the dim.
    let dimRows: Array<Record<string, unknown>>;
    try {
      const r = await c.query(
        `SELECT atttypmod
           FROM pg_attribute a
           JOIN pg_class t ON t.oid = a.attrelid
          WHERE t.relname = $1 AND a.attname = 'embedding'`,
        [name],
      );
      dimRows = r.rows;
    } catch {
      // If pg_attribute is inaccessible we'd rather skip the guard than crash.
      return { dim: 0 };
    }
    const typmod = Number(dimRows[0]?.atttypmod ?? -1);
    return { dim: typmod > 0 ? typmod : 0 };
  }

  async upsert(collection: string, rows: Embedded[]): Promise<void> {
    if (rows.length === 0) return;
    const table = quoteIdent(collection);
    const c = await this.client();
    // pg's parameterised placeholders ($1, $2, ...) keep this safe.
    const valuesSql: string[] = [];
    const params: unknown[] = [];
    let p = 1;
    for (const row of rows) {
      valuesSql.push(`($${p++}, $${p++}::vector, $${p++}, $${p++}::jsonb)`);
      params.push(row.id, formatVector(row.vector), row.text, JSON.stringify(row.meta));
    }
    const sql = `INSERT INTO ${table} (id, embedding, content, metadata)
                 VALUES ${valuesSql.join(", ")}
                 ON CONFLICT (id) DO UPDATE SET
                   embedding = EXCLUDED.embedding,
                   content   = EXCLUDED.content,
                   metadata  = EXCLUDED.metadata`;
    try {
      await c.query(sql, params);
    } catch (err) {
      throw new AutoEmbedError(
        `pgvector: upsert failed: ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
  }

  async updateMetadata(
    collection: string,
    rows: ReadonlyArray<{ id: string; meta: Record<string, unknown> }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    const table = quoteIdent(collection);
    const c = await this.client();
    // One statement per row keeps the metadata jsonb cast unambiguous; these are
    // only the chunks whose payload actually changed.
    try {
      for (const row of rows) {
        await c.query(`UPDATE ${table} SET metadata = $2::jsonb WHERE id = $1`, [
          row.id,
          JSON.stringify(row.meta),
        ]);
      }
    } catch (err) {
      throw new AutoEmbedError(
        `pgvector: metadata update failed: ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
  }

  async scan(collection: string): Promise<readonly StoredRow[]> {
    const table = quoteIdent(collection);
    const c = await this.client();
    try {
      const result = await c.query(
        `SELECT id, metadata->>'sourcePath' AS source_path FROM ${table}`,
      );
      return result.rows.map((row) => ({
        id: String(row.id),
        sourcePath: typeof row.source_path === "string" ? row.source_path : undefined,
      }));
    } catch (err) {
      // A table that was never created holds no rows; anything else is real.
      if (/does not exist/i.test((err as Error).message ?? "")) return [];
      throw new AutoEmbedError(
        `pgvector: failed to scan "${collection}": ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
  }

  async deleteByIds(collection: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const table = quoteIdent(collection);
    const c = await this.client();
    try {
      await c.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [ids]);
    } catch (err) {
      throw new AutoEmbedError(
        `pgvector: delete failed: ${(err as Error).message}`,
        ExitCode.VectorDb,
      );
    }
  }

  async close(): Promise<void> {
    if (!this.clientPromise) return;
    const c = await this.clientPromise;
    this.clientPromise = null;
    try {
      await c.end();
    } catch {
      // ignore — close errors are not user-actionable
    }
  }
}

export function createPgvectorAdapter(args: PgArgs): VectorDB {
  if (!args.url) {
    throw new AutoEmbedError(
      "pgvector: connection URL is required.",
      ExitCode.UserConfig,
      "Set DATABASE_URL or run `auto-embed init` to save one.",
    );
  }
  return new PgvectorAdapter(args);
}
