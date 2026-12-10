/**
 * Keeps this device current on its account — only while a person
 * is here.
 *
 * WHAT "PRESENT" MEANS, AND WHY IT IS THE WHOLE POINT
 *
 * A device credential lapses when its phone goes unused: that is what makes a
 * phone forgotten in a drawer, sold without a wipe or stolen and not missed
 * stop being part of the account. A renewal that ran on any launch — a push,
 * a VoIP call, a silent background wake — would keep exactly those phones
 * alive. So the renewal runs only when all of these hold:
 *
 *   - signed in, and the app lock has resolved and either cannot gate on this
 *     phone or has been unlocked (the owner proved themselves, `canGate`);
 *   - the app is in the FOREGROUND, as the app lock's own source reports it
 *     (`lockAppStateSource` — React Native's AppState drops events on Android);
 *   - nothing covers it: not the lock, not the removed or admission screens,
 *     not a duress hold (`useAppLockActive`), and not a full-screen call — a
 *     VoIP push brings the app up behind the call surface with the lock held
 *     down, and that is a call, not a person opening the app.
 *
 * Mounted inside `BiometricAuthGate`, so the lock's own state is the one read.
 *
 * ON EVERY PRESENT STRETCH, AND AGAIN WHILE IT LASTS — NEVER MORE OFTEN THAN
 * EVERY TEN MINUTES. A maintenance pass usually builds nothing; when something
 * is due it builds one link. Switching apps back and forth must not re-read
 * the chain each time. And a phone kept open in someone's hand is in use:
 * passes ran only on the way INTO the foreground, so a phone that never left
 * it never renewed and lapsed while being used.
 */

import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { showAlert } from "@/shared/alert";

import { useBiometricAuth } from "./BiometricAuthContext";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import { isAppCovered, useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import {
  currentLockAppState,
  subscribeLockAppState,
} from "@/features/auth/appLock/lockAppStateSource";
import { useCallStore, selectCallSurfaceCoversApp } from "@/calling/state/callStore";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfraTick } from "@/presentation/hooks/useInfraReactivity";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { isDeviceLockWait } from "@/shared/keychain/keychainLock";

/** The least time between two passes in one process. */
const MIN_INTERVAL_MS = 10 * 60 * 1000;
/** How often a present stretch asks whether the interval has passed. */
const PRESENT_TICK_MS = 60 * 1000;

let inFlight: Promise<void> | null = null;
/** The unlock was heard while a pass ran: that pass, if it met the lock, runs again when it ends. */
let unlockedDuringPass = false;
/** The last pass met the lock: the next unlock runs it again, and only then does an unlock. */
let waitsForUnlock = false;
let lastRunFor: { userId: string; at: number } | null = null;

