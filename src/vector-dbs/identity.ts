import crypto from "node:crypto";
import type { VectorDB } from "./types.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * One spelling for a host, so an operator who writes `127.0.0.1` where the last
 * run wrote `localhost` is not treated as a different destination. Only the
 * spellings that are the same address by definition are folded; resolving a DNS
 * alias would need the network, which an identity must never use.
 */
export function canonicalHost(host: string): string {
  const bare = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK.has(bare) ? "localhost" : bare;
}

/**
 * A 16-hex fingerprint of the destination a run writes to: the adapter name plus
 * the identity the adapter reports for its server. Only the digest is stored, so
 * a connection string's credentials never reach a lockfile that may be
 * committed, while two servers of the same kind still fingerprint differently.
 *
 * An adapter that reports no identity (every third-party one, and any adapter
 * that cannot name its server without a network call) falls back to its name
 * alone: that is exactly what a version 1 lockfile recorded, so such adapters
 * keep working, they just cannot distinguish two same-named destinations.
 */
export function targetFingerprint(db: VectorDB): string {
  const identity = db.targetIdentity?.() ?? db.name;
  return crypto.createHash("sha256").update(`${db.name}\0${identity}`).digest("hex").slice(0, 16);
}
