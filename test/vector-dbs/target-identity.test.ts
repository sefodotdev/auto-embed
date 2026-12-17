import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChromaAdapter } from "../../src/vector-dbs/chroma.js";
import { targetFingerprint } from "../../src/vector-dbs/identity.js";
import { createPgvectorAdapter } from "../../src/vector-dbs/pgvector.js";
import { createPineconeAdapter } from "../../src/vector-dbs/pinecone.js";
import { createQdrantAdapter } from "../../src/vector-dbs/qdrant.js";
import type { VectorDB } from "../../src/vector-dbs/types.js";

const chroma = (url: string) => createChromaAdapter({ url, autoSpawn: false });

/**
 * The adapter layers an injected environment over the process's own, which is
 * what `pg` does — so a runner that exports `PGPORT` or `PGOPTIONS` would change
 * the exact identity strings these tests assert. Each test starts from none of
 * them and opts in to the ones it is about.
 */
const PG_VARS = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE", "PGOPTIONS"] as const;
let saved: Partial<Record<(typeof PG_VARS)[number], string>> = {};

beforeEach(() => {
  saved = {};
  for (const key of PG_VARS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of PG_VARS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("targetIdentity", () => {
  it("folds only the spellings that cannot change where a connection lands", () => {
    const local = chroma("http://localhost:8000").targetIdentity?.();
    expect(chroma("http://LocalHost:8000").targetIdentity?.()).toBe(local);
    expect(chroma("http://[::1]:8000").targetIdentity?.()).toBe(
      chroma("http://[0:0:0:0:0:0:0:1]:8000").targetIdentity?.(),
    );
    // A different host is a different destination.
    expect(chroma("http://chroma.internal:8000").targetIdentity?.()).not.toBe(local);
  });

  it("does not fold one host into another on the resolver's behalf", () => {
    // The adapters send the host as written, and only the resolver knows where
    // it lands: `localhost` may answer `::1`, where a second listener on the same
    // port serves another database. Folding them would let a run call that
    // destination up to date and write nothing.
    const local = chroma("http://localhost:8000").targetIdentity?.();
    expect(chroma("http://127.0.0.1:8000").targetIdentity?.()).not.toBe(local);
    expect(chroma("http://[::1]:8000").targetIdentity?.()).not.toBe(local);
    expect(chroma("http://127.0.0.1:8000").targetIdentity?.()).not.toBe(
      chroma("http://[::1]:8000").targetIdentity?.(),
    );
  });

  it("separates two remote servers of the same adapter", () => {
    expect(chroma("http://chroma-a:8000").targetIdentity?.()).not.toBe(
      chroma("http://chroma-b:8000").targetIdentity?.(),
    );
    expect(chroma("http://chroma-a:8000").targetIdentity?.()).toBe(
      chroma("http://chroma-a:8000").targetIdentity?.(),
    );
  });

  it("identifies a local Chroma by the endpoint that receives its writes", () => {
    // A persist path only decides what gets spawned; an already-running daemon
    // is reused for its endpoint, so two paths that resolve to one endpoint are
    // one destination — and a path change on a live daemon is not a move.
    expect(chroma("./chroma-a").targetIdentity?.()).toBe("http://localhost:8000");
    expect(chroma("./chroma-b").targetIdentity?.()).toBe("http://localhost:8000");
    expect(chroma("http://localhost:8001").targetIdentity?.()).toBe("http://localhost:8001");
  });

  it("treats a scheme-default qdrant port as the client's own default", () => {
    // The SDK falls back to 6333 for both schemes, so these reach one server.
    expect(createQdrantAdapter({ url: "https://q.example" }).targetIdentity?.()).toBe(
      createQdrantAdapter({ url: "https://q.example:6333" }).targetIdentity?.(),
    );
  });

  it("keeps qdrant's api key out of the identity", () => {
    const db = createQdrantAdapter({ url: "https://qdrant.example.com:6333", apiKey: "secret-key" });
    const identity = db.targetIdentity?.();
    expect(identity).toBe("https://qdrant.example.com:6333");
    expect(identity).not.toContain("secret-key");
  });

  it("keeps pgvector's credentials out of the identity but keeps the destination", () => {
    const db = createPgvectorAdapter({ url: "postgres://ada:hunter2@db.internal:5432/vectors" });
    const identity = db.targetIdentity?.();
    // The role is part of the destination — unqualified names resolve through
    // `search_path`, which starts at `"$user"` — but the password never is.
    expect(identity).toBe("postgres://ada@db.internal:5432/vectors");
    expect(identity).not.toContain("hunter2");
  });

  it("folds pgvector's query-based addressing into the identity", () => {
    // `pg` honours `?host=` over the authority, so these are different servers —
    // and the query host is what the identity addresses.
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?host=other" }).targetIdentity?.(),
    ).not.toBe(createPgvectorAdapter({ url: "postgres://db/vectors" }).targetIdentity?.());
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?host=other" }).targetIdentity?.(),
    ).toContain("@other:");
    // A query password is a credential and never appears.
    const withPassword = createPgvectorAdapter({
      url: "postgres://db/vectors?host=other&password=hunter2",
    }).targetIdentity?.();
    expect(withPassword).toContain("@other:");
    expect(withPassword).not.toContain("hunter2");
  });

  it("tells two pgvector databases apart", () => {
    expect(createPgvectorAdapter({ url: "postgres://db/a" }).targetIdentity?.()).not.toBe(
      createPgvectorAdapter({ url: "postgres://db/b" }).targetIdentity?.(),
    );
  });

  it("fingerprints a Pinecone project without exposing its key", () => {
    const a = createPineconeAdapter({ apiKey: "pcsk_one" });
    const b = createPineconeAdapter({ apiKey: "pcsk_two" });
    expect(a.targetIdentity?.()).not.toBe(b.targetIdentity?.());
    expect(a.targetIdentity?.()).not.toContain("pcsk_one");
  });
});

describe("targetFingerprint", () => {
  it("is stable, 16 hex, and folds in the adapter name", () => {
    const db = chroma("http://localhost:8000");
    expect(targetFingerprint(db)).toMatch(/^[0-9a-f]{16}$/);
    expect(targetFingerprint(db)).toBe(targetFingerprint(chroma("http://localhost:8000")));
    // Same identity string under another adapter name is another destination.
    const impostor: VectorDB = {
      ...db,
      name: "chroma-clone",
      targetIdentity: () => db.targetIdentity!(),
    };
    expect(targetFingerprint(impostor)).not.toBe(targetFingerprint(db));
  });

  it("resolves a pgvector destination the way pg resolves it", () => {
    // `pg` falls back to PGDATABASE and then the user name, so a URL without a
    // path sends two roles to two different databases under one fingerprint.
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db", env: { PGDATABASE: "" } })
        .targetIdentity?.(),
    ).toBe("postgres://alice@db:5432/alice");
    expect(
      createPgvectorAdapter({ url: "postgres://bob@db", env: {} }).targetIdentity?.(),
    ).not.toBe(createPgvectorAdapter({ url: "postgres://alice@db", env: {} }).targetIdentity?.());
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db", env: { PGDATABASE: "handbook" } })
        .targetIdentity?.(),
    ).toBe("postgres://alice@db:5432/handbook");
    // An explicit path wins over the environment, as it does in `pg`.
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db/docs", env: { PGDATABASE: "handbook" } })
        .targetIdentity?.(),
    ).toBe("postgres://alice@db:5432/docs");
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db/docs", env: {} }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://alice@db/api", env: {} }).targetIdentity?.(),
    );
  });

  it("keeps a role's own schema out of another role's identity", () => {
    // The table name is unqualified and `search_path` starts at `"$user"`, so two
    // roles can own a same-named table in different schemas on one database.
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db:5432/vectors", env: {} })
        .targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://bob@db:5432/vectors", env: {} })
        .targetIdentity?.(),
    );
  });

  it("takes the pgvector port and user from the environment pg reads", () => {
    const base = createPgvectorAdapter({ url: "postgres://db/vectors", env: {} });
    expect(base.targetIdentity?.()).toContain(":5432/");
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors", env: { PGPORT: "5433" } })
        .targetIdentity?.(),
    ).not.toBe(base.targetIdentity?.());
    // A URL port wins over PGPORT.
    expect(
      createPgvectorAdapter({
        url: "postgres://db:5999/vectors",
        env: { PGPORT: "5433" },
      }).targetIdentity?.(),
    ).toContain(":5999/");
    // With no user anywhere, `pg` connects as the platform user and the database
    // fallback is that same name — two different PGUSERs must not share it.
    expect(
      createPgvectorAdapter({ url: "postgres://db", env: { PGUSER: "alice" } }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://db", env: { PGUSER: "bob" } }).targetIdentity?.(),
    );
  });

  it("preserves a user selected by the query string", () => {
    // `pg-connection-string` gives `?user=` precedence over the authority, and
    // with no PGDATABASE the user *is* the database.
    expect(
      createPgvectorAdapter({ url: "postgres://db?user=alice", env: {} }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://db?user=bob", env: {} }).targetIdentity?.(),
    );
    expect(
      createPgvectorAdapter({ url: "postgres://db?user=alice", env: {} }).targetIdentity?.(),
    ).toBe(
      createPgvectorAdapter({ url: "postgres://alice@db", env: {} }).targetIdentity?.(),
    );
  });

  it("follows pg's environment defaults for the user", () => {
    // `pg` falls back to USER on POSIX (USERNAME on Windows), not to the account
    // record; two USERs can reach two databases through one URL.
    // `PGUSER` is cleared explicitly: the injected environment is layered over
    // the process's own, so a runner that sets PGUSER would otherwise win over
    // the `USER` this test is about.
    const alice = createPgvectorAdapter({
      url: "postgres://db",
      env: { PGUSER: "", PGDATABASE: "", USER: "alice", USERNAME: "alice" },
    }).targetIdentity?.();
    const bob = createPgvectorAdapter({
      url: "postgres://db",
      env: { PGUSER: "", PGDATABASE: "", USER: "bob", USERNAME: "bob" },
    }).targetIdentity?.();
    expect(alice).not.toBe(bob);
    expect(alice).toBe("postgres://alice@db:5432/alice");
  });

  it("includes the namespace PGOPTIONS selects", () => {
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors", env: { PGOPTIONS: "-c search_path=one" } })
        .targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://db/vectors", env: { PGOPTIONS: "-c search_path=two" } })
        .targetIdentity?.(),
    );
    // A URL `options` wins over the environment, as it does in `pg`.
    expect(
      createPgvectorAdapter({
        url: "postgres://db/vectors?options=-c%20search_path=one",
        env: { PGOPTIONS: "-c search_path=two" },
      }).targetIdentity?.(),
    ).toBe(
      createPgvectorAdapter({ url: "postgres://db/vectors?options=-c%20search_path=one", env: {} })
        .targetIdentity?.(),
    );
  });

  it("takes the socket form and the encoded database name from pg's parser", () => {
    // A `socket:` URL names its database with `db=`, and the parser keeps `%2F`
    // in a TCP path rather than decoding it: both are part of the destination.
    expect(
      createPgvectorAdapter({ url: "socket:/var/run/pgsql?db=one", env: {} }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "socket:/var/run/pgsql?db=two", env: {} }).targetIdentity?.(),
    );
    expect(
      createPgvectorAdapter({ url: "postgres://db/a%2Fb", env: {} }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://db/a/b", env: {} }).targetIdentity?.(),
    );
    // A path is the database; `?dbname=` does not override it.
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?dbname=other", env: {} }).targetIdentity?.(),
    ).toBe(
      createPgvectorAdapter({ url: "postgres://db/vectors", env: {} }).targetIdentity?.(),
    );
  });

  it("lets a query port and PGHOST pick the destination", () => {
    // The parser gives `?port=` precedence over the authority, and falls back to
    // PGHOST when the URL names no host.
    expect(
      createPgvectorAdapter({ url: "postgres://u@db:5432/vectors?port=5433", env: {} })
        .targetIdentity?.(),
    ).toContain(":5433/");
    expect(
      createPgvectorAdapter({ url: "postgres:///vectors", env: { PGHOST: "one" } }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres:///vectors", env: { PGHOST: "two" } }).targetIdentity?.(),
    );
  });

  it("ignores pgvector session parameters that are not addressing", () => {
    // A changed `application_name` is the same server and the same table: making
    // it a destination move would skip deleting rows the new plan dropped.
    expect(
      createPgvectorAdapter({
        url: "postgres://db/vectors?application_name=ingest-a",
        env: {},
      }).targetIdentity?.(),
    ).toBe(
      createPgvectorAdapter({
        url: "postgres://db/vectors?application_name=ingest-b",
        env: {},
      }).targetIdentity?.(),
    );
    // A parameter that can redirect the connection is part of it.
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?host=/var/run/postgresql", env: {} })
        .targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://db/vectors", env: {} }).targetIdentity?.(),
    );
    // Nor does a password ever reach the identity.
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?password=hunter2", env: {} })
        .targetIdentity?.(),
    ).not.toContain("hunter2");
  });

  it("fingerprints the destination it resolved once, not a later read of the environment", () => {
    // `pg` fills a hostless URL's host from the environment. An embedding
    // application that sets `PGHOST` after this adapter exists must not move the
    // identity: the fingerprint the lockfile records has to be the server the
    // client will connect to, and both come from this one snapshot.
    process.env.PGHOST = "one";
    const adapter = createPgvectorAdapter({ url: "postgres:///vectors" });
    const before = adapter.targetIdentity?.();
    expect(before).toContain("one");
    process.env.PGHOST = "two";
    expect(adapter.targetIdentity?.()).toBe(before);
    // A second adapter built after the change does see the new host, so the
    // assertion above is the snapshot and not a frozen module-level cache.
    expect(createPgvectorAdapter({ url: "postgres:///vectors" }).targetIdentity?.()).toContain(
      "two",
    );
  });

  it("falls back to the adapter name for an adapter that reports no identity", () => {
    const plain: VectorDB = {
      name: "third-party",
      ensureCollection: async () => {},
      describeCollection: async () => null,
      upsert: async () => {},
      deleteByIds: async () => {},
    };
    expect(targetFingerprint(plain)).toMatch(/^[0-9a-f]{16}$/);
    expect(targetFingerprint(plain)).toBe(targetFingerprint({ ...plain }));
  });
});
