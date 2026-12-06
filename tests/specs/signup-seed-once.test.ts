/**
 * The recovery phrase's seed is derived once per flow, in the native core, off
 * the JS thread; each signup step is timed.
 *
 * The BIP-39 seed (PBKDF2-HMAC-SHA512, 2048 rounds) was `mnemonicToSeedSync`
 * from `@scure/bip39`, on the JS thread, two to three times per signup, import
 * or recovery — besides the Root Wallet SDK's own. Now:
 *   - `MnemonicManager.mnemonicToSeed` is the core's `pbkdf2HmacSha512` (the
 *     crate under Jest through its Node binding), equal to `@scure/bip39` for
 *     the reference phrases, fresh phrases, passphrases and NFKD input;
 *   - each flow derives it once and hands the bytes on (create → the words
 *     step's `saveSeed`; import → `saveSeed`; the recovery step → the stored
 *     seed's comparison and `saveSeed`), held here by a scan of `src/`;
 *   - the stored seed's comparison takes the bytes, and a read that fails is
 *     not "no match";
 *   - `signup.step { step, ms }` per step, `failed: true` on a throw.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { mnemonicToSeedSync } from "@scure/bip39";
import * as SecureStoreStub from "expo-secure-store";
import { MnemonicManager } from "@/data/crypto/mnemonic/MnemonicManager";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { signupStep } from "@/features/auth/services/signupSteps";
import { logger } from "@/infrastructure/logger";

const SRC = path.resolve(__dirname, "../../src");
const vectors = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../vectors/crypto-core.json"), "utf8"),
) as { pbkdf2_sha512: Array<{ mnemonic: string | null; passphrase?: string; dk: string }> };

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const stub = SecureStoreStub as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
};

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  stub.__store.clear();
  stub.__failReads(null);
});
afterEach(() => jest.restoreAllMocks());

describe("the BIP-39 seed in the core", () => {
  const bip39 = vectors.pbkdf2_sha512.filter(v => v.mnemonic !== null);

  it("equals the BIP-39 reference seeds", async () => {
    expect(bip39.length).toBeGreaterThanOrEqual(3);
    for (const v of bip39) {
      expect(hex(await MnemonicManager.mnemonicToSeed(v.mnemonic!, v.passphrase ?? ""))).toBe(v.dk);
    }
  });

  // MUTATION (salt without the "mnemonic" prefix, or the passphrase dropped, or
  // no NFKD): a case here fails.
  it("equals @scure/bip39 for fresh phrases, a passphrase and NFKD input", async () => {
    for (let i = 0; i < 5; i++) {
      const m = MnemonicManager.generateMnemonic(i % 2 ? 24 : 12);
      expect(hex(await MnemonicManager.mnemonicToSeed(m))).toBe(hex(mnemonicToSeedSync(m)));
      expect(hex(await MnemonicManager.mnemonicToSeed(m, "Ünïcødé ﬁ"))).toBe(
        hex(mnemonicToSeedSync(m, "Ünïcødé ﬁ")),
      );
    }
  });

  it("refuses an invalid phrase before deriving anything", async () => {
    await expect(MnemonicManager.mnemonicToSeed("abandon abandon")).rejects.toThrow(
      "Invalid mnemonic phrase",
    );
  });
});

describe("one derivation per flow", () => {
  const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
  const derivations = (text: string) =>
    text.match(/MnemonicManager\.mnemonicToSeed\(/g)?.length ?? 0;

  // MUTATION (the import's save back to saveSeedFromMnemonic, or the recovery
  // step's comparison back to deriving from the phrase): a count changes.
  it("create and import derive once each; the recovery step once; nothing synchronous", () => {
    const flow = read("features/auth/hooks/useAuthFlow.ts");
    expect(derivations(flow)).toBe(2);
    expect(flow).not.toMatch(/saveSeedFromMnemonic/);
    const recovery = read("features/auth/components/VerifyRecoveryPhraseStep.tsx");
    expect(derivations(recovery)).toBe(1);
    expect(recovery).not.toMatch(/saveSeedFromMnemonic|verifyMnemonic/);
    // The words step saves create()'s seed and derives none.
    const words = read("features/auth/components/MnemonicStep.tsx");
    expect(words).toMatch(/SeedStorage\.saveSeed\(rootId, initialSeed\)/);
    expect(words).not.toMatch(/saveSeedFromMnemonic|mnemonicToSeed/);
    // No synchronous BIP-39 seed anywhere in the app.
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && /mnemonicToSeedSync/.test(fs.readFileSync(p, "utf8")))
          offenders.push(path.relative(SRC, p));
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});

describe("the stored seed's comparison", () => {
  const ROOT = "a1b2c3d4e5f60718";

  it("matches the stored bytes, and only them", async () => {
    const m = MnemonicManager.generateMnemonic(12);
    const seed = await MnemonicManager.mnemonicToSeed(m);
    expect(await SeedStorage.seedMatchesStored(ROOT, seed)).toBe(false); // none stored
    await SeedStorage.saveSeed(ROOT, seed);
    expect(await SeedStorage.seedMatchesStored(ROOT, seed)).toBe(true);
    const other = await MnemonicManager.mnemonicToSeed(MnemonicManager.generateMnemonic(12));
    expect(await SeedStorage.seedMatchesStored(ROOT, other)).toBe(false);
  });

  // MUTATION (a catch that answers false): the locked read reads as "the phrase
  // does not match".
  it("throws when the store cannot be read: that is not a wrong phrase", async () => {
    const seed = await MnemonicManager.mnemonicToSeed(MnemonicManager.generateMnemonic(12));
    await SeedStorage.saveSeed(ROOT, seed);
    stub.__failReads("User interaction is not allowed.", "seed");
    await expect(SeedStorage.seedMatchesStored(ROOT, seed)).rejects.toThrow();
  });
});

describe("signup.step", () => {
  it("says each step with how long it took, and a failed one as failed", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(await signupStep("seed", async () => 7)).toBe(7);
    expect(info).toHaveBeenCalledWith("signup.step", { step: "seed", ms: expect.any(Number) });

    const boom = new Error("gateway said no");
    await expect(
      signupStep("user_create", async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(warn).toHaveBeenCalledWith("signup.step", {
      step: "user_create",
      ms: expect.any(Number),
      failed: true,
    });
  });
});
