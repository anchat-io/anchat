/**
 * The words of a recovery phrase taken from pasted text.
 *
 * A phrase is often copied as a numbered list ("1. word 2. word" or one word
 * per line). Numbers, punctuation and line breaks are dropped and the words
 * are joined with single spaces, in lower case. Returns null when nothing
 * that looks like a word is left.
 */
export function pastedPhrase(text: string | null | undefined): string | null {
  if (!text) return null;
  const words = text
    .toLowerCase()
    .replace(/[^a-z\s]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words.length > 0 ? words.join(" ") : null;
}
