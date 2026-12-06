/**
 * The admission screens' three flows — for a device that
 * is not yet a device of its account:
 *
 *   useGenesisWords     a new account: create the 6 recovery words, confirm
 *                       them, then genesis.
 *   useJoinProgress     a device joining with the seed: waits for an existing
 *                       device, shows the code once one answers.
 *   useRecoveryFlow     no device left: the recovery words start a 24 h
 *                       recovery that any device can cancel.
 *
 * Every flow ends the same way: the identity bootstrap runs again, its own
 * chain verification finds this device listed, and the standing turns to
 * member — which is what takes the admission screen away. No flow decides on
 * its own that the device is in.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { nativeArgon2id } from "@/infrastructure/crypto/nativeArgon2";
import {
  loadThisDeviceDeliveryKeys,
  loadThisDeviceSigning,
} from "@/infrastructure/crypto/thisDeviceSigning";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { RecoveryKeyPair } from "@/data/crypto/v2/recoveryVault";
import type { OwnDeviceAdmissionRow } from "@/data/repositories/OwnDeviceAdmissionRepository";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { hasRecoveryKey } from "@/data/crypto/v2/rosterChain";
import {
  confirmRecoveryVault,
  prepareRecoveryVault,
  proveRecoveryVault,
  skipRecoveryWords,
  type PreparedRecoveryVault,
} from "@/core/use-cases/deviceAdmission/genesis";
import { admissionInfraFor } from "@/core/use-cases/deviceAdmission/admissionAccount";
import {
  advanceJoin,
  requestJoin,
  type JoinProgress,
} from "@/core/use-cases/deviceAdmission/joinAsNewDevice";
import {
  advanceRecovery,
  startRecovery,
  unlockRecoveryKey,
  type RecoveryProgress,
} from "@/core/use-cases/deviceAdmission/recovery";
import { refreshOwnRoster } from "@/core/use-cases/deviceIdentity/refreshOwnRoster";
import { gatewayAdmission } from "@/infrastructure/auth/gatewayAdmission";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { thisDeviceLabel } from "@/data/crypto/v2/deviceLabel";
import { Platform } from "react-native";

const JOIN_POLL_MS = 3_000;
const RECOVERY_POLL_MS = 30_000;

/** Run the identity bootstrap again: the one place that decides this device is in. */
async function rerunBootstrap(): Promise<void> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) return;
  const { bootstrapDeviceIdentityV2 } = await import("@/data/crypto/v2/bootstrapDeviceIdentity");
  await bootstrapDeviceIdentityV2(userId, rootId);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The infra an admission action writes through, refused by name unless it is the account the
 * action acts for (`admissionInfraFor`). Every action that writes with a seed asks
 * through here, never through the open infra unchecked.
 */
function infraFor(userId: string) {
  return admissionInfraFor(getLocalFirstInfra(), userId);
}

// ---------------------------------------------------------------------------
// Genesis: the recovery words of a new account.
// ---------------------------------------------------------------------------

/** The words on screen, with `R` held until the confirm records it or the screen discards it. */
export type PreparedWords = PreparedRecoveryVault;

