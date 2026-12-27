/**
 * The owner of "erase one account's rootId-scoped artifacts from this device"
 * for the two teardowns that go through accountTeardown: `logoutAndForget`
 * (Settings "Logout & Forget" and the App-Lock duress `forget`) and
 * `vanishUserAccount` (Settings "Delete account" and the duress `vanish`).
 *
 * The sign-in tap's self-heal of a registry entry whose wallet data is gone
 * (`useAuthFlow.handleAccountTap`) goes through here too. Those are every way
 * an account is forgotten: the login picker's own Forget, which open-coded a
 * short subset of this list, is gone — it existed for orphan
 * registry entries, which are no longer written. A new way to forget an
 * account goes through here, never a copy of the list.
 *
 * WHY IT EXISTS: the same deletions were written out four times
 * across accountTeardown and vanishUserService, in three different orders. That
 * is not a tidiness problem — it is how an earlier bug happened: the group-key deletion
 * was added to one copy, the other copy was left without it, and the gap only
 * surfaced from a device log months later. Each copy is a place the NEXT step
 * can be forgotten, and this runs for duress destruct, so a forgotten step fails
 * in the worst possible situation.
 *
 * ── ORDER AND FAILURE ISOLATION ARE LOAD-BEARING ─────────────────────────────
 *
 * Ordering is free for CORRECTNESS — verified in SeedStorage: `clearSeed` and
 * `removeDeviceAccount` do not touch the active-wallet pointer, so the pointer
 * check reads the same value wherever it sits. (`clearAllSeeds` used to be the
 * one exception; it was deleted with the device-wide forget it served.) It is
 * NOT free for FAILURE ATOMICITY, which is what actually matters here.
 *
 * Nearly every step can reject, and the inventory matters — do not unwrap the
 * isolation loop on the assumption that a step is safe:
 *   - `forgetAccountDeviceKey` — a Secure Enclave / Keystore delete, after a
 *     strict registry read that throws rather than read as "no account"
 *   - `destroyWrapKey` and `destroySendHighwaters` — raw Keychain deletes, and
 *     the Keychain refusing a delete on a locked device is the failure the
 *     durable retry below exists for
 *   - `PrefixedWalletStorage.clearForRootId` — bare `getAllKeys` + `multiRemove`
 *   - `clearActiveWalletPointer` — raw `removeItem` (the `getActiveWallet` read
 *     self-catches, the write does not)
 *   - `clearAddressAndBalanceCaches` — `getItem`, `JSON.parse` on a stored blob,
 *     `multiRemove`, `removeItem`, none guarded
 *   - the seed step — not by rejecting, but because `SeedStorage.clearSeed`
 *     REPORTS its failures rather than throwing (other callers need it to be
 *     best-effort); the step below turns a non-empty report into a throw
 *   - `SeedStorage.removeDeviceAccount` — the attributes write and the profile
 *     item's delete
 *
 * THE ROOT IS UNLISTED LAST. The device roots item (`deviceRoots.ts`) is the
 * only list of what the secure store holds for a root. It is removed after
 * every step above has run AND none failed: a step that failed leaves the root
 * listed, so the retry and the launch sweeps can still find what survived.
 *
 * So a plain sequence lets one phone-store I/O error skip everything after it —
 * and if the SDK wipe runs first, the failure that survives is the BIP-39 seed
 * and the plaintext mnemonic, on a path a coerced user just triggered. That is
 * the one outcome this whole flow exists to prevent.
 *
 * Hence: steps run MOST-SENSITIVE-FIRST, and each is isolated so no failure can
 * skip a later one. Failures are collected and rethrown as ONE error naming the
 * artifacts that survived, AFTER every step has been attempted — the caller
 * decides whether to continue (it does; an aborted wipe strands more than a
 * partial one), but it is told exactly what is still on the device rather than
 * reporting a clean wipe that did not happen.
 *
 * WHAT IT DELIBERATELY DOES NOT OWN — persisted group keys
 * (`keyStore.clearPersisted()`). Two reasons, and both matter:
 *
 *   1. They are NOT rootId-scoped. KeyStore's own contract is a blanket clear
 *      of every persisted key on the device; scoping is explicitly not offered.
 *   2. They carry an ORDERING constraint this function does not: the keys live
 *      in SecureStore under names whose ONLY index is `@anchat:group-key-list`
 *      in the phone store (expo-secure-store has no enumeration API), so the clear
 *      MUST run before any phone-store sweep. Fold it in here and the
 *      constraint becomes invisible to the caller — which is precisely the
 *      mistake an earlier change removed.
 *
 * `rootId` is REQUIRED, not resolved in here. Resolving it from mutable global
 * state (`authStore`) mid-teardown is what made the two vanish copies disagree:
 * `lockWallet()` can clear `authStore.rootId` before the wipe reaches this
 * point. The caller resolves it ONCE, early, and hands it down.
 */

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { disarmPendingVanish } from "@/shared/pendingVanish";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { retryPending, runDurablePurge, settlePendingPurge } from "./purgeRetry";
import { SeedStorage, ACTIVE_WALLET_KEY } from "@/data/crypto/mnemonic/SeedStorage";
import { PrefixedWalletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import { destroyWrapKey } from "@/data/crypto/v2/secretStore";
import { forgetHistoryVault } from "@/data/crypto/v2/historyVault";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { deleteUnlockProbeKey } from "anchat-device-key";
import { destroySendHighwaters } from "@/data/crypto/v2/sendHighwater";
import { pendingTxStore } from "@/features/wallet/state/pendingTxStore";
import { nftCacheKey } from "@/features/wallet/nftChains";
import { forgetDeviceKey } from "@/infrastructure/auth/deviceSessionKey";
import { eraseWelcomeKeys } from "@/features/subscription/trialWelcome/pendingWelcome";
import { erasePermissionsSetupMark } from "@/features/permissions/setupMark";
import { erasePickerAvatar } from "@/shared/pickerAvatar";
import { isLiveImport } from "@/shared/liveImports";
import { logger } from "@/infrastructure/logger";

const WALLET_ADDRESSES_KEY = (rootId: string) => `@anchat:wallet-addresses:v1:${rootId}`;

interface CachedAddresses {
  sol?: string | null;
  evm?: string | null;
  btc?: string | null;
}

/**
 * Clear the active-wallet pointer, but ONLY if it pointed at this account —
 * clearing it unconditionally would orphan another wallet's auto-unlock on the
 * next launch.
 */
async function clearActiveWalletPointer(rootId: string): Promise<void> {
  const activeRootId = await SeedStorage.getActiveWallet();
  if (activeRootId === rootId) {
    await phoneStorage.removeItem(ACTIVE_WALLET_KEY);
  }
}

/**
 * Clear the last-signed-in record when it names this account. Left behind, it
 * names an account no longer on the device, and the launch sweeps cannot tell
 * which accounts are here (`readAccountsOnDevice`): the device-key sweep stays
 * off exactly when a refused delete needs it.
 */
async function clearLastAccount(rootId: string): Promise<void> {
  const raw = await phoneStorage.getItem(LAST_ACCOUNT_KEY);
  if (raw === null) return;
  let named: unknown;
  try {
    named = (JSON.parse(raw) as { rootId?: unknown }).rootId;
  } catch {
    // Unreadable, it names no account — this one included. Left as it is, it
    // is readAccountsOnDevice's to refuse, not a step to fail on every retry.
    return;
  }
  if (named === rootId) await phoneStorage.removeItem(LAST_ACCOUNT_KEY);
}

const LAST_ACCOUNT_KEY = "@anchat:last_account";

/**
 * Drop this rootId's cached wallet addresses and the balance and NFT caches
 * keyed by those (now orphaned) addresses (the NFT caches since F18). Balances are keyed by ADDRESS, not by rootId,
 * so they are only reachable through the address cache — read it before
 * deleting it or they are stranded.
 */
async function clearAddressAndBalanceCaches(rootId: string): Promise<void> {
  const addressesKey = WALLET_ADDRESSES_KEY(rootId);
  try {
    const raw = await phoneStorage.getItem(addressesKey);
    if (raw) {
      const addrs = JSON.parse(raw) as CachedAddresses;
      const balanceKeys: string[] = [];
      if (addrs.sol) {
        balanceKeys.push(
          `@anchat:wallet-balance:v1:sol:${addrs.sol}`,
          nftCacheKey("solana", addrs.sol),
        );
      }
      if (addrs.evm) {
        balanceKeys.push(
          `@anchat:wallet-balance:v1:evm:${addrs.evm}`,
          `@anchat:wallet-balance:v1:base:${addrs.evm}`,
          nftCacheKey("ethereum", addrs.evm),
          nftCacheKey("base", addrs.evm),
        );
      }
      if (addrs.btc) balanceKeys.push(`@anchat:wallet-balance:v1:btc:${addrs.btc}`);
      if (balanceKeys.length > 0) await phoneStorage.multiRemove(balanceKeys);
    }
  } catch (err) {
    // A corrupt blob strands the balances — they are only reachable through
    // this index — but it must NOT strand the index itself. Throwing here left
    // the key behind forever, so with a retry attached the purge would re-run
    // on every foreground for the life of the install and never clear.
    // The orphaned balance keys hold no secret; the address index does.
    teardownLog.warn("teardown.address_cache_unreadable", {
      rootId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  await phoneStorage.removeItem(addressesKey);
}

/**
 * Remove the device key this account's sessions are bound to, named
 * by its Solana address — read from the address cache or the registry entry,
 * both deleted by later steps, which is why this runs before them. With no
 * address recorded the key is left to the launch sweep, which removes every
 * device key whose account is no longer on the device.
 */
async function forgetAccountDeviceKey(rootId: string, knownAddress?: string): Promise<void> {
  // An undone restore knows the address it signed in with and recorded none.
  let address: string | null = knownAddress ?? null;
  const raw = address ? null : await phoneStorage.getItem(WALLET_ADDRESSES_KEY(rootId));
  if (raw) address = (JSON.parse(raw) as CachedAddresses).sol ?? null;
  // This account's own entry, not the list: opening every account's names to find one address
  // costs a secure-element read per account.
  // MUTATION: the named list read here — an erase of one account opens every account's names.
  if (!address) address = await SeedStorage.readSolAddressOf(rootId);
  if (!address) {
    teardownLog.warn("teardown.device_key_left_to_sweep", { rootId });
    return;
  }
  await forgetDeviceKey(address);
}

/**
 * Erase everything on this device that belongs to `rootId`: the encryption seed
 * and mnemonic, the v2 wrap key and its rollback anchors, the session's device
 * key, the device-account
 * registry entry, the login picker's copy of its avatar, the SDK wallet data,
 * the active-wallet pointer if it pointed here, and the wallet address/balance
 * caches. Ordered most-sensitive-first;
 * see the module header.
 *
 * Other accounts on the device are untouched — every deletion is scoped by
 * rootId, which is what makes multi-account teardown safe.
 *
 * Does NOT clear persisted group keys; see the header for why, and call
 * `keyStore.clearPersisted()` yourself before any phone-store sweep.
 *
 * @throws after attempting EVERY step, if any of them failed — the message
 *   names the artifacts still on the device. Callers on a destructive path
 *   should log and continue, not abort.
 */
export async function purgeWalletArtifacts(rootId: string, knownAddress?: string): Promise<void> {
  const steps: { artifact: string; run: () => Promise<void> }[] = [
    {
      artifact: "seed+mnemonic",
      run: async () => {
        // clearSeed does not throw — it REPORTS which items it could not
        // delete, because several non-destructive callers rely on it being
        // best-effort. Silence is not proof, so a non-empty report becomes a
        // failure the loop below collects and names.
        const stillPresent = await SeedStorage.clearSeed(rootId);
        if (stillPresent.length > 0) {
          throw new Error(`SeedStorage could not delete: ${stillPresent.join(", ")}`);
        }
      },
    },
    {
      // Second, and above the SDK data, because of what it opens. The profile
      // directory that holds the sealed v2 material is deleted before this
      // runs — but that delete SELF-CATCHES (LocalDb.deleteAccountProfileDirectory
      // logs and continues), so "the ciphertext is gone anyway" is an
      // assumption, not a guarantee. If the file survived, this key is what
      // turns it back into the device identity, the prekey private halves and
      // every ratchet session on the device.
      //
      // It is also the reason a Forget followed by a re-signup on the same
      // rootId is safe: `getWrapKey` mints a new key instead of resurrecting
      // the old one for rows that are no longer there.
      artifact: "v2-wrap-key",
      run: () => destroyWrapKey(rootId),
    },
    {
      // The rollback guard's anchors, which deliberately outlive the database — so they
      // have to be deleted deliberately too. Left behind, they would refuse
      // the first send of whatever account next holds this rootId: a fresh
      // session starts at zero, the stale mark stands above it, and `encrypt`
      // reads that as a rollback. The guard's own storage is the one piece of
      // this wipe that fails toward UNAVAILABILITY rather than exposure.
      artifact: "v2-send-highwater-anchors",
      run: () => destroySendHighwaters(rootId),
    },
    // Before the registry entry and the address cache: they are where its
    // address is read from. A session that cannot refresh is the point.
    { artifact: "device-key", run: () => forgetAccountDeviceKey(rootId, knownAddress) },
    { artifact: "device-account", run: () => SeedStorage.removeDeviceAccount(rootId) },
    // The picture the login picker drew for it: a decrypted avatar,
    // kept by root id so that this and only this step finds it. After the
    // registry entry, which `mirrorOwnAvatar` re-reads before it writes, so a
    // copy in the making does not outlive the account it was made for.
    { artifact: "picker-avatar", run: () => erasePickerAvatar(rootId) },
    {
      // The history key: what seals the bodies, the attachment
      // keys and the media this device keeps, the seed and the account's names.
      // Destroyed for the wrap key's reason: a file that survived its directory's
      // delete opens with nothing. AFTER the steps that read the account's names
      // (the device key's address, the registry entry, the picker's copy), which
      // open under it. Works while the device is locked (a removal can land then).
      artifact: "v2-history-key",
      run: async () => {
        forgetHistoryVault(rootId);
        await nativeHistoryKeySource.delete(rootId);
      },
    },
    // The key the device is asked its unlock state with (Android): it seals nothing, and an
    // erase (a duress Vanish among them) leaves no key of the app's behind. Made again by the
    // next probe that needs it.
    { artifact: "unlock-probe-key", run: () => deleteUnlockProbeKey() },
    { artifact: "sdk-wallet-data", run: () => PrefixedWalletStorage.clearForRootId(rootId) },
    { artifact: "active-wallet-pointer", run: () => clearActiveWalletPointer(rootId) },
    { artifact: "last-account", run: () => clearLastAccount(rootId) },
    { artifact: "address-balance-caches", run: () => clearAddressAndBalanceCaches(rootId) },
    // This account's sends in flight (the wallet's pending-transaction list).
    // Forgotten in the store too: a lookup still in flight must not write it back.
    { artifact: "pending-txs", run: () => pendingTxStore.forget(rootId) },
    // The trial welcome it has not seen, its "told" mark and the
    // store free-trial welcome's "seen" mark: kept by a sign-out, so removed
    // here by rootId with the account.
    { artifact: "trial-welcome", run: () => eraseWelcomeKeys(rootId, phoneStorage) },
    // Its "Set up your phone" mark: kept by a sign-out, so removed here by rootId
    // with the account — a re-import of the same seed is asked again.
    { artifact: "perm-setup-mark", run: () => erasePermissionsSetupMark(rootId) },
    // A duress Vanish still waiting for a connection belongs to this account,
    // and goes with it: the sweeps spare the key (so a plain logout cannot drop
    // it), which is exactly why it has to be removed here, by rootId — a
    // re-import of the same seed must not inherit it.
    { artifact: "pending-vanish", run: () => disarmPendingVanish(rootId) },
    // Last: the rows the steps above removed leave the phone store's log too, so no earlier
    // image of them stays on the phone.
    { artifact: "phone-store-log", run: () => phoneStorage.compact() },
  ];

  const survived: string[] = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (err) {
      survived.push(step.artifact);
      teardownLog.error("teardown.wallet_artifact_step_failed", err, {
        artifact: step.artifact,
      });
    }
  }

  if (survived.length > 0) {
    throw new Error(
      `wallet artifacts still on device for rootId ${rootId}: ${survived.join(", ")}`,
    );
  }

  // MUTATION: unlisted before the erase finished — what a failed step left can never be found.
  try {
    await SeedStorage.forgetDeviceRoot(rootId);
  } catch (err) {
    teardownLog.error("teardown.wallet_artifact_step_failed", err, { artifact: "device-root" });
    throw new Error(`wallet artifacts still on device for rootId ${rootId}: device-root`);
  }

  // Say it went — in a development build (teardownLog). Without a line
  // here the whole operation is silent on success, so a device log cannot tell
  // you whether a teardown actually reached it — which is exactly how a bug
  // (vanish never clearing group keys) stayed invisible for months.
  teardownLog.info("teardown.wallet_artifacts_purged", { rootId });
}

/**
 * The two entry points the app uses: `purgeWalletArtifacts`, bound to the retry
 * policy in `purgeRetry`. The policy lives there so it can be tested with an
 * injected failure — the Keychain refusing a delete on a locked device is what
 * this exists for, and it cannot be produced on a device on demand.
 */
export function purgeWalletArtifactsDurable(rootId: string, now: number): Promise<void> {
  return runDurablePurge(rootId, now, purgeWalletArtifacts);
}

export function retryPendingPurges(): Promise<void> {
  return retryPending(purgeWalletArtifacts);
}

/**
 * Before an account is added to this device: pay the wipe its earlier Forget
 * left owed, if any. See `settlePendingPurge`.
 */
export function settleOwedPurgeBeforeAdd(rootId: string): Promise<void> {
  return settlePendingPurge(rootId, purgeWalletArtifacts);
}

/**
 * At launch: erase every ORPHAN root — a root listed on this phone (`listDeviceRoots`, the device
 * roots item beside the keys) that is no registered account (`readKnownRootIds`: listed with a
 * profile item, and the last account) and that no import running in this process is writing
 * (`isLiveImport`) — through the shared erase of a root (`eraseRootFromDevice`), seed or no
 * seed. What leaves one: an import whose sign-in never landed (a typed restore that met the
 * network and was left, a QR link left while its sign-in waited, a save cut between its keys), or
 * an erase cut short. Its owner holds the words, or the other phone that sends them again; nothing
 * is lost they do not hold elsewhere.
 *
 * The roots are listed BEFORE the registry is read, so an account registered while this runs is
 * never a candidate. Erases NOTHING when either read fails: "could not tell" is never "orphan". A
 * registered account is never touched. Logs `auth.orphan_seed_cleared {root}` for each, never a
 * secret.
 */
export async function sweepOrphanSeeds(
  readKnownRootIds: () => Promise<readonly string[]>,
  deps: {
    listRoots: () => Promise<readonly string[]>;
    isLive: (rootId: string) => boolean;
    purge: (rootId: string) => Promise<void>;
  } = {
    listRoots: () => SeedStorage.listDeviceRoots(),
    isLive: isLiveImport,
    purge: async rootId => (await import("./eraseRoot")).eraseRootFromDevice(rootId, Date.now()),
  },
): Promise<void> {
  let roots: readonly string[];
  let known: Set<string>;
  try {
    roots = await deps.listRoots();
    known = new Set(await readKnownRootIds());
  } catch (err) {
    logger.warn("auth.orphan_seed_sweep_unread", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  for (const root of roots) {
    if (known.has(root) || deps.isLive(root)) continue;
    try {
      await deps.purge(root);
      logger.info("auth.orphan_seed_cleared", { root });
    } catch (err) {
      logger.warn("auth.orphan_seed_not_cleared", {
        root,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
