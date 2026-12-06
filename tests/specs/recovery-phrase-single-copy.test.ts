/**
 * The app keeps no copy of the recovery phrase.
 *
 * `SeedStorage.saveMnemonic` used to write the phrase in plaintext to the
 * Keychain (`anchat-mnemonic-v5_{rootId}`, WHEN_UNLOCKED, so it rode an
 * encrypted device backup). Its only reader was the "Show recovery phrase"
 * screen. The Root Wallet SDK already keeps the phrase, encrypted under the
 * wallet password, and answers `getMnemonic(password)`; the screen asks it. What
 * is held here:
 *
 *   - the reveal reads through the SDK, with the app's internal wallet password;
 *   - an account imported from a key (`NO_MNEMONIC`) is a named value, not an
 *     error and not an empty phrase, and every other refusal is still an error;
 *   - nothing in `src/` writes the mnemonic item, and saving an account's seed
 *     leaves the Keychain with the seed and no phrase;
 *   - a device that still holds the item from an older build loses it with the
 *     account, and a delete that fails is NAMED, not reported clean.
 *
 * The 64-byte seed copy stays (the locked-device VoIP cold boot reads it before
 * any wallet unlock): `SeedStorage` says so at the top of the file.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as SecureStoreStub from "expo-secure-store";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { isNoRecoveryPhrase } from "@/shared/errorMessages";
import { readRecoveryPhrase, type PhraseWallet } from "@/features/settings/services/recoveryPhrase";

const keychain = (SecureStoreStub as unknown as { __store: Map<string, string> }).__store;
const failDeletes = (
  SecureStoreStub as unknown as {
    __failDeletes: (message: string | null, onlyKeysWith?: string | null) => void;
  }
).__failDeletes;

const ROOT = "rootphrase";
const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PASSWORD = "internal-wallet-password";

/** The SDK's error as the React bundle raises it: a copy of the class, found by name and code. */
class SDKError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "SDKError";
    this.code = code;
  }
}

function wallet(over: Partial<PhraseWallet> = {}) {
  const calls: string[] = [];
  const w: PhraseWallet = {
    isUnlocked: true,
    unlock: async pwd => {
      calls.push(`unlock:${pwd}`);
    },
    getMnemonic: async pwd => {
      calls.push(`getMnemonic:${pwd}`);
      return PHRASE;
    },
    ...over,
  };
  return { w, calls };
}

beforeEach(() => {
  keychain.clear();
  failDeletes(null);
});

describe("the reveal reads the phrase from the SDK", () => {
  it("asks getMnemonic with the internal wallet password and returns the words", async () => {
    const { w, calls } = wallet();
    const read = await readRecoveryPhrase(w, async () => PASSWORD);
    expect(read).toEqual({ kind: "phrase", words: PHRASE.split(" ") });
    expect(calls).toEqual([`getMnemonic:${PASSWORD}`]);
  });

  it("unlocks a locked wallet with the same password before asking", async () => {
    const { w, calls } = wallet({ isUnlocked: false });
    await readRecoveryPhrase(w, async () => PASSWORD);
    expect(calls).toEqual([`unlock:${PASSWORD}`, `getMnemonic:${PASSWORD}`]);
  });

  it("an account imported from a key (NO_MNEMONIC) is a named value, not an error and not words", async () => {
    const { w } = wallet({
      getMnemonic: async () => {
        throw new SDKError("this wallet has none", "NO_MNEMONIC");
      },
    });
    await expect(readRecoveryPhrase(w, async () => PASSWORD)).resolves.toEqual({
      kind: "no-phrase",
    });
  });

  it("every other refusal stays an error, never read as 'no phrase'", async () => {
    for (const code of ["INCORRECT_PASSWORD", "WALLET_LOCKED", "STORAGE_ERROR"]) {
      const err = new SDKError("refused", code);
      const { w } = wallet({
        getMnemonic: async () => {
          throw err;
        },
      });
      await expect(readRecoveryPhrase(w, async () => PASSWORD)).rejects.toBe(err);
    }
    const plain = new Error("NO_MNEMONIC in the text only");
    const { w } = wallet({
      getMnemonic: async () => {
        throw plain;
      },
    });
    await expect(readRecoveryPhrase(w, async () => PASSWORD)).rejects.toBe(plain);
  });

  it("an empty answer is an error, not an empty phrase", async () => {
    const { w } = wallet({ getMnemonic: async () => "  " });
    await expect(readRecoveryPhrase(w, async () => PASSWORD)).rejects.toThrow(/no words/);
  });

  it("isNoRecoveryPhrase reads the code by name, not by the class", () => {
    expect(isNoRecoveryPhrase(new SDKError("x", "NO_MNEMONIC"))).toBe(true);
    expect(isNoRecoveryPhrase(new SDKError("x", "WALLET_LOCKED"))).toBe(false);
    expect(isNoRecoveryPhrase(new Error("NO_MNEMONIC"))).toBe(false);
    expect(isNoRecoveryPhrase("NO_MNEMONIC")).toBe(false);
  });
});

