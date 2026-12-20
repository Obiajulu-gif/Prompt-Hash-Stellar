/**
 * Key rotation with overlapping validity (#1396).
 * A key ring holds several keys, each valid in [notBefore, notAfter). During a
 * rotation the old and new keys overlap, so tokens signed with either verify
 * until the old key expires. New signatures always use the newest active key.
 */
export interface RingKey {
  id: string;
  secret: string;
  notBefore: number;
  notAfter: number;
}

export function activeKeys(ring: RingKey[], at: number): RingKey[] {
  return ring.filter((k) => k.notBefore <= at && at < k.notAfter).sort((a, b) => b.notBefore - a.notBefore);
}

/** The key new signatures must use: newest key valid now. */
export function signingKey(ring: RingKey[], at: number): RingKey | null {
  return activeKeys(ring, at)[0] ?? null;
}

/** Keys that may verify at `at`; the caller tries the one named by `kid` first. */
export function verificationKeys(ring: RingKey[], at: number, kid?: string): RingKey[] {
  const active = activeKeys(ring, at);
  return kid ? active.filter((k) => k.id === kid) : active;
}

/** Add a new key whose validity starts now and ends the previous newest key after `overlapMs`. */
export function rotateRing(ring: RingKey[], next: { id: string; secret: string }, at: number, overlapMs: number): RingKey[] {
  if (ring.some((k) => k.id === next.id)) throw new Error(`key id already exists: ${next.id}`);
  if (overlapMs < 0) throw new Error("overlap must not be negative");
  const current = signingKey(ring, at);
  const updated = ring.map((k) => (current && k.id === current.id ? { ...k, notAfter: Math.min(k.notAfter, at + overlapMs) } : k));
  return [...updated, { ...next, notBefore: at, notAfter: Number.POSITIVE_INFINITY }];
}
