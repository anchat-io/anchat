/**
 * A tap on an account the phone store holds no wallet data for (`staleAccountTap.ts`): its seed
 * decides, and no answer erases anything.
 *
 * The decision on the real SeedStorage reads over the secure-store and device-key stubs:
 *   1. the seed here, opening, this account's: its words; the key is not said to be gone;
 *   2. facts that trying again will not change — no seed, a seed that never opens, the seed of
 *      another account: its words, and the key said to be gone;
 *   (every `words` answer offers the Forget: the wiring, section 5)
 *   3. could not tell (a locked phone, a refused read): `unknown`, nothing offered;
 *   4. the seed bytes are zeroed once the identity is known;
 *   5. the tap's wiring, as source (it needs a rendered tree): the reinstall rule first, one
 *      decision with the strict reads, no erase anywhere on the tap, the removed texts gone.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as SecureStore from "expo-secure-store";
import { computeIdentityHash } from "@rootwallet-io/root";

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { sealBytes } from "@/data/crypto/v2/secretStore";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import {
  decideStaleTap,
  keyGone,
  type StaleTapReads,
} from "@/features/auth/services/staleAccountTap";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { forgetDeviceRegistry } from "../helpers/deviceRegistry";

const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (m: string | null, only?: string | null) => void;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deviceKey = require("anchat-device-key") as {
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
  __setLocked: (locked: boolean) => void;
  __failHistoryRead: (code: string | null) => void;
};

const rootIdOf = (seed: Uint8Array) => toHex(computeIdentityHash(seed)).substring(0, 16);
const SEED_ITEM = (root: string) => `anchat-seed-v5_${root}`;

/** The app's reads, as the tap wires them. */
const reads: StaleTapReads = {
  seedPresent: r => SeedStorage.seedPresentStrict(r),
  openSeed: r => SeedStorage.loadSeed(r),
  rootIdOf,
};

/** An account whose seed is stored as sign-up stores it: its root id is its seed's. */
async function storedAccount(fill: number): Promise<{ root: string; seed: Uint8Array }> {
  const seed = new Uint8Array(64).fill(fill);
  const root = rootIdOf(seed);
  await SeedStorage.saveSeed(root, seed);
  return { root, seed };
}

beforeAll(() => runRngHealthCheck());
beforeEach(() => {
  secure.__store.clear();
  secure.__failReads(null);
  deviceKey.__resetHistory();
  forgetDeviceRegistry();
});

describe("1. the seed here and this account's", () => {
  it("its words; its key is not said to be gone (it is kept)", async () => {
    const { root } = await storedAccount(1);
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "words", reason: "seed_kept" });
    // MUTATION: the key said to be gone here — the prompt says what is false.
    expect(keyGone("seed_kept")).toBe(false);
  });
});

describe("2. facts that trying again will not change: the words, the key said to be gone", () => {
  it("no seed item: seed_gone", async () => {
    const { root } = await storedAccount(1);
    secure.__store.delete(SEED_ITEM(root));
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "words", reason: "seed_gone" });
    expect(keyGone("seed_gone")).toBe(true);
  });

  it("the seed of another account: seed_not_root", async () => {
    const { seed } = await storedAccount(1);
    const listedAs = "0123456789abcdef";
    await SeedStorage.saveSeed(listedAs, seed);
    // MUTATION: the identity not checked — the seed of another account taken as this one's.
    expect(await decideStaleTap(listedAs, reads)).toEqual({
      kind: "words",
      reason: "seed_not_root",
    });
    expect(keyGone("seed_not_root")).toBe(true);
  });

  it("its history key gone: seed_unopenable (the control opens)", async () => {
    const { root } = await storedAccount(1);
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "words", reason: "seed_kept" });
    deviceKey.__historyKeys().delete(root);
    expect(await decideStaleTap(root, reads)).toEqual({
      kind: "words",
      reason: "seed_unopenable",
    });
    expect(keyGone("seed_unopenable")).toBe(true);
  });

  it("the key's own module says it is lost: seed_unopenable", async () => {
    const { root } = await storedAccount(1);
    deviceKey.__failHistoryRead("HISTORY_KEY_LOST");
    expect(await decideStaleTap(root, reads)).toEqual({
      kind: "words",
      reason: "seed_unopenable",
    });
  });

  it("a blob that does not authenticate: seed_unopenable", async () => {
    const { root, seed } = await storedAccount(1);
    secure.__store.set(SEED_ITEM(root), `seedh1:${sealBytes(seed, new Uint8Array(32).fill(9))}`);
    expect(await decideStaleTap(root, reads)).toEqual({
      kind: "words",
      reason: "seed_unopenable",
    });
  });

  it("a sealed seed of 63 bytes: seed_unopenable", async () => {
    const { root } = await storedAccount(1);
    const key = deviceKey.__historyKeys().get(root) as Uint8Array;
    secure.__store.set(SEED_ITEM(root), `seedh1:${sealBytes(new Uint8Array(63).fill(1), key)}`);
    expect(await decideStaleTap(root, reads)).toEqual({
      kind: "words",
      reason: "seed_unopenable",
    });
  });

  it("a seed of at-rest layout 1 (in the clear): seed_unopenable", async () => {
    const { root, seed } = await storedAccount(1);
    secure.__store.set(SEED_ITEM(root), toBase64(seed));
    expect(await decideStaleTap(root, reads)).toEqual({
      kind: "words",
      reason: "seed_unopenable",
    });
  });
});

