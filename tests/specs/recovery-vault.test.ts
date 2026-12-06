/**
 * The recovery words and the vault they open.
 *
 * The vault holds R, the one key besides a device that can change the roster.
 * It must open with the seed AND the words and with nothing less: the salt
 * comes from the seed, the KDF input from the words. And the words must never
 * be confused with the seed — they are drawn from the same list.
 *
 * The KDF is injected (native on a phone, no JS fallback there). The params
 * passed are the REAL floor (`RECOVERY_KDF_PARAMS`) — `deriveRecoveryKeys`
 * refuses anything cheaper — and the injected function is the seam: it is the
 * reference JS Argon2id with deliberately tiny INTERNAL parameters, ignoring
 * the cost it is handed. These tests are about what goes INTO the KDF and what
 * is done with its output, and about which params are refused before it runs —
 * not about the cost of the KDF itself.
 */
import { argon2id } from "@noble/hashes/argon2";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import {
  deriveRecoveryKeys,
  generateRecoveryKey,
  RECOVERY_KDF_CEILING,
  RECOVERY_KDF_PARAMS,
  openRecoveryVault,
  recoveryKeyFromSeed,
  recoverySalt,
  sealRecoveryVault,
  verifierHash,
  type Argon2idFn,
  type RecoveryKdfParams,
} from "@/data/crypto/v2/recoveryVault";
import {
  generateRecoveryWords,
  judgeRestoreEntry,
  looksLikeRecoveryWords,
  normalizeRecoveryWords,
  RECOVERY_WORD_COUNT,
} from "@/data/crypto/v2/recoveryWords";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

beforeAll(() => runRngHealthCheck());

const PARAMS: RecoveryKdfParams = RECOVERY_KDF_PARAMS;
/** Argon2id at tiny cost, whatever cost it is asked for: the seam, not the KDF under test. */
const kdf = jest.fn<ReturnType<Argon2idFn>, Parameters<Argon2idFn>>(async (password, salt) =>
  argon2id(password, salt, { m: 64, t: 1, p: 1, version: 0x13, dkLen: 32 }),
);

const SEED = new Uint8Array(64).fill(0x5e);
const OTHER_SEED = new Uint8Array(64).fill(0x5f);
const WORDS = ["abandon", "ability", "able", "about", "above", "absent"];
const OTHER_WORDS = ["abandon", "ability", "able", "about", "above", "absorb"];

const keysFor = (seed: Uint8Array, words: string[]) =>
  deriveRecoveryKeys(seed, normalizeRecoveryWords(words), PARAMS, kdf);

describe("the vault", () => {
  it("opens with the seed and the words it was sealed under", async () => {
    const r = generateRecoveryKey();
    const { vaultKey } = await keysFor(SEED, WORDS);
    const sealed = sealRecoveryVault(r.seed, vaultKey);

    const opened = openRecoveryVault(sealed, (await keysFor(SEED, WORDS)).vaultKey);
    expect(opened).toEqual(r.seed);
    // And the opened seed IS the recovery key the roster names.
    expect(recoveryKeyFromSeed(opened).publicKey).toEqual(r.publicKey);
  });

  it("does not open with other words, and their verifier is not the server's", async () => {
    // One word different. The verifier is what the server compares, so it
    // must differ; and the vault must refuse loudly, never return garbage.
    const right = await keysFor(SEED, WORDS);
    const wrong = await keysFor(SEED, OTHER_WORDS);
    expect(verifierHash(wrong.verifier)).not.toEqual(verifierHash(right.verifier));

    const sealed = sealRecoveryVault(generateRecoveryKey().seed, right.vaultKey);
    expect(() => openRecoveryVault(sealed, wrong.vaultKey)).toThrow(/does not open/);
  });

  it("does not open with the right words and another seed", async () => {
    // The words alone are not enough: the salt comes from the seed.
    // MUTATION: a salt that ignored the seed would make these keys equal.
    const right = await keysFor(SEED, WORDS);
    const otherSeed = await keysFor(OTHER_SEED, WORDS);
    expect(otherSeed.verifier).not.toEqual(right.verifier);
    const sealed = sealRecoveryVault(generateRecoveryKey().seed, right.vaultKey);
    expect(() => openRecoveryVault(sealed, otherSeed.vaultKey)).toThrow(/does not open/);
  });

  it("derives two different keys from K — the server's verifier never opens the vault", async () => {
    // The server holds SHA-256(verifier) and sees the verifier at unlock. If
    // the verifier were the vault key, the server could open every vault.
    const { vaultKey, verifier } = await keysFor(SEED, WORDS);
    expect(verifier).not.toEqual(vaultKey);
  });

  it("salts by the seed, 16 bytes, deterministically", () => {
    expect(recoverySalt(SEED)).toHaveLength(16);
    expect(recoverySalt(SEED)).toEqual(recoverySalt(SEED));
    expect(recoverySalt(OTHER_SEED)).not.toEqual(recoverySalt(SEED));
  });

  it("refuses a KDF it does not know rather than guessing at one", async () => {
    await expect(
      deriveRecoveryKeys(
        SEED,
        normalizeRecoveryWords(WORDS),
        { ...PARAMS, alg: "scrypt" as never },
        kdf,
      ),
    ).rejects.toThrow(/unsupported KDF/);
    expect(kdf).not.toHaveBeenCalled();
  });

  it("hands the KDF the params it was given, once the bounds pass", async () => {
    await keysFor(SEED, WORDS);
    expect(kdf).toHaveBeenCalledTimes(1);
    expect(kdf.mock.calls[0][2]).toEqual(RECOVERY_KDF_PARAMS);
  });

  it("feeds the KDF the normalized words, so entry style does not change the key", async () => {
    const typed = await deriveRecoveryKeys(
      SEED,
      normalizeRecoveryWords(["  ABANDON", "Ability ", "able", "about", "above", "absent"]),
      PARAMS,
      kdf,
    );
    expect(typed.verifier).toEqual((await keysFor(SEED, WORDS)).verifier);
  });
});