export function useGenesisWords(): {
  /** Draws R and the words and stores the vault UNCONFIRMED. Resolves when the server holds it. */
  prepare: () => Promise<PreparedWords>;
  /**
   * The user typed them back: the vault becomes final, what `R` derives is recorded, then
   * version 1 is published. A screen left before it calls `prepared.recoveryKey.discard()`.
   */
  confirm: (prepared: PreparedWords) => Promise<void>;
  /**
   * A confirmed vault this device has no record of (its data was lost
   * mid-signup): the words open it, which proves it, then version 1 follows.
   * Throws RecoveryWordsWrongError / RecoveryThrottledError like a recovery.
   */
  prove: (words: string[]) => Promise<void>;
  /**
   * No recovery words: final for the account. The genesis commits to no
   * recovery key; a new device joins only by an existing device's approval.
   */
  skip: () => Promise<void>;
} {
  const loadSeed = useCallback(async () => {
    const { userId, rootId } = authStore.getState();
    if (!userId || !rootId) throw new Error("no signed-in account");
    const seed = await SeedStorage.loadSeed(rootId);
    if (!seed) throw new Error("this device holds no seed for the account");
    return { userId, seed };
  }, []);

  const prepare = useCallback(async () => {
    const { userId, seed } = await loadSeed();
    const infra = infraFor(userId);
    return prepareRecoveryVault(
      { userId, seed, nowIso: new Date().toISOString() },
      {
        rpc: infra.rpc,
        kdf: nativeArgon2id,
        db: infra.db,
        admission: infra.ownDeviceAdmissionRepo,
      },
    );
  }, [loadSeed]);

  const prove = useCallback(
    async (words: string[]) => {
      const { userId, seed } = await loadSeed();
      const infra = infraFor(userId);
      await proveRecoveryVault(
        { userId, seed, words, nowIso: new Date().toISOString() },
        {
          rpc: infra.rpc,
          kdf: nativeArgon2id,
          db: infra.db,
          admission: infra.ownDeviceAdmissionRepo,
          groupKeys: infra.groupLog,
          profileEscrow: infra.profileEscrow,
        },
      );
      await rerunBootstrap();
    },
    [loadSeed],
  );

  const confirm = useCallback(async (prepared: PreparedWords) => {
    const { userId } = authStore.getState();
    if (!userId) throw new Error("no signed-in account");
    const infra = infraFor(userId);
    await confirmRecoveryVault(
      { prepared },
      { rpc: infra.rpc, groupKeys: infra.groupLog, profileEscrow: infra.profileEscrow },
    );
    // The bootstrap now finds a confirmed vault and publishes the genesis.
    await rerunBootstrap();
  }, []);

  const skip = useCallback(async () => {
    const { userId } = authStore.getState();
    if (!userId) throw new Error("no signed-in account");
    const infra = infraFor(userId);
    await skipRecoveryWords(
      { userId, nowIso: new Date().toISOString() },
      { db: infra.db, admission: infra.ownDeviceAdmissionRepo },
    );
    // The bootstrap now finds "no recovery key" recorded and publishes version 1.
    await rerunBootstrap();
  }, []);

  return { prepare, confirm, prove, skip };
}

// ---------------------------------------------------------------------------
// Join: waiting for an existing device.
// ---------------------------------------------------------------------------

/**
 * A join with no request on its way, as its row records it: not yet chosen
 * (nothing was sent, so nothing is polled), denied, nobody to ask
 * (its own outcome, never "expired"), withdrawn by a recovery this
 * device started (likewise), or nothing waiting.
 */
function settledJoinProgress(status: OwnDeviceAdmissionRow["status"]): JoinProgress {
  if (status === "choosing") return { kind: "choosing" };
  if (status === "denied") return { kind: "denied" };
  if (status === "no-approver") return { kind: "no-approver" };
  if (status === "withdrawn") return { kind: "withdrawn" };
  if (status === "recovery-pending") return { kind: "recovery-pending" };
  if (status === "device-limit") return { kind: "device-limit" };
  return { kind: "expired" };
}