describe("3. could not tell: nothing offered", () => {
  it("the seed item's read refused", async () => {
    const { root } = await storedAccount(1);
    secure.__failReads("refused", "anchat-seed-v5_");
    // MUTATION: a failed read taken as "no seed" — the Forget offered on a refused read.
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "unknown" });
    secure.__failReads(null);
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "words", reason: "seed_kept" });
  });

  it("the phone locked: its history key waits for the unlock", async () => {
    const { root } = await storedAccount(1);
    deviceKey.__setLocked(true);
    try {
      expect(await decideStaleTap(root, reads)).toEqual({ kind: "unknown" });
    } finally {
      deviceKey.__setLocked(false);
    }
  });

  it("a history key read that fails for a reason that may pass", async () => {
    const { root } = await storedAccount(1);
    deviceKey.__failHistoryRead("SOME_KEYSTORE_FAILURE");
    // MUTATION: every open failure taken as for good — the Forget offered for a passing failure.
    expect(await decideStaleTap(root, reads)).toEqual({ kind: "unknown" });
  });

  it("an item that was here and reads as none: a failed read, not a seed that is gone", async () => {
    expect(
      await decideStaleTap("0123456789abcdef", {
        ...reads,
        seedPresent: async () => true,
        openSeed: async () => null,
      }),
    ).toEqual({ kind: "unknown" });
  });
});

describe("4. the seed in memory", () => {
  it("is zeroed once its identity is known", async () => {
    const seed = new Uint8Array(64).fill(7);
    const root = rootIdOf(seed);
    const held = Uint8Array.from(seed);
    const decision = await decideStaleTap(root, {
      seedPresent: async () => true,
      openSeed: async () => held,
      rootIdOf,
    });
    expect(decision).toEqual({ kind: "words", reason: "seed_kept" });
    // MUTATION: the bytes left as they were — a seed outlives the tap in memory.
    expect(held.every(b => b === 0)).toBe(true);
  });
});

describe("5. the tap's wiring", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
  const flow = read("src/features/auth/hooks/useAuthFlow.ts");
  const tap = flow.slice(
    flow.indexOf("const handleAccountTap = useCallback("),
    flow.indexOf("sessionRecoveryController.beginAccountSwitch();"),
  );

  it("one decision, on the strict reads, after the reinstall rule", () => {
    expect(tap.match(/decideStaleTap\(/g)).toHaveLength(1);
    expect(tap).toContain("seedPresent: r => SeedStorage.seedPresentStrict(r),");
    expect(tap).toContain("openSeed: r => SeedStorage.loadSeed(r),");
    expect(tap).toContain("rootIdOf: seed => toHex(computeIdentityHash(seed)).substring(0, 16),");
    // MUTATION: the reinstall rule not asked first — a tap answers for an account it erases.
    const rule = tap.indexOf("await eraseReinstallLeftovers(appReinstallRuleDeps())");
    expect(rule).toBeGreaterThan(-1);
    expect(rule).toBeLessThan(tap.indexOf("decideStaleTap("));
    // Both ways into the stale branch go through it.
    expect(tap.match(/await staleTap\(/g)).toHaveLength(2);
  });

  it("no tap erases anything", () => {
    // MUTATION: the old self-heal left in — a tap erases the account it was meant to open.
    expect(tap).not.toMatch(/eraseRootFromDevice|purgeWalletArtifacts|hasSeed\(|clearSeed\(/);
    expect(flow).not.toContain("the stale entry was removed");
    expect(flow).not.toContain("That account's data is missing");
  });

  it("every words answer offers the Forget, a kept seed included; the key line only when it is gone", () => {
    // From the words log to the prompt, nothing decides whether the Forget is offered.
    const words = tap.slice(
      tap.indexOf('logger.info("auth.account_tap_words"'),
      tap.indexOf('setStep("restore-mnemonic");'),
    );
    // MUTATION: the Forget left out for a kept seed (the case after a phone store reset) — an
    //   account its owner cannot open and cannot remove.
    expect(words).not.toMatch(/\?|null|if \(/);
    expect(words).toMatch(
      /setWordsFor\(\{\s*rootId: target,\s*name: await listedNameOf\(target, existingAccount\),\s*keyGone: keyGone\(decision\.reason\),\s*\}\);/,
    );
    const login = read("src/features/auth/screens/LoginScreen.tsx");
    expect(login).toMatch(
      /forAccount=\{\s*wordsFor\s*\? \{\s*name: wordsFor\.name,\s*keyGone: wordsFor\.keyGone,\s*onForget: handleForgetAccount,\s*\}\s*: undefined\s*\}/,
    );
  });

  it("back from that prompt returns to the account list", () => {
    expect(flow).toMatch(
      /if \(step === "restore-mnemonic" && wordsFor\) \{\s*\/\/[^\n]*\n\s*if \(forgetting\.current\) return true;\s*setError\(null\);\s*setWordsFor\(null\);\s*setStep\("account-picker"\);/,
    );
  });
});
