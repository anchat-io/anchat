/**
 * A gift code, as the person types it and as the server wants it.
 *
 * A code is 80 random bits as 16 characters of Crockford base32 (no I, L, O, U),
 * shown in groups of four. Entry ignores case, spaces and hyphens and reads the
 * look-alikes O, I and L as 0, 1 and 1 (Crockford's rule); the CANONICAL form is
 * the 16 characters in upper case, and it is the only spelling the server
 * accepts, so a code has one hash. This is the same function as the admin script's
 * (scripts/gift-code-lib.cjs); tests/vectors/gift-code.json holds both to it.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 16;

/** The canonical code a person's entry spells; null when it is not one. */
export function canonicalizeGiftCode(input: string): string | null {
  const c = input.replace(/[\s-]/g, "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  if (c.length !== CODE_LENGTH) return null;
  for (const ch of c) if (!ALPHABET.includes(ch)) return null;
  return c;
}

/**
 * What the entry field shows while a code is typed or pasted: the
 * characters in upper case, in groups of four, the hyphens put in by the field —
 * never typed. A hyphen appears as soon as a group of four is complete (the owner's
 * ask), except while the person is deleting: an entry shorter than the one before
 * gets no trailing hyphen, so a backspace after a group removes the hyphen and the
 * field does not put it straight back. Spaces and hyphens typed or pasted are
 * dropped; past 16 characters nothing more is taken. The look-alikes (O, I, L)
 * stay as typed: reading them is `canonicalizeGiftCode`'s, the one place that
 * decides what a code is.
 */
export function formatGiftCodeEntry(input: string, previous = ""): string {
  const raw = input.replace(/[\s-]/g, "").toUpperCase().slice(0, CODE_LENGTH);
  const grouped = raw.match(/.{1,4}/g)?.join("-") ?? "";
  const deleting = input.length < previous.length;
  const groupComplete = raw.length > 0 && raw.length % 4 === 0 && raw.length < CODE_LENGTH;
  return groupComplete && !deleting ? grouped + "-" : grouped;
}
