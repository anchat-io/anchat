/**
 * The one fold in-chat search applies, to the query and to every message text
 * alike.
 *
 * Search used to compare `text.toLowerCase().includes(query.toLowerCase())`, so
 * "ΓΙΑΝΝΗΣ", "γιάννης" and "Γιαννης" were three different words and "café"
 * never found "cafe". The fold makes them one: compatibility decomposition
 * (NFKD), lower case, the combining marks dropped, Greek final sigma read as
 * sigma, and every run of whitespace read as one space. Both sides go through
 * the SAME function — a fold applied to one side only is the bug again.
 *
 * Pure and synchronous: it runs once per message on a scan of the whole local
 * history, on the JS thread.
 */

/**
 * The combining-mark blocks a decomposed letter leaves behind (tonos and
 * dialytika are U+0301 / U+0308, the cedilla U+0327). Written as ranges rather
 * than `\p{M}`, which Hermes's regex engine is not relied on to support.
 */
// eslint-disable-next-line no-misleading-character-class -- ranges of marks, each matched alone: nothing here combines
const COMBINING_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;
/** ς and σ are one letter; `toLowerCase` writes ς at a word's end. */
const FINAL_SIGMA = /\u03c2/g;
const SIGMA = "\u03c3";
const WHITESPACE_RUN = /\s+/g;
const WHITESPACE = /\s/;
const SPACE = " ";

/**
 * `text` folded for comparison. `toLowerCase`, never `toLocaleLowerCase`: the
 * phone's language must not decide whether two words match (a Turkish locale
 * lower-cases "I" to a dotless ı).
 */
export function foldForSearch(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(COMBINING_MARKS, "")
    .replace(FINAL_SIGMA, SIGMA)
    .replace(WHITESPACE_RUN, SPACE);
}

/**
 * What a typed query searches for, or `null` when it searches nothing (empty,
 * or only whitespace). Spaces around it are not part of it.
 */
export function foldQuery(raw: string): string | null {
  const folded = foldForSearch(raw).trim();
  return folded.length > 0 ? folded : null;
}

/** Where a match sits in the ORIGINAL text, as UTF-16 indices `[start, end)`. */
export interface MatchSpan {
  start: number;
  end: number;
}

/**
 * The first place `foldedQuery` (from `foldQuery`) occurs in `text`, mapped back
 * onto the text as it was written, or `null`.
 *
 * Folding changes lengths ("é" is one unit, NFKD makes it two and the mark is
 * dropped; a run of spaces becomes one), so an index into the folded string is
 * not an index into the text. This folds one code point at a time and records
 * where each folded character came from, which is the same string
 * `foldForSearch` produces (decomposition is per character, the marks are
 * dropped, and final sigma — the one context-sensitive lower-casing — is read
 * as sigma either way). Slower than `foldForSearch`, so it is asked only of a
 * message already known to match.
 */
export function matchSpan(text: string, foldedQuery: string): MatchSpan | null {
  const folded: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const codePoint of text) {
    const piece = foldForSearch(codePoint);
    // A code point that folds to nothing is a mark written apart from its
    // letter ("e" + U+0301): it belongs to the character before it, so a match
    // ending on that letter ends after its mark.
    if (piece.length === 0 && to.length > 0) to[to.length - 1] = at + codePoint.length;
    for (const ch of piece) {
      const isSpace = WHITESPACE.test(ch);
      if (isSpace && folded[folded.length - 1] === SPACE) continue;
      folded.push(isSpace ? SPACE : ch);
      from.push(at);
      to.push(at + codePoint.length);
    }
    at += codePoint.length;
  }
  const joined = folded.join("");
  const unitIndex = joined.indexOf(foldedQuery);
  if (unitIndex < 0) return null;
  // `folded` holds whole code points (an emoji is one element, two UTF-16
  // units), so the match's position in it is counted in code points.
  const first = [...joined.slice(0, unitIndex)].length;
  const last = first + [...foldedQuery].length - 1;
  return { start: from[first], end: to[last] };
}
