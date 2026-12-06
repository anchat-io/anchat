/**
 * UUID Utility — UUID v4 from the platform's CSPRNG.
 *
 * CRYPTOGRAPHIC, NOT `Math.random`. These ids name rows
 * other people can see — message ids every member of a group reads, sender-key
 * distribution ids, archive-key share ids — and the server keys mailboxes on
 * some of them. From a stream of `Math.random` outputs a member could predict
 * the next id and squat a victim's row before it is written. A UUID v4 is 122
 * random bits; drawn from `crypto.getRandomValues`, none can be guessed.
 * Throws when the platform has no CSPRNG — an id that could be predicted is
 * not one to hand out.
 */
export function generateUUID(): string {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("generateUUID: crypto.getRandomValues is unavailable");
  }
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10
  const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Validate UUID format
export function isValidUUID(uuid: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(uuid);
}
