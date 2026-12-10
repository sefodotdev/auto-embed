import crypto from "node:crypto";
import type { VectorDB } from "./types.js";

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