describe("the app writes no copy of the phrase", () => {
  it("saving an account from its phrase leaves the seed in the Keychain and no phrase", async () => {
    await SeedStorage.saveSeedFromMnemonic(ROOT, PHRASE);
    const keys = [...keychain.keys()];
    expect(keys).toContain(`anchat-seed-v5_${ROOT}`);
    // MUTATION: a saveSeedFromMnemonic that writes the phrase again.
    expect(keys.filter(k => k.includes("mnemonic"))).toEqual([]);
    expect([...keychain.values()].some(v => v.includes("abandon"))).toBe(false);
    expect(await SeedStorage.hasSeed(ROOT)).toBe(true);
  });

  it("no code under src/ saves or loads a stored mnemonic", () => {
    const hits: string[] = [];
    const code = (line: string) => !/^\s*(\*|\/\/|\/\*)/.test(line);
    for (const file of sourceFiles(path.resolve(__dirname, "../../src"))) {
      fs.readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!code(line)) return;
          if (/\b(saveMnemonic|loadMnemonic)\b/.test(line)) hits.push(`${file}:${i + 1} ${line}`);
          // The item's own name outside SeedStorage's leftover erase.
          if (/anchat-mnemonic|getStorageKey\([^)]*"mnemonic"\)/.test(line))
            hits.push(`${file}:${i + 1} ${line}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("the only use of the mnemonic item's key in SeedStorage is a delete", () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, "../../src/data/crypto/mnemonic/SeedStorage.ts"),
      "utf8",
    );
    const uses = text
      .split("\n")
      .filter(l => /LEFTOVER_MNEMONIC_SUFFIX/.test(l) && !/^\s*(\*|\/\/)/.test(l));
    // The constant, and the delete that names it.
    expect(uses.length).toBe(2);
    expect(uses.some(l => /deleteItemAsync/.test(l))).toBe(true);
    expect(text).not.toMatch(/setItemAsync\([^)]*LEFTOVER_MNEMONIC_SUFFIX/);
  });

  it("the reveal hook does not read SeedStorage", () => {
    const hook = fs.readFileSync(
      path.resolve(__dirname, "../../src/features/settings/hooks/useSeedReveal.ts"),
      "utf8",
    );
    expect(hook).not.toMatch(/SeedStorage/);
    expect(hook).toMatch(/readRecoveryPhrase/);
  });
});

describe("a leftover mnemonic item from an older build is erased", () => {
  it("clearSeed deletes it with the seed and reports nothing failed", async () => {
    await SeedStorage.saveSeedFromMnemonic(ROOT, PHRASE);
    keychain.set(`anchat-mnemonic-v5_${ROOT}`, PHRASE);
    keychain.set("anchat-mnemonic-v5_rootother", PHRASE);

    await expect(SeedStorage.clearSeed(ROOT)).resolves.toEqual([]);

    // MUTATION: the mnemonic left out of clearSeed.
    expect(keychain.has(`anchat-mnemonic-v5_${ROOT}`)).toBe(false);
    expect(await SeedStorage.hasSeed(ROOT)).toBe(false);
    // Another account's item is not this account's to erase.
    expect(keychain.has("anchat-mnemonic-v5_rootother")).toBe(true);
  });

  it("a delete the Keychain refuses is named, and the seed is still deleted", async () => {
    await SeedStorage.saveSeedFromMnemonic(ROOT, PHRASE);
    keychain.set(`anchat-mnemonic-v5_${ROOT}`, PHRASE);
    failDeletes("locked", "mnemonic");

    await expect(SeedStorage.clearSeed(ROOT)).resolves.toEqual(["mnemonic"]);
    expect(keychain.has(`anchat-seed-v5_${ROOT}`)).toBe(false);
    expect(keychain.has(`anchat-mnemonic-v5_${ROOT}`)).toBe(true);
  });
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}
