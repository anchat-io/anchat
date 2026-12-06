/**
 * Mnemonic Manager
 * BIP-39 mnemonic generation, validation, and seed derivation
 *
 * A static helper over the BIP-39 maths, NOT a store: it holds and persists
 * nothing. The only copy of the seed the app keeps is `SeedStorage`'s (and the
 * phrase lives in the Root Wallet SDK, never in an app-written item).
 *
 * Uses @scure/bip39 — same library as Root Wallet SDK core.
 * This ensures identical seed derivation from identical mnemonics.
 */

import { generateMnemonic, validateMnemonic } from "@scure/bip39";
// The .js extension is required by the package's own exports map. The
// `@ts-ignore` that used to sit here was dead: TypeScript reports no error on
// this line, so the suppression had been hiding nothing.
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { runRngHealthCheck } from "../rng/healthCheck";
import { pbkdf2HmacSha512 } from "../core";

// BIP-39 §"From mnemonic to seed": PBKDF2-HMAC-SHA512, 2048 rounds, 64 bytes.
const SEED_ITERATIONS = 2048;
const SEED_BYTES = 64;

export class MnemonicManager {
  /**
   * Generate a BIP-39 mnemonic phrase
   * @param wordCount - Number of words (12 or 24)
   * @returns Mnemonic phrase string
   */
  static generateMnemonic(wordCount: 12 | 24 = 12): string {
    // The recovery phrase is the master secret every other key is derived from,
    // so it passes the same fail-closed entropy gate as the keys do.
    // It was the one secret generated outside it.
    runRngHealthCheck();
    const strength = wordCount === 12 ? 128 : 256;
    return generateMnemonic(wordlist, strength);
  }

  /**
   * Validate a mnemonic phrase
   * @param mnemonic - Mnemonic phrase to validate
   * @returns true if valid, false otherwise
   */
  static validateMnemonic(mnemonic: string): boolean {
    return validateMnemonic(mnemonic, wordlist);
  }

  /**
   * The BIP-39 seed of a phrase: PBKDF2-HMAC-SHA512(NFKD(phrase), "mnemonic" ‖
   * NFKD(passphrase), 2048, 64), as `@scure/bip39` computes it.
   *
   * In the native core, on its worker thread: it was
   * `@scure/bip39`'s synchronous seed on the JS thread, two to three times per signup or
   * import, each one holding every frame and every reply behind 2048 rounds of
   * HMAC-SHA512 in JavaScript. A flow computes it ONCE and hands the bytes on.
   * @returns 64-byte seed; the caller zeroes it when done.
   */
  static async mnemonicToSeed(mnemonic: string, passphrase: string = ""): Promise<Uint8Array> {
    if (!this.validateMnemonic(mnemonic)) {
      throw new Error("Invalid mnemonic phrase");
    }
    const encode = (s: string) => new TextEncoder().encode(s.normalize("NFKD"));
    return pbkdf2HmacSha512(
      encode(mnemonic),
      encode(`mnemonic${passphrase}`),
      SEED_ITERATIONS,
      SEED_BYTES,
    );
  }

  /**
   * Normalize mnemonic phrase (lowercase, trim whitespace)
   * @param mnemonic - Raw mnemonic input
   * @returns Normalized mnemonic
   */
  static normalizeMnemonic(mnemonic: string): string {
    return mnemonic.toLowerCase().trim().split(/\s+/).join(" ");
  }

  /**
   * Get word list for autocomplete/validation UI
   * @returns Array of all BIP-39 words
   */
  static getWordList(): string[] {
    return wordlist as unknown as string[];
  }

  /**
   * Validate word is in BIP-39 word list
   * @param word - Word to check
   * @returns true if word is valid
   */
  static isValidWord(word: string): boolean {
    const normalized = word.toLowerCase().trim();
    return (wordlist as unknown as string[]).includes(normalized);
  }
}
