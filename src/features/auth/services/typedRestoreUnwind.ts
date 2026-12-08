/**
 * A typed phrase no account uses is never made into one: new accounts come only
 * from Create, with words the app draws. When the account lookup finds none, or
 * the sign-in fails before it answers, everything the restore attempt wrote for
 * the phrase is undone here, and the person is back at the field with the
 * words kept.
 *
 * What the attempt wrote, and what undoes it:
 *   - at the gateway, a session bound to a device key made for the phrase's
 *     address: the device revokes itself with that key (`endOwnGatewaySession`);
 *   - the SDK's session in memory and the account's session slot (JWT, refresh
 *     token, device id): blanked, for this root id only;
 *   - the pointers it moved (active wallet, wallet-storage prefix, session
 *     slot, `authStore.rootId`): put back as they were before it, BEFORE
 *     anything is erased, so an app killed half-way still opens on them;
 *   - the imported keys in the unlocked SDK wallet: locked out of memory;
 *   - the device key, the stored seed and mnemonic, the SDK wallet data and
 *     every other root-id-scoped artifact (`purgeWalletArtifacts`), and the
 *     "set up from a phrase" marker. A kill before this leaves a seed no
 *     account lists, which the launch sweep of orphan seeds clears.
 *
 * Whether this device already lists an account under the phrase's root id
 * decides what may be erased:
 *   - listed (its data was here before the attempt): nothing of it is erased
 *     and its device is not revoked; only the pointers and the session in
 *     memory are put back;
 *   - could not tell: nothing is erased either, and the device is not
 *     revoked (a listed account's key would be refused from then on); the
 *     attempt's session is still ended at the gateway by an ordinary logout
 *     and its slot cleared — no launch sweep clears a session slot;
 *   - not listed: all of the above.
 *
 * A pointer the attempt found already naming the phrase's root id (an earlier
 * attempt with the same words that failed half-way) is not put back to it when
 * that root is not listed: it would name an account just erased.
 *
 * Every step is isolated: one that fails is logged and the rest still run.
 * Never throws.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import { ACTIVE_WALLET_KEY, SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { walletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import {
  endOwnGatewaySession,
  forgetDeviceKey,
  heldDeviceKeyDid,
} from "@/infrastructure/auth/deviceSessionKey";
import { purgeWalletArtifacts } from "@/features/settings/services/walletArtifacts";
import { readAccountsOnDevice } from "@/features/settings/services/eraseAccountFiles";
import { clearAuthOrigin } from "@/features/auth/appLock/authOrigin";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

/** The pointers a typed restore moves, as they were before it. */
export interface BeforeTypedRestore {
  /** `read: false`: the pointer could not be read, so it is left as it is. */
  activeWallet: { read: true; rootId: string | null } | { read: false };
  walletPrefixRootId: string;
  sessionAccount: string | null;
  authRootId: string | null;
}

/** The prefix PrefixedWalletStorage starts with: no account's. */
const NO_WALLET_PREFIX = "default";

/** Read before the attempt writes anything. */
export async function noteBeforeTypedRestore(): Promise<BeforeTypedRestore> {
  let activeWallet: BeforeTypedRestore["activeWallet"];
  try {
    // Not SeedStorage.getActiveWallet: it answers a failed read as "none",
    // and "none" would remove the pointer.
    activeWallet = { read: true, rootId: await AsyncStorage.getItem(ACTIVE_WALLET_KEY) };
  } catch (err) {
    logger.warn("auth.restore.active_wallet_unread", {
      error: err instanceof Error ? err.message : String(err),
    });
    activeWallet = { read: false };
  }
  return {
    activeWallet,
    walletPrefixRootId: walletStorage.getRootId(),
    sessionAccount: getConnectionLayer().getSessionAccount(),
    authRootId: authStore.getState().rootId,
  };
}

export async function unwindTypedRestore(input: {
  rootId: string;
  /** The address the attempt signed in with; null when it never got that far. */
  address: string | null;
  before: BeforeTypedRestore;
  /** The SDK wallet's lock: the imported keys leave memory. */
  lockWallet: () => void;
}): Promise<void> {
  const { rootId, address, before, lockWallet } = input;
  const failed: string[] = [];
  const step = async (name: string, run: () => Promise<void> | void) => {
    try {
      await run();
    } catch (err) {
      failed.push(name);
      logger.warn("auth.restore.unwind_step_failed", {
        step: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  let on = "unknown" as "listed" | "unlisted" | "unknown";
  await step("accounts-on-device", async () => {
    on = (await readAccountsOnDevice()).rootIds.includes(rootId) ? "listed" : "unlisted";
  });
  const unlisted = on === "unlisted";
  /** What a pointer goes back to: never the root id just erased. */
  const back = <T extends string | null>(value: T): T | null =>
    unlisted && value === rootId ? null : value;

  if (unlisted && address) {
    await step("gateway-session", async () => {
      const did = await heldDeviceKeyDid(address);
      if (!did) return;
      const end = await endOwnGatewaySession(getConnectionLayer().getClient().auth, address, did);
      if (!end.ended) throw new Error(`the gateway did not end the session (${end.code})`);
    });
  }

  await step("session-in-memory", async () => {
    // This device only, and the API key kept: the SDK's own storage clear
    // would take every account's refresh token with it. The gateway is told
    // only when the device was not revoked above and the account may not be
    // listed: an ordinary logout ends this session and nothing else.
    await getConnectionLayer()
      .getClient()
      .auth.logout({ server: on === "unknown", keepApiKey: true });
  });

  if (on !== "listed") {
    await step("session-slot", () => getConnectionLayer().clearSessionKeysForRootId(rootId));
  }

  // The pointers, before anything is erased.
  await step("session-account", () => {
    getConnectionLayer().setSessionAccount(back(before.sessionAccount));
  });

  await step("active-wallet", async () => {
    if (!before.activeWallet.read) return;
    const target = back(before.activeWallet.rootId);
    if (target) {
      await SeedStorage.setActiveWallet(target);
    } else if ((await AsyncStorage.getItem(ACTIVE_WALLET_KEY)) === rootId) {
      await AsyncStorage.removeItem(ACTIVE_WALLET_KEY);
    }
  });

  await step("wallet-prefix", () => {
    walletStorage.setPrefix(back(before.walletPrefixRootId) ?? NO_WALLET_PREFIX);
  });

  await step("auth-root", () => {
    authStore.setState({ ...authStore.getState(), rootId: back(before.authRootId) });
  });

  // Once every pointer is back: whatever unlocks again unlocks what was there
  // before the attempt.
  await step("wallet-lock", () => lockWallet());

  if (unlisted) {
    // By the address the attempt signed in with: the purge finds a key only by
    // an address cache or a registry entry, which a phrase with no account has
    // neither of.
    if (address) await step("device-key", () => forgetDeviceKey(address));
    await step("wallet-artifacts", () => purgeWalletArtifacts(rootId, address ?? undefined));
    await step("auth-origin", () => clearAuthOrigin(rootId));
  }

  if (failed.length > 0) {
    logger.error("auth.restore.unwind_incomplete", undefined, { failed: failed.join(",") });
  } else {
    logger.info("auth.restore.unwound", { on });
  }
}
