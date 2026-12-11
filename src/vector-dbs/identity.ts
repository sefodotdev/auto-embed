import crypto from "node:crypto";
import type { VectorDB } from "./types.js";

/**
 * The host as written, with only the spelling differences that cannot change
 * where a connection lands folded away: case, and the brackets around an IPv6
 * literal.
 *
 * Nothing else is folded. `localhost` and `127.0.0.1` are *usually* one server,
 * but only the resolver knows: `localhost` may answer `::1`, where a second
 * listener on the same port can serve a different database, and the adapters
 * send the host as written. Treating them as one destination would let a run
 * report the other up to date without writing a row. Respelling a host instead
 * re-embeds once — idempotent, and never a skip.
 */
export function canonicalHost(host: string): string {
  const trimmed = host.trim();
  // A Unix socket directory is a filesystem path, not a hostname: it is
  // case-sensitive, may contain characters no DNS name can, and trailing
  // whitespace is part of the name. It is passed through untouched.
  if (trimmed.startsWith("/")) return host;
  return trimmed.toLowerCase().replace(/^\[(.*)\]$/, "$1");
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
