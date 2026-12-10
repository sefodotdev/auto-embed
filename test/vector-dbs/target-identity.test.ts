import { describe, expect, it } from "vitest";
import { createChromaAdapter } from "../../src/vector-dbs/chroma.js";
import { targetFingerprint } from "../../src/vector-dbs/identity.js";
import { createPgvectorAdapter } from "../../src/vector-dbs/pgvector.js";
import { createPineconeAdapter } from "../../src/vector-dbs/pinecone.js";
import { createQdrantAdapter } from "../../src/vector-dbs/qdrant.js";
import type { VectorDB } from "../../src/vector-dbs/types.js";

const chroma = (url: string) => createChromaAdapter({ url, autoSpawn: false });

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

  it("keeps pgvector's credentials out of the identity but keeps host and database", () => {
    const db = createPgvectorAdapter({ url: "postgres://ada:hunter2@db.internal:5432/vectors" });
    const identity = db.targetIdentity?.();
    expect(identity).toBe("postgres://db.internal:5432/vectors");
    expect(identity).not.toContain("hunter2");
    expect(identity).not.toContain("ada");
  });

  it("folds pgvector's query-based addressing into the identity", () => {
    // `pg` honours `?host=` over the authority, so these are different servers.
    expect(
      createPgvectorAdapter({ url: "postgres://db/vectors?host=other" }).targetIdentity?.(),
    ).not.toBe(createPgvectorAdapter({ url: "postgres://db/vectors" }).targetIdentity?.());
    // A query password is a credential and never appears.
    const withPassword = createPgvectorAdapter({
      url: "postgres://db/vectors?host=other&password=hunter2",
    }).targetIdentity?.();
    expect(withPassword).toContain("host=other");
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

  it("names the database a pgvector URL will really connect to", () => {
    // `pg` falls back to PGDATABASE and then the user name, so a URL without a
    // path sends two roles to two different databases under one fingerprint.
    expect(createPgvectorAdapter({ url: "postgres://alice@db" }).targetIdentity?.()).toBe(
      "postgres://db:5432/alice",
    );
    expect(createPgvectorAdapter({ url: "postgres://bob@db" }).targetIdentity?.()).not.toBe(
      createPgvectorAdapter({ url: "postgres://alice@db" }).targetIdentity?.(),
    );
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db", env: { PGDATABASE: "handbook" } })
        .targetIdentity?.(),
    ).toBe("postgres://db:5432/handbook");
    // An explicit path wins over the environment, as it does in `pg`.
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db/docs", env: { PGDATABASE: "handbook" } })
        .targetIdentity?.(),
    ).toBe("postgres://db:5432/docs");
    expect(
      createPgvectorAdapter({ url: "postgres://alice@db/docs" }).targetIdentity?.(),
    ).not.toBe(
      createPgvectorAdapter({ url: "postgres://alice@db/api" }).targetIdentity?.(),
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