describe("the vault's KDF params are the server's word, and are bounded", () => {
  // The server stores the params and hands them back. A hostile one lowers
  // them (cheapening an offline search of a verifier it harvests) or raises
  // them until the phone runs out of memory. Every case is refused BEFORE the
  // KDF runs: the stub must never be called.
  // MUTATION: removing `assertRecoveryKdfParams(params)` from
  // `deriveRecoveryKeys` makes every case below resolve (the stub ignores the
  // cost) and call the KDF.
  const derive = (params: RecoveryKdfParams) =>
    deriveRecoveryKeys(SEED, normalizeRecoveryWords(WORDS), params, kdf);

  it.each([
    ["m below the floor", { m: RECOVERY_KDF_PARAMS.m - 1 }],
    ["t below the floor", { t: RECOVERY_KDF_PARAMS.t - 1 }],
    ["p below the floor", { p: 0 }],
    ["m above the ceiling", { m: RECOVERY_KDF_CEILING.m + 1 }],
    ["t above the ceiling", { t: RECOVERY_KDF_CEILING.t + 1 }],
    ["p above the ceiling", { p: RECOVERY_KDF_CEILING.p + 1 }],
    ["a fractional m", { m: RECOVERY_KDF_PARAMS.m + 0.5 }],
  ])("refuses %s", async (_name, change) => {
    await expect(derive({ ...PARAMS, ...change })).rejects.toThrow(/outside the allowed range/);
    expect(kdf).not.toHaveBeenCalled();
  });

  it("refuses another Argon2 version", async () => {
    await expect(derive({ ...PARAMS, v: 0x10 })).rejects.toThrow(/unsupported KDF/);
    expect(kdf).not.toHaveBeenCalled();
  });

  it("accepts the floor and the ceiling themselves", async () => {
    await derive({ ...PARAMS });
    await derive({ ...PARAMS, ...RECOVERY_KDF_CEILING });
    expect(kdf).toHaveBeenCalledTimes(2);
  });
});

describe("the words", () => {
  it("are six words from the list", () => {
    const list = new Set(wordlist);
    for (let run = 0; run < 20; run++) {
      const words = generateRecoveryWords();
      expect(words).toHaveLength(RECOVERY_WORD_COUNT);
      for (const w of words) expect(list.has(w)).toBe(true);
    }
  });

  it("normalize to NFKD, lower case, single-space joined", () => {
    // The form the KDF reads, whatever the keyboard produced: a list word
    // typed in full-width Latin (some CJK keyboards) decomposes under NFKD to
    // the plain word. MUTATION: without `normalize("NFKD")` this throws.
    const fullWidth = "\uff41\uff42\uff4c\uff45"; // "able", full-width
    expect(
      normalizeRecoveryWords(["ABANDON", " ability", fullWidth, "About", "above", "absent\t"]),
    ).toBe("abandon ability able about above absent");
  });

  it("refuses five words and seven words", () => {
    expect(() => normalizeRecoveryWords(WORDS.slice(0, 5))).toThrow(/expected 6, got 5/);
    expect(() => normalizeRecoveryWords([...WORDS, "abandon"])).toThrow(/expected 6, got 7/);
  });

  it("refuses a word that is not on the list", () => {
    expect(() => normalizeRecoveryWords([...WORDS.slice(0, 5), "notaword"])).toThrow(
      /not on the list/,
    );
  });
});

describe("telling the words from the seed", () => {
  it("recognises six words, and seed-plus-words run together", () => {
    expect(looksLikeRecoveryWords(WORDS.join(" "))).toBe(true);
    expect(
      looksLikeRecoveryWords(`${Array(12).fill("abandon").join(" ")} ${WORDS.join(" ")}`),
    ).toBe(true);
  });

  it("does not mistake a 12- or 24-word seed for them", () => {
    expect(looksLikeRecoveryWords(Array(12).fill("abandon").join(" "))).toBe(false);
    expect(looksLikeRecoveryWords(Array(24).fill("abandon").join("  "))).toBe(false);
  });
});

describe("judging the seed field when Restore is pressed", () => {
  const words = (n: number) => Array(n).fill("abandon").join(" ");

  it("12 or 24 words are a phrase to restore", () => {
    expect(judgeRestoreEntry(words(12))).toEqual({ kind: "phrase", words: 12 });
    expect(judgeRestoreEntry(`  ${words(24)}\n`)).toEqual({ kind: "phrase", words: 24 });
  });

  it("6 and 18 are the recovery words, apart from any other count", () => {
    expect(judgeRestoreEntry(WORDS.join(" "))).toEqual({ kind: "recovery-words", words: 6 });
    expect(judgeRestoreEntry(words(18))).toEqual({ kind: "recovery-words", words: 18 });
  });

  // MUTATION (fold wrong-count into recovery-words): 7, 11, 13 are named as the words.
  it.each([1, 5, 7, 11, 13, 17, 23, 25])("%i words are a count no phrase has", n => {
    expect(judgeRestoreEntry(words(n))).toEqual({ kind: "wrong-count", words: n });
  });
});
