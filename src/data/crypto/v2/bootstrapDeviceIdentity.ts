/**
 * Boot hook that brings this device into protocol.
 *
 * NEVER THROWS. Sign-in works today and v2 is unfinished, so a v2 failure must
 * not be able to keep a user out of their account. Every path returns instead
 * of raising — but the outcome is always LOGGED, with the reason. A caught
 * failure that is reported is not the silent fallback the project forbids; a
 * caught failure that is discarded would be.
 *
 * This is the seam that turns everything else in B1 from code into behaviour.
 * Until it runs, the seven serverless functions have never seen a real
 * request.
 */

import { logger } from "@/infrastructure/logger";
import { getLocalFirstInfra, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { mintDeviceInstallId, readDeviceInstallId } from "./deviceInstallId";
import { Platform } from "react-native";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { AccountIdentityLockedError, loadAccountIdentity } from "./accountIdentityStore";
import type { AccountIdentityKeyPair } from "./accountIdentity";
import { HISTORY_UNLOCKED } from "./historyVault";
import { isDeviceLockWait } from "@/shared/keychain/keychainLock";
import { getWrapKey, keychainDeliveryKeyStore } from "./secretStore";
import { runRngHealthCheck } from "../rng/healthCheck";
import { ensureDeviceIdentity } from "@/core/use-cases/deviceIdentity/ensureDeviceIdentity";
import { reviewOwnRoster } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { getSelfAccountPublicKey, signOwnRenewal } from "./selfAccountIdentity";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import { SPK_POLICY } from "@/config/signedPrekeyPolicy";
import { thisDeviceLabel } from "./deviceLabel";
import { describeRefusal } from "@/infrastructure/auth/sessionKeyGate";
import { linkedDeviceIdFor, takeLinkedDeviceKeys } from "./linkedDeviceKeys";

/**
 * ONE PASS AT A TIME, AND A CALL DURING ONE GETS ANOTHER AFTER IT.
 *
 * The bootstrap runs at launch and again whenever an admission step lands —
 * the words confirmed, an approval, a recovery completed, our own genesis
 * reaching the server. Two passes at once would both find no signed prekey and
 * both publish one, and both draw a full batch of one-time keys. A caller that
 * arrives mid-pass asked because something changed after that pass began, so
 * it is answered by a pass that starts after it — never by the running one.
 */
let bootstrapInFlight: Promise<void> | null = null;
/**
 * The account the NEXT pass is for — the latest caller's, not the first's. A
 * sign-out and a sign-in during a pass leave the rerun asking for the account
 * that is signed in now; answering it with the previous one would bootstrap an
 * account against infra that is no longer its own.
 */
let bootstrapNext: { userId: string; rootId: string } | null = null;

export function bootstrapDeviceIdentityV2(userId: string, rootId: string): Promise<void> {
  bootstrapNext = { userId, rootId };
  if (bootstrapInFlight) return bootstrapInFlight;
  bootstrapInFlight = (async () => {
    try {
      while (bootstrapNext) {
        const account = bootstrapNext;
        bootstrapNext = null;
        await runBootstrap(account.userId, account.rootId);
      }
    } finally {
      bootstrapInFlight = null;
      bootstrapNext = null;
    }
  })();
  return bootstrapInFlight;
}

async function runBootstrap(userId: string, rootId: string): Promise<void> {
  if (authStore.getState().userId !== userId) {
    // Asked for an account that is no longer the signed-in one: the infra
    // below belongs to another account now.
    logger.info("cryptoV2.bootstrap_skipped", { reason: "account changed", userId });
    return;
  }
  try {
    // Fail-closed on entropy BEFORE any key is drawn. A device that
    // mints an identity from a broken RNG publishes it, signs rosters with it,
    // and every guarantee downstream is void.
    runRngHealthCheck();

    // The account identity, not the seed. The bootstrap runs when the
    // stack goes live, a locked background launch included, and it signs as the account
    // (a genesis, a credential, a roster change): the identity's secret opens only
    // unlocked, so a locked pass does nothing and runs again at the unlock. The locked
    // phone's own work (opening deposits, acking, refilling prekeys) is not this pass's.
    let accountIdentity: AccountIdentityKeyPair | null;
    try {
      accountIdentity = await loadAccountIdentity(rootId);
    } catch (err) {
      if (err instanceof AccountIdentityLockedError) {
        logger.info("cryptoV2.bootstrap_waits_unlock", { userId });
        rerunAtUnlock(userId, () => void bootstrapDeviceIdentityV2(userId, rootId));
        return;
      }
      throw err;
    }
    if (!accountIdentity) {
      logger.warn("cryptoV2.bootstrap_skipped", { reason: "no account identity", userId });
      return;
    }
    try {
      await bootstrapSigned(userId, rootId, accountIdentity);
    } finally {
      accountIdentity.secretKey.fill(0);
    }
  } catch (err) {
    // Any later step that met the lock (the seed, a key under the history key) waits for
    // the unlock the same way: a state, run again then, never a failure.
    if (isDeviceLockWait(err)) {
      logger.info("cryptoV2.bootstrap_waits_unlock", { userId });
      rerunAtUnlock(userId, () => void bootstrapDeviceIdentityV2(userId, rootId));
      return;
    }
    logger.warn("cryptoV2.bootstrap_threw", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The pass itself, with `I_acct` opened for it (zeroed by the caller when it ends). */
async function bootstrapSigned(
  userId: string,
  rootId: string,
  accountIdentity: AccountIdentityKeyPair,
): Promise<void> {
  const wrapKey = await getWrapKey(rootId);
  const infra = getLocalFirstInfra();
  // The id this device provisioned under, or a fresh one if it has not.
  // Minted here rather than derived from the handset: after a sign-out that
  // forgets the account, the key material is gone and what comes back is a
  // new device — see `deviceInstallId` for why claiming the old identifier
  // made a revoked device unable to ever rejoin its own account.
  //
  // A phone linked by QR provisions under the id its link drew and
  // the existing phone's code covered, with the keys drawn then (taken once,
  // by the pass that draws keys: `linkedDeviceKeys.ts`).
  const deviceId =
    (await readDeviceInstallId(infra.devicePrekeySecretRepo)) ??
    linkedDeviceIdFor(rootId) ??
    mintDeviceInstallId();

  const result = await ensureDeviceIdentity(
    {
      userId,
      deviceId,
      nowIso: new Date().toISOString(),
      policy: LIFETIME_POLICY,
      // "iPhone 13", "Pixel 8". Read here rather than deeper because this is
      // the only layer that knows it is running on a real device at all.
      deviceName: thisDeviceLabel(),
      platform: Platform.OS,
      predrawnKeys: () => takeLinkedDeviceKeys(rootId, deviceId),
    },
    {
      db: infra.db,
      prekeySecrets: infra.devicePrekeySecretRepo,
      signedPrekeyMarks: infra.signedPrekeyMarkRepo,
      spkPolicy: SPK_POLICY,
      ownRoster: infra.ownRosterRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      admission: infra.ownDeviceAdmissionRepo,
      listed: infra.ownDeviceListedRepo,
      handover: infra.ownHandoverRepo,
      joinRequests: infra.accountJoinRequestRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      rekeyOwed: infra.groupRekeyOwedRepo,
      sessions: infra.ratchetSessionRepo,
      outbox: infra.outboxRepo,
      accountIdentity,
      wrapKey,
      rpc: infra.rpc,
      clock: infra.serverClock,
      activeGroupIds: () => infra.conversationRepo.listActiveGroupIdsForUser(userId),
      sessionKey: infra.sessionKey,
      deliveryKeys: keychainDeliveryKeyStore(rootId, wrapKey),
    },
  );

  if (result.roster === "current") {
    // A device of its account now: the picker's "waiting" label for it, left
    // by a sign-out from the admission screen, is no longer true.
    // A failure is said; the next pass clears it again.
    try {
      await SeedStorage.setDeviceAccountWaiting(rootId, null);
    } catch (err) {
      logger.warn("cryptoV2.picker_waiting_not_cleared", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (result.sessionKey && result.sessionKey.kind !== "refuse") {
    // The session's gateway key held the pass up and its sign-in
    // did not land in it: the pass is owed again once one does.
    rerunOnNextSession(userId, rootId);
  }

  if (result.error) {
    // Reported, not swallowed. The user still gets into the app; we still
    // know exactly what failed.
    logger.warn("cryptoV2.bootstrap_failed", {
      userId,
      deviceId,
      roster: result.roster,
      admission: result.admission,
      // What the session's gateway key needs first, apart from
      // every other failure: a fresh key, a sign-in, or a key another device took.
      sessionKey: result.sessionKey ? describeRefusal(result.sessionKey) : null,
      error: result.error,
    });
    return;
  }

  logger.info("cryptoV2.bootstrap_ok", {
    userId,
    deviceId,
    keysCreated: result.keysCreated,
    // Set when this device is not listed: which way in it is on.
    admission: result.admission,
    // What the account's own roster says about this device. The most useful
    // field here when something is wrong: "revoked" and "missing" both look
    // identical from the outside — a device that publishes nothing — and
    // mean opposite things.
    roster: result.roster,
    // Loud on purpose. A device joining this account that this one did not
    // add is the single most serious thing this boot path can discover.
    unknownDevicesAdded: result.unknownDevicesAdded,
    renamed: result.renamed,
    batches: result.prekeyBatches.length,
    drawn: result.prekeyBatches.reduce((n, b) => n + b.drawn, 0),
    // The server's count apart from the local one; null = not asked.
    serverOneTimePrekeys: Object.fromEntries(
      (result.oneTimePrekeys?.pools ?? []).map(p => [p.pool, p.server]),
    ),
  });
}

/** A one-shot rerun at the unlock, armed on one stack for one account. */
interface UnlockRerun {
  infra: object;
  userId: string;
  off: () => void;
}

/**
 * Arm `run` on the stack's `HISTORY_UNLOCKED`, once however many passes met the lock. The
 * latch is per stack and account: one armed on a stack since torn down, or for another
 * account, is let go and this one armed, so the next account (or the rebuilt stack) gets its
 * rerun. No stack up (it went while the pass ran): nothing to arm, said by name — the next
 * stack's own start runs the pass. Never throws: it is called from a catch.
 */
function armAtUnlock(
  current: UnlockRerun | null,
  userId: string,
  what: string,
  run: () => void,
): UnlockRerun | null {
  const infra = tryGetLocalFirstInfra();
  if (current && current.infra === infra && current.userId === userId) return current;
  current?.off();
  if (!infra) {
    logger.info("cryptoV2.unlock_rerun_unarmed", { what, reason: "no_stack" });
    return null;
  }
  const armed: UnlockRerun = { infra, userId, off: () => undefined };
  const off = infra.emitter.on(HISTORY_UNLOCKED, () => {
    off();
    run();
  });
  armed.off = off;
  return armed;
}

/**
 * One more pass at the unlock: armed when a pass met the lock (the account identity's
 * secret opens only unlocked). One-shot, on the infra's `HISTORY_UNLOCKED`.
 */
let unlockRerun: UnlockRerun | null = null;

function rerunAtUnlock(userId: string, run: () => void): void {
  unlockRerun = armAtUnlock(unlockRerun, userId, "bootstrap", () => {
    unlockRerun = null;
    run();
  });
}

/**
 * One more pass once the session is renewed: armed when the session-key gate
 * held a pass up — a fresh key whose sign-in had not landed (a
 * locked wallet, no network). One-shot, and armed only after the pass that
 * needed it, so a pass's own sign-in never re-arms it: at most one pass per
 * renewal, never a loop of sign-ins.
 */
let rerunArmed = false;

function rerunOnNextSession(userId: string, rootId: string): void {
  if (rerunArmed) return;
  rerunArmed = true;
  void (async () => {
    const { getJwtSessionManager } = await import("@/infrastructure/auth");
    getJwtSessionManager().once("refresh_succeeded", () => {
      rerunArmed = false;
      void bootstrapDeviceIdentityV2(userId, rootId);
    });
  })().catch(err => {
    rerunArmed = false;
    logger.warn("cryptoV2.bootstrap_rerun_not_armed", {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Re-run the roster review because the account said its device set moved.
 *
 * The boot path already does this once. It cannot be the only time: the
 * account topic announces a roster change while the app is running, and the
 * unknown-device warning is worth least at the next launch and most now — a
 * device joining an account is exactly the thing whose owner should be asked
 * "was this you?" while they still remember whether it was.
 *
 * Deliberately NOT the whole bootstrap. Provisioning and prekey top-ups are
 * launch-time concerns with their own cost; what a roster change calls for is
 * the comparison, and nothing else.
 *
 * Reads the account's PUBLIC key rather than loading the seed. This runs on a
 * network event, and a path that touches the seed every time the roster moves
 * is a path that touches it far more often than it needs to.
 *
 * REJECTS when the review did not happen. It used to log and resolve, which
 * was harmless while its only caller was a warning — and wrong the moment a
 * caller acted on "the roster has been re-read": the sender-trust refresh
 * treats a finished review as evidence, and a review that silently failed
 * would have let it refuse our own new phone for good.
 */
let reviewInFlight: Promise<void> | null = null;
let reviewRerun = false;

export function reviewOwnRosterAfterChange(userId: string, rootId: string): Promise<void> {
  // ONE REVIEW PER CHANGE, NOT ONE PER TOPIC.
  //
  // A roster change is announced on every conversation the account shares with
  // a contact AND on its own account topic, so a device with three
  // conversations sees the same change arrive four times and asked the server
  // for the same roster four times — four round trips to answer one question,
  // multiplying with the number of conversations the account has.
  //
  // Joining the running review rather than skipping is what keeps it correct:
  // a caller still gets a promise that resolves only once the roster HAS been
  // re-read, so nothing observes a review that silently did not happen. The
  // read is idempotent, so the second arrival genuinely wants the same answer
  // the first is already fetching.
  //
  // AND A JOINER GETS A REVIEW THAT STARTED AFTER IT ASKED. The running one may
  // have fetched before the change the joiner is asking about — a new phone of
  // ours whose first message just arrived — and the sender-trust refresher
  // reads "a refresh finished" as "the roster was read after the sighting".
  // Answering it with the earlier fetch would misjudge our own new device. So
  // a join arms one more pass, exactly as the peer gate does.
  if (reviewInFlight) {
    reviewRerun = true;
    return reviewInFlight;
  }
  reviewInFlight = (async () => {
    try {
      do {
        reviewRerun = false;
        await runReview(userId, rootId);
      } while (reviewRerun);
    } finally {
      reviewInFlight = null;
      reviewRerun = false;
    }
  })();
  return reviewInFlight;
}

async function runReview(userId: string, rootId: string): Promise<void> {
  try {
    await reviewOnce(userId, rootId);
  } catch (err) {
    // Adopting a renewal is the account's signature (`signOwnRenewal`), which opens only
    // unlocked: the review did not happen (rejected, as every review that
    // did not happen is), and it runs again at the unlock.
    if (err instanceof AccountIdentityLockedError) {
      logger.info("cryptoV2.roster_review_waits_unlock", { userId });
      rerunReviewAtUnlock(userId, rootId);
    }
    throw err;
  }
}

let reviewUnlockRerun: UnlockRerun | null = null;

function rerunReviewAtUnlock(userId: string, rootId: string): void {
  reviewUnlockRerun = armAtUnlock(reviewUnlockRerun, userId, "roster_review", () => {
    reviewUnlockRerun = null;
    reviewOwnRosterAfterChange(userId, rootId).catch(err =>
      logger.warn("cryptoV2.roster_review_after_unlock_failed", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  });
}

async function reviewOnce(userId: string, rootId: string): Promise<void> {
  const infra = getLocalFirstInfra();
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  if (!deviceId) throw new Error("own roster review: this device was never provisioned");

  const accountPublicKey = await getSelfAccountPublicKey(rootId);
  if (!accountPublicKey) throw new Error("own roster review: no account key for this account");

  const { verdict, added } = await reviewOwnRoster(
    { userId, deviceId, accountPublicKey, nowIso: new Date().toISOString() },
    {
      db: infra.db,
      ownRoster: infra.ownRosterRepo,
      rpc: infra.rpc,
      sessions: infra.ratchetSessionRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
      signRenewal: fields => signOwnRenewal(rootId, fields),
      rekeyOwed: infra.groupRekeyOwedRepo,
      activeGroupIds: () => infra.conversationRepo.listActiveGroupIdsForUser(userId),
    },
  );

  // Only worth a line when it found something. A roster change this device
  // made itself is the common case and says nothing.
  if (added.length > 0 || verdict.kind === "revoked" || verdict.kind === "displaced") {
    logger.info("cryptoV2.roster_reviewed", {
      userId,
      deviceId,
      roster: verdict.kind,
      unknownDevicesAdded: added,
    });
  }
}