export function OwnDeviceMaintenance(): null {
  const { isAuthenticated: isUnlocked, isResolving, canGate } = useBiometricAuth();
  const { isAuthenticated: isSignedIn } = useAuthUser();
  const covered = useAppLockActive();
  const callCovers = useCallStore(state => selectCallSurfaceCoversApp(state, Platform.OS));
  // WHERE THE APP IS, FROM THE LOCK'S OWN SOURCE. React
  // Native's AppState drops events on Android (lockAppStateSource.ts): a lost
  // "background" left this reading foreground while the phone sat in a
  // drawer, and the tick below would have renewed it from a push wake — the
  // one thing a lapse exists to prevent. One source for the lock and for this,
  // so they can never disagree, nor arrive in two orders.
  const [foreground, setForeground] = useState(() => currentLockAppState() === "active");
  // The per-user infra arrives after the app is up, and is replaced on an
  // account switch: both effects run again when it does, or a short session
  // would never renew and the listeners would hang on a dead emitter.
  const infraTick = useInfraTick();
  // Bumped when a pass ends for an account that is no longer the signed-in
  // one: the new account's run of the effect returned on the old pass's
  // `inFlight`, and nothing else would run it again before the next foreground.
  const [accountMoved, setAccountMoved] = useState(0);
  // The phone's unlock, heard as its history key becoming readable: a pass that met the lock
  // (the seed opens only unlocked) runs again then, not a minute later. An unlock with no such
  // pass owed asks nothing.
  const [unlocked, setUnlocked] = useState(0);

  useEffect(() => subscribeLockAppState(next => setForeground(next === "active")), []);
  useEffect(
    () =>
      onHistoryVaultUnlocked(() => {
        if (inFlight) {
          unlockedDuringPass = true;
          return;
        }
        // MUTATION: asked at every unlock — a pass's checks at every return to the app.
        if (!waitsForUnlock) return;
        waitsForUnlock = false;
        setUnlocked(n => n + 1);
      }),
    [],
  );

  const present =
    isSignedIn && !isResolving && (!canGate || isUnlocked) && foreground && !covered && !callCovers;

  // While present, ask again every minute; the interval below decides whether
  // a pass is due, so passes stay at least ten minutes apart and at most a
  // minute past that.
  const [presentTick, setPresentTick] = useState(0);
  useEffect(() => {
    if (!present) return;
    const timer = setInterval(() => setPresentTick(n => n + 1), PRESENT_TICK_MS);
    return () => clearInterval(timer);
  }, [present]);

  useEffect(() => {
    if (!present || !tryGetLocalFirstInfra()) return;
    // Asked of the source itself, not of the last render: a tick can land in
    // the moment the app leaves, before the state above has caught up.
    if (currentLockAppState() !== "active") return;
    const { userId, rootId } = authStore.getState();
    if (!userId || !rootId) return;
    if (inFlight) return;
    if (lastRunFor?.userId === userId && Date.now() - lastRunFor.at < MIN_INTERVAL_MS) return;
    lastRunFor = { userId, at: Date.now() };
    inFlight = runMaintenance(userId, rootId)
      .catch(err => {
        // Reported, and allowed again at the next present stretch: nothing
        // here is lost — the next pass decides afresh from the head.
        lastRunFor = null;
        // The seed opens only unlocked: a pass that met the lock waits for the unlock,
        // which runs it again (`unlocked`). A state, not a failure.
        if (isDeviceLockWait(err)) {
          logger.info("ownDevice.maintenance_waits_unlock", { userId });
          waitsForUnlock = true;
          return;
        }
        logger.warn("ownDevice.maintenance_failed", {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        inFlight = null;
        if (authStore.getState().userId !== userId) setAccountMoved(n => n + 1);
        // The unlock's bump found this pass running and was dropped by it: asked again now
        // (a pass that went through is within its interval and runs nothing).
        if (unlockedDuringPass) {
          unlockedDuringPass = false;
          if (waitsForUnlock) {
            waitsForUnlock = false;
            setUnlocked(n => n + 1);
          }
        }
      });
  }, [present, presentTick, infraTick, accountMoved, unlocked]);

  // THE PRIMARY ROLE MOVED, AND NOT BY THIS PHONE: the one device
  // the account keeps when it goes unused is now another. Said like a device
  // added elsewhere — the owner is the one party not otherwise told.
  //
  // A RENEWAL OF THIS DEVICE LANDED: the lapse warnings move to its window.
  // Not left to the next present pass — a renewal can land on a background
  // launch, and the warnings must never point past the real lapse.
  useEffect(() => {
    if (!isSignedIn) return;
    const offs: Array<() => void> = [];
    let cancelled = false;
    void (async () => {
      const [
        { OWN_PRIMARY_MOVED, OWN_CREDENTIAL_RENEWED },
        { scheduleLapseWarnings },
        { LIFETIME_POLICY },
        { readDeviceInstallId },
        { describePrimaryMove },
        { recordedPrimaryDeviceId, presentedCredentialExpiry },
      ] = await Promise.all([
        import("@/core/use-cases/deviceIdentity/reviewOwnRoster"),
        import("@/features/settings/services/lapseWarnings"),
        import("@/config/credentialPolicy"),
        import("@/data/crypto/v2/deviceInstallId"),
        import("@/features/settings/services/ownDeviceText"),
        import("@/core/use-cases/deviceIdentity/ownDeviceFacts"),
      ]);
      const infra = tryGetLocalFirstInfra();
      if (cancelled || !infra) return;
      offs.push(
        infra.emitter.on(OWN_PRIMARY_MOVED, () => {
          // Which phone the role went to decides the words: it can be this
          // one. Read from the head this review recorded, never the payload.
          void (async () => {
            const userId = authStore.getState().userId;
            const [to, thisDeviceId] = await Promise.all([
              userId ? recordedPrimaryDeviceId(userId, { ownRoster: infra.ownRosterRepo }) : null,
              readDeviceInstallId(infra.devicePrekeySecretRepo),
            ]);
            const copy = describePrimaryMove(to, thisDeviceId);
            showAlert(copy.title, copy.body);
          })().catch(err =>
            logger.warn("ownDevice.primary_moved_read_failed", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
        infra.emitter.on(OWN_CREDENTIAL_RENEWED, () => {
          // The adopted credential, read where the review wrote it.
          // `nowMs` throws on a clock a day out: inside the same report.
          void (async () => {
            const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
            const expiresAt = deviceId
              ? await presentedCredentialExpiry(deviceId, {
                  ownCredential: infra.ownDeviceCredentialRepo,
                })
              : null;
            if (!expiresAt) {
              logger.error("ownDevice.renewed_without_credential", undefined, {});
              return;
            }
            await scheduleLapseWarnings(expiresAt, LIFETIME_POLICY, infra.serverClock.nowMs());
          })().catch(err =>
            logger.warn("ownDevice.lapse_warnings_failed", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }),
      );
    })();
    return () => {
      cancelled = true;
      for (const off of offs) off();
    };
  }, [isSignedIn, infraTick]);

  return null;
}

async function runMaintenance(userId: string, rootId: string): Promise<void> {
  const [
    { SeedStorage },
    { readDeviceInstallId },
    { getWrapKey, keychainDeliveryKeyStore },
    { maintainOwnDevice },
    { LIFETIME_POLICY },
    { scheduleLapseWarnings, cancelLapseWarnings },
  ] = await Promise.all([
    import("@/data/crypto/mnemonic/SeedStorage"),
    import("@/data/crypto/v2/deviceInstallId"),
    import("@/data/crypto/v2/secretStore"),
    import("@/core/use-cases/deviceIdentity/maintainOwnDevice"),
    import("@/config/credentialPolicy"),
    import("@/features/settings/services/lapseWarnings"),
  ]);
  const infra = tryGetLocalFirstInfra();
  if (!infra) throw new Error("maintenance: infra is not ready");
  // Asked for an account that is no longer the signed-in one: stop.
  if (authStore.getState().userId !== userId) return;
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  if (!deviceId) return; // not provisioned yet: the bootstrap owns that
  const seed = await SeedStorage.loadSeed(rootId);
  if (!seed) throw new Error("maintenance: no seed to sign with");
  // Asked again just before anything is signed: the reads above take time,
  // and the person may have left meanwhile — or left and come back into the
  // lock, which a foreground check alone would not see.
  if (currentLockAppState() !== "active" || isAppCovered()) {
    lastRunFor = null;
    return;
  }

  const wrapKey = await getWrapKey(rootId);
  const result = await maintainOwnDevice(
    {
      userId,
      deviceId,
      seed,
      wrapKey,
      nowIso: new Date().toISOString(),
      policy: LIFETIME_POLICY,
    },
    {
      db: infra.db,
      rpc: infra.rpc,
      outbox: infra.outboxRepo,
      ownRoster: infra.ownRosterRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      prekeySecrets: infra.devicePrekeySecretRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      sessions: infra.ratchetSessionRepo,
      rekeyOwed: infra.groupRekeyOwedRepo,
      joinRequests: infra.accountJoinRequestRepo,
      clock: infra.serverClock,
      conversations: infra.conversationRepo,
      deliveryKeys: keychainDeliveryKeyStore(rootId, wrapKey),
      profileCommitment: () => infra.profileRemovalCommitment(),
    },
  );
  if (result.kind === "not-current") {
    // Removed, displaced, or no longer listed: nothing to keep alive, and no
    // warning to keep it alive may stay scheduled. A refused or rolled-back
    // read says nothing about this device, and keeps them.
    if (
      result.roster === "revoked" ||
      result.roster === "displaced" ||
      result.roster === "missing"
    ) {
      await cancelLapseWarnings();
    }
    logger.info("ownDevice.maintenance_skipped", { userId, roster: result.roster });
    return;
  }
  // Nothing to warn about once lapsed: a companion has stopped for good, and a
  // primary awaiting its revive is past the date the warnings point at.
  const lapsedNow = result.outcome.kind === "lapsed" || result.outcome.kind === "awaiting-revive";
  const warnings = lapsedNow
    ? 0
    : await scheduleLapseWarnings(
        result.credentialExpiresAt,
        LIFETIME_POLICY,
        infra.serverClock.nowMs(),
      );
  logger.info("ownDevice.maintained", {
    userId,
    outcome: result.outcome.kind,
    rosterVersion: result.outcome.kind === "enqueued" ? result.outcome.rosterVersion : null,
    credentialExpiresAt: result.credentialExpiresAt,
    warningsScheduled: warnings,
  });
}