export function useJoinProgress(admission: OwnDeviceAdmissionRow | null): {
  progress: JoinProgress | null;
  /**
   * The last thing that went wrong, AS IT WAS THROWN, for the screen to say.
   * Cleared on success. Never reduced to its message: the screen's
   * humanizer reads the refusal's code and reason, and a string has neither.
   */
  error: unknown;
  /** Ask the account's devices: the owner's choice, or again after an expiry or a refusal. */
  askAgain: () => Promise<void>;
} {
  const [progress, setProgress] = useState<JoinProgress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const active = admission?.path === "join" && admission.status === "requested";

  useEffect(() => {
    if (!active) {
      setProgress(admission?.path === "join" ? settledJoinProgress(admission.status) : null);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const signing = await loadThisDeviceSigning();
        const infra = infraFor(signing.userId);
        const next = await advanceJoin(
          { userId: signing.userId, cosigner: signing.cosigner, nowIso: new Date().toISOString() },
          {
            db: infra.db,
            rpc: infra.rpc,
            admission: infra.ownDeviceAdmissionRepo,
            wrapKey: signing.wrapKey,
            gateway: gatewayAdmission,
            sessionKey: infra.sessionKey,
          },
        );
        if (!live) return;
        setProgress(next);
        setError(null);
        // Approved: the bootstrap's review is what makes this device a member
        // (and takes this screen away). A review that fails is not an answer —
        // the loop keeps going until the standing moves.
        if (next.kind === "approved") await rerunBootstrap();
      } catch (err) {
        logger.warn("admission.join_poll_failed", { error: describe(err) });
        if (live) setError(err);
      }
      if (live) timer = setTimeout(() => void tick(), JOIN_POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [active, admission?.path, admission?.status]);

  const askAgain = useCallback(async () => {
    setError(null);
    try {
      const signing = await loadThisDeviceSigning();
      const infra = infraFor(signing.userId);
      await requestJoin(
        {
          userId: signing.userId,
          cosigner: signing.cosigner,
          displayName: thisDeviceLabel(),
          platform: Platform.OS,
          nowIso: new Date().toISOString(),
          deliveryKeys: await loadThisDeviceDeliveryKeys(signing, infra.serverClock.nowMs()),
        },
        {
          db: infra.db,
          rpc: infra.rpc,
          admission: infra.ownDeviceAdmissionRepo,
          wrapKey: signing.wrapKey,
          sessionKey: infra.sessionKey,
        },
      );
    } catch (err) {
      setError(err);
      throw err;
    }
  }, []);

  return { progress, error, askAgain };
}

// ---------------------------------------------------------------------------
// Recovery: no device left.
// ---------------------------------------------------------------------------

export interface RecoverableDevice {
  deviceId: string;
  name: string;
  joinedAt: string | null;
}

export function useRecoveryFlow(admission: OwnDeviceAdmissionRow | null): {
  /** The account's devices, for the "keep these" choice. Every other one is removed. */
  loadDevices: () => Promise<RecoverableDevice[]>;
  /** Words + seed → the recovery key, held in memory until `start` uses it. */
  unlock: (words: string[]) => Promise<void>;
  unlocked: boolean;
  start: (keepDeviceIds: string[]) => Promise<void>;
  /**
   * Whether this account has recovery words at all — read from its
   * genesis, as this device verified the chain. One created without them can
   * be joined only by a device's approval.
   */
  hasRecoveryWords: () => Promise<boolean>;
  progress: RecoveryProgress | null;
  /** As thrown, never its message alone: see `useJoinProgress`. */
  error: unknown;
} {
  const keyRef = useRef<RecoveryKeyPair | null>(null);
  const [unlocked, setUnlocked] = useState(false);
  const [progress, setProgress] = useState<RecoveryProgress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const waiting = admission?.path === "recovery" && admission.status === "waiting";

  /**
   * The escrow's opening key was kept for a start the server has not taken (path
   * 5): if the person leaves the screen before it is, the key's purpose is gone with the screen.
   */
  const keptWithoutStartRef = useRef(false);

  // R lives in memory only, and only for as long as this screen does.
  useEffect(
    () => () => {
      keyRef.current?.secretKey.fill(0);
      keyRef.current?.seed.fill(0);
      keyRef.current = null;
      if (keptWithoutStartRef.current) {
        keptWithoutStartRef.current = false;
        getLocalFirstInfra()
          .profileEscrow.discardOpeningKey("start-not-taken")
          .catch(err =>
            logger.error(
              "profile.escrow_opening_key_delete_failed",
              err instanceof Error ? err : new Error(String(err)),
            ),
          );
      }
    },
    [],
  );

  const ownHead = useCallback(readOwnHead, []);

  const loadDevices = useCallback(async () => {
    const { head, names, joinedAt } = await ownHead();
    return head.roster.devices.map(d => ({
      deviceId: d.deviceId,
      name: names[d.deviceId] ?? "",
      joinedAt: joinedAt[d.deviceId] ?? null,
    }));
  }, [ownHead]);

  const unlock = useCallback(
    async (words: string[]) => {
      setError(null);
      const { signing, head } = await ownHead();
      const key = await unlockRecoveryKey(
        { seed: signing.seed, words, expectedRecoveryPub: head.roster.recoveryPub },
        { rpc: infraFor(signing.userId).rpc, kdf: nativeArgon2id },
      );
      // A second unlock replaces the first: the old R is dropped, not left behind.
      keyRef.current?.secretKey.fill(0);
      keyRef.current?.seed.fill(0);
      keyRef.current = key;
      setUnlocked(true);
    },
    [ownHead],
  );

  const start = useCallback(
    async (keepDeviceIds: string[]) => {
      const key = keyRef.current;
      if (!key) throw new Error("unlock the recovery key first");
      const { signing, head } = await ownHead();
      const infra = infraFor(signing.userId);
      // THE ESCROW'S OPENING KEY BEFORE THE START: while R is open,
      // the profile-root escrow key's private halves are kept in the Keychain and its record is
      // put. A failure here throws: the start is NOT sent, and R stays in memory for a retry —
      // a recovery that cannot restore the profile is the failure this change removes.
      await infra.profileEscrow.recoveryKeyOpen(key.seed, "recovery");
      keptWithoutStartRef.current = true;
      const nowIso = new Date().toISOString();
      // Signed in server time, measured by the chain read just above.
      const issuedAt = infra.serverClock.issuedAtNotBefore(
        head.roster.issuedAt,
        LIFETIME_POLICY.signedTimeQuantumMs,
      );
      await startRecovery(
        {
          userId: signing.userId,
          head,
          recoveryKey: key,
          cosigner: signing.cosigner,
          keepDeviceIds,
          nowIso,
          issuedAt,
          rosterExpiresAt: formatStrictTime(
            parseStrictTime(issuedAt) + LIFETIME_POLICY.rosterLifetimeMs,
          ),
          deliveryKeys: await loadThisDeviceDeliveryKeys(signing, infra.serverClock.nowMs()),
        },
        {
          db: infra.db,
          rpc: infra.rpc,
          admission: infra.ownDeviceAdmissionRepo,
          accountIdentity: deriveAccountIdentity(signing.seed),
          sessionKey: infra.sessionKey,
        },
      );
      // The server holds the recovery: the opening key waits for its completion (or its end).
      keptWithoutStartRef.current = false;
      // The way back's first moment: while R is open, the group log's publics
      // are recorded and its three private keys kept until this device is active.
      try {
        await infra.groupLog.recoveryKeyOpen(key.seed, "recovery");
      } catch (err) {
        // The recovery stands (the server holds it); what failed is said by name: the account
        // then has no group index until its next recovery.
        logger.error(
          "glog.recovery_keys_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
      } finally {
        // Dropped only once the server holds the recovery: a start that failed
        // in transit is retried with the same key, not with another unlock
        // against the 10-second throttle.
        key.secretKey.fill(0);
        key.seed.fill(0);
      }
      keyRef.current = null;
      setUnlocked(false);
    },
    [ownHead],
  );

  useEffect(() => {
    if (!waiting) {
      if (admission?.path === "recovery" && admission.status !== "waiting") {
        setProgress({
          kind:
            admission.status === "stale" ||
            admission.status === "device-limit" ||
            admission.status === "stopped"
              ? admission.status
              : "cancelled",
        });
        // A stop is a fact, not a failed check: the last poll's "no connection"
        // is not said under it.
        setError(null);
      }
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const { userId } = authStore.getState();
        if (!userId) return;
        const infra = infraFor(userId);
        const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
        if (!deviceId) return;
        const next = await advanceRecovery(
          // The server's time, as measured: a recovery due at the moment it
          // started (an account with no device) is judged on the
          // clock that dated it, not on a phone's that may run behind.
          {
            userId,
            deviceId,
            nowMs: infra.serverClock.nowMs(),
            nowIso: new Date().toISOString(),
          },
          {
            db: infra.db,
            rpc: infra.rpc,
            admission: infra.ownDeviceAdmissionRepo,
            gateway: gatewayAdmission,
            escrowOpeningKey: infra.profileEscrow,
          },
        );
        if (!live) return;
        setProgress(next);
        setError(null);
        // As for an approval: keep going until the review lists this device.
        if (next.kind === "completed") await rerunBootstrap();
      } catch (err) {
        logger.warn("admission.recovery_poll_failed", { error: describe(err) });
        if (live) setError(err);
      }
      if (live) timer = setTimeout(() => void tick(), RECOVERY_POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [waiting, admission?.path, admission?.status]);

  return {
    loadDevices,
    unlock,
    unlocked,
    start,
    hasRecoveryWords: accountHasRecoveryWords,
    progress,
    error,
  };
}

/** The account's head, as this device verifies the chain now. */
async function readOwnHead() {
  const signing = await loadThisDeviceSigning();
  const infra = infraFor(signing.userId);
  const accountPublicKey = deriveAccountIdentity(signing.seed).publicKey;
  const { head, names, joinedAt } = await refreshOwnRoster(
    { userId: signing.userId, deviceId: signing.deviceId, accountPublicKey },
    {
      rpc: infra.rpc,
      ownRoster: infra.ownRosterRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
    },
  );
  if (!head) throw new Error("this account has no roster to recover");
  return { signing, head, names, joinedAt };
}

/**
 * Whether this account has recovery words at all: its chain, as this
 * device verifies it, commits to a recovery key or to none. The recovery flow
 * asks it before asking for words, and the screen of a join nobody can approve asks it to say whether a recovery is a way in at all.
 */
export async function accountHasRecoveryWords(): Promise<boolean> {
  const { head } = await readOwnHead();
  return hasRecoveryKey(head.roster.recoveryPub);
}
