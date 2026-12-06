/**
 * The 6 recovery words.
 *
 * Six words drawn UNIFORMLY from the BIP-39 English list, through the same
 * gated CSPRNG the seed and the device keys come from — 6 × 11 = 66 bits.
 *
 * NOT A MNEMONIC. No checksum, no seed derivation: the list is only an
 * alphabet, chosen because every word on it is distinct in its first four
 * letters, so entry can autocomplete and a typo is caught the moment it is
 * typed.
 *
 * KEPT APART FROM THE SEED. The seed is 12 (or 24) words from the same list,
 * so the two must never be confused: the seed field refuses a 6-word input
 * when Restore is pressed (`judgeRestoreEntry`), and the words are shown titled, numbered 1–6,
 * in another colour.
 */

import { wordlist } from "@scure/bip39/wordlists/english.js";

import { randomBytes } from "./deviceIdentity";
import { requireHealthyRng } from "../rng/healthCheck";

export const RECOVERY_WORD_COUNT = 6;

/** 2048 = 2^11, so the low 11 bits of a uniform 16-bit draw are a uniform index. */
const INDEX_MASK = 0x7ff;

const WORDS = new Set<string>(wordlist);

export function generateRecoveryWords(): string[] {
  requireHealthyRng();
  const bytes = randomBytes(RECOVERY_WORD_COUNT * 2);
  const out: string[] = [];
  for (let i = 0; i < RECOVERY_WORD_COUNT; i++) {
    const index = ((bytes[2 * i] << 8) | bytes[2 * i + 1]) & INDEX_MASK;
    out.push(wordlist[index]);
  }
  return out;
}

/** One entered word as the list spells it, or null if it is not on the list. */
export function normalizeRecoveryWord(word: string): string | null {
  const w = word.normalize("NFKD").trim().toLowerCase();
  return WORDS.has(w) ? w : null;
}

/**
 * The words as the KDF reads them: NFKD, lower case, single-space joined.
 * Refuses anything that is not exactly six list words — a vault opened with a
 * seventh word, or with a word the list does not have, is a different key.
 */
export function normalizeRecoveryWords(words: ReadonlyArray<string>): string {
  if (words.length !== RECOVERY_WORD_COUNT) {
    throw new Error(`recovery words: expected ${RECOVERY_WORD_COUNT}, got ${words.length}`);
  }
  const normalized = words.map(w => {
    const n = normalizeRecoveryWord(w);
    if (!n) throw new Error("recovery words: a word is not on the list");
    return n;
  });
  return normalized.join(" ");
}

/** Words the user might suggest from a prefix, for entry autocomplete. */
export function recoveryWordSuggestions(prefix: string, limit = 4): string[] {
  const p = prefix.normalize("NFKD").trim().toLowerCase();
  if (p.length === 0) return [];
  const out: string[] = [];
  for (const w of wordlist) {
    if (w.startsWith(p)) {
      out.push(w);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function wordCountOf(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Does a phrase typed into the SEED field look like the recovery words (or
 * seed + words run together) instead of a seed? Word counts only — the seed
 * field names the recovery words in its refusal, so the two are not confused.
 *
 * Only a FINISHED entry can be judged: a 12-word phrase passes 6 words on its
 * way (and a 24-word one 18), so this is asked when the person presses
 * Restore (`judgeRestoreEntry`), never while they type.
 */
export function looksLikeRecoveryWords(text: string): boolean {
  const n = wordCountOf(text);
  return n === RECOVERY_WORD_COUNT || n === 12 + RECOVERY_WORD_COUNT;
}

/**
 * What a finished entry in the seed field is, by its word count — three facts,
 * each with its own answer (AUTH-018 / AUTH-019):
 *  - `phrase`: 12 or 24 words, restore it;
 *  - `recovery-words`: 6 (or 6 after a 12-word phrase), the recovery words;
 *  - `wrong-count`: anything else, which no recovery phrase is.
 */
export type RestoreEntryJudgement =
  | { kind: "phrase"; words: number }
  | { kind: "recovery-words"; words: number }
  | { kind: "wrong-count"; words: number };

export function judgeRestoreEntry(text: string): RestoreEntryJudgement {
  const words = wordCountOf(text);
  if (words === 12 || words === 24) return { kind: "phrase", words };
  if (looksLikeRecoveryWords(text)) return { kind: "recovery-words", words };
  return { kind: "wrong-count", words };
}
