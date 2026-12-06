/**
 * Forget has to take the v2 keys with it.
 *
 * The sealed material itself goes with the profile directory, so it is
 * tempting to treat the Keychain half as covered. It is not: that directory
 * delete SELF-CATCHES, and the two items below outlive the database on
 * purpose — the wrap key because it is the only thing that opens the sealed
 * rows, the send high-water anchors because a guard stored next to what it guards guards
 * nothing. Both were live in the codebase with no caller before this spec.
 *
 * The anchors are also the one artifact whose SURVIVAL breaks the next
 * account rather than exposing the last one: a stale mark stands above a fresh
 * session's zero, and `encrypt` reads that as a rollback and refuses to send.
 */
// Forget now also erases the login picker's avatar copy, a file in the
// documents directory, which the load-time stub does not have.
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
import * as SecureStore from "expo-secure-store";

import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import {
  __resetSendHighwaterCache,
  raiseSendHighwater,
  readSendHighwater,
  sendHighwaterItems,
} from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

const ROOT_ID = "root-being-forgotten";
const OTHER_ROOT = "the-other-account";

const keychain = (SecureStore as unknown as { __store: Map<string, string> }).__store;

beforeAll(() => runRngHealthCheck());

beforeEach(() => {
  keychain.clear();
  __resetSendHighwaterCache();
});

describe("purgeWalletArtifacts and the v2 key material", () => {
  it("destroys the wrap key and the rollback anchors", async () => {
    await getWrapKey(ROOT_ID);
    await raiseSendHighwater(ROOT_ID, "peer", "peer-device", "session-1", 7);
    // The header and the shards; the legacy single item of an older build.
    keychain.set(sendHighwaterItems.legacy(ROOT_ID), JSON.stringify({ "p|d|s": 3 }));
    expect([...keychain.keys()]).toEqual(
      expect.arrayContaining([
        `anchat-v2-prekey-wrap-${ROOT_ID}`,
        sendHighwaterItems.header(ROOT_ID),
        sendHighwaterItems.legacy(ROOT_ID),
      ]),
    );

    await purgeWalletArtifacts(ROOT_ID);

    expect(keychain.has(`anchat-v2-prekey-wrap-${ROOT_ID}`)).toBe(false);
    expect(
      [...keychain.keys()].filter(k => k.includes(`send-highwater`) && k.includes(ROOT_ID)),
    ).toEqual([]);
  });

  it("leaves another account on the same device untouched", async () => {
    const survivor = await getWrapKey(OTHER_ROOT);
    await raiseSendHighwater(OTHER_ROOT, "peer", "peer-device", "session-1", 4);
    await getWrapKey(ROOT_ID);

    await purgeWalletArtifacts(ROOT_ID);

    expect(await getWrapKey(OTHER_ROOT)).toEqual(survivor);
    expect(await readSendHighwater(OTHER_ROOT, "peer", "peer-device", "session-1")).toBe(4);
  });

  it("mints a new wrap key when the same rootId signs up again", async () => {
    const before = await getWrapKey(ROOT_ID);
    await purgeWalletArtifacts(ROOT_ID);
    const after = await getWrapKey(ROOT_ID);

    // Same account name, different key: nothing written before the Forget can
    // be opened by anything written after it.
    expect(after).not.toEqual(before);
  });

  it("names the artifacts that survived when the Keychain refuses", async () => {
    await getWrapKey(ROOT_ID);
    await raiseSendHighwater(ROOT_ID, "peer", "peer-device", "session-1", 1);

    const failing = SecureStore as unknown as { __failDeletes: (m: string | null) => void };
    failing.__failDeletes("device is locked");
    try {
      await expect(purgeWalletArtifacts(ROOT_ID)).rejects.toThrow(
        /v2-wrap-key.*v2-send-highwater-anchors/,
      );
    } finally {
      failing.__failDeletes(null);
    }
  });
});

describe("purgeWalletArtifacts and the account's permission-setup mark", () => {
  it("removes the account's mark, and only its own", async () => {
    const { isPermissionsSetupDone, markPermissionsSetupDone } = await import(
      "@/features/permissions/setupMark"
    );
    await markPermissionsSetupDone(ROOT_ID);
    await markPermissionsSetupDone(OTHER_ROOT);

    await purgeWalletArtifacts(ROOT_ID);

    // MUTATION: the step dropped — a re-import of the same seed is never shown the step.
    expect(await isPermissionsSetupDone(ROOT_ID)).toBe(false);
    expect(await isPermissionsSetupDone(OTHER_ROOT)).toBe(true);
  });
});

describe("purgeWalletArtifacts and the account's NFT caches", () => {
  it("removes the chains' NFT caches named by the account's addresses, and only its own", async () => {
    const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
    const { nftCacheKey } = await import("@/features/wallet/nftChains");
    await AsyncStorage.setItem(
      `@anchat:wallet-addresses:v1:${ROOT_ID}`,
      JSON.stringify({ sol: "SolMine", evm: "0xMine" }),
    );
    const mine = [
      nftCacheKey("solana", "SolMine"),
      nftCacheKey("ethereum", "0xMine"),
      nftCacheKey("base", "0xMine"),
    ];
    for (const k of mine) await AsyncStorage.setItem(k, "[]");
    await AsyncStorage.setItem(nftCacheKey("solana", "SolOther"), "[]");

    await purgeWalletArtifacts(ROOT_ID);

    // MUTATION: a chain's key left out of the erase — the list outlives the account
    // when the purge runs without a sign-out's sweep (a retried purge, a removal).
    for (const k of mine) expect(await AsyncStorage.getItem(k)).toBeNull();
    expect(await AsyncStorage.getItem(nftCacheKey("solana", "SolOther"))).toBe("[]");
  });
});
