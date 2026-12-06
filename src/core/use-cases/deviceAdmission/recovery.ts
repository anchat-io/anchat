/**
 * Recovery — when no device of the account is left to approve a new one
 * (steps 2–4).
 *
 *   1. `unlockRecoveryKey` — the words and the seed derive the verifier; the
 *      server returns the vault only for the right one, one attempt per 10 s,
 *      and counts every failure. There is NO lock: a lock is
 *      what a seed holder would use to keep the owner out for good.
 *   2. `startRecovery` — version N+1 adds this device and revokes the others
 *      the user did not keep, co-signed by R. The server holds it for 24 hours
 *      and alerts every device of the account; any of them may cancel it.
 *   3. `advanceRecovery` — the waiting screen's loop: completes it when due.
 *
 * R never leaves memory: it is unlocked, signs one link, and the caller drops
 * it once the server has taken that link (a start refused in transit is
 * retried with the same R, not with another unlock). A later recovery unlocks
 * it again.
 *
 * Like the join calls, these are interactive and not queued: the server
 * refuses this device everything else while it is not listed, and each step's
 * answer is what the screen shows. The admission row makes it survive a
 * restart.
 *
 * The start carries the delivery keys this device's credential commits to: the
 * server holds them with the recovery, and the completion registers them with
 * the credential, so the recovered device can be reached.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { OwnDeviceAdmissionRepository } from "@/data/repositories/OwnDeviceAdmissionRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { entryValidAt, rosterEntryFor, signRoster } from "@/data/crypto/v2/roster";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import {
  deriveRecoveryKeys,
  openRecoveryVault,
  recoveryKeyFromSeed,
  type Argon2idFn,
  type RecoveryKdfParams,
  type RecoveryKeyPair,
} from "@/data/crypto/v2/recoveryVault";
import { normalizeRecoveryWords } from "@/data/crypto/v2/recoveryWords";
import { recoveryCancelBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { signAsDevice } from "@/data/crypto/v2/joinProtocol";
import { type DeliveryKeyPair, requireDeliveryKeysMatch } from "@/data/crypto/v2/deliveryKey";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  rosterPayload,
  type ThisDeviceCosigner,
} from "@/core/use-cases/deviceIdentity/ownRosterChange";
import type { GatewayAdmission } from "@/infrastructure/auth/gatewayAdmissionState";
import { readRecoveryVaultStatus } from "./vaultStatus";
import { describeRefusal, type SessionKeyGate } from "@/infrastructure/auth/sessionKeyGate";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { isDeviceLimit } from "@/shared/deviceLimit";
import { RECOVERY_CANCEL_OP, recoveryCancelKey } from "./answerProgress";

/** The words did not open the vault. Counted and alerted on the server. */
export class RecoveryWordsWrongError extends Error {
  constructor() {
    super("those recovery words are not this account's");
    this.name = "RecoveryWordsWrongError";
  }
}

/** One attempt per 10 seconds per account. Not a lock: wait and try again. */
export class RecoveryThrottledError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("too many attempts — wait a few seconds");
    this.name = "RecoveryThrottledError";
  }
}

interface UnlockWire {
  vault: string;
  nonce: string;
  kdf_params: RecoveryKdfParams;
  recovery_pub: string;
}

/**
 * Words + seed → R. Refuses an R that is not the one the account's VERIFIED
 * chain commits to: a server returning some other vault would otherwise have
 * this device sign a recovery with a key no verifier accepts.
 */
export async function unlockRecoveryKey(
  input: {
    seed: Uint8Array;
    words: ReadonlyArray<string>;
    /**
     * The `R_pub` the account's VERIFIED chain commits to. Null only when there
     * is no chain yet (proving a vault before genesis): then the vault opening
     * under this seed and these words is itself the proof of its key.
     */
    expectedRecoveryPub: Uint8Array | null;
  },
  deps: { rpc: Pick<RpcClient, "invoke">; kdf: Argon2idFn },
): Promise<RecoveryKeyPair> {
  const status = await readRecoveryVaultStatus(deps);
  if (!status.confirmed || !status.kdfParams) {
    throw new Error("recovery: this account has no confirmed recovery vault");
  }
  const { vaultKey, verifier } = await deriveRecoveryKeys(
    input.seed,
    normalizeRecoveryWords(input.words),
    status.kdfParams,
    deps.kdf,
  );
  let res: UnlockWire;
  try {
    res = await deps.rpc.invoke<{ verifier: string }, UnlockWire>("recovery.unlock", {
      verifier: toBase64(verifier),
    });
  } catch (err) {
    vaultKey.fill(0);
    if (err instanceof RpcError && err.code === "RECOVERY_WORDS_WRONG") {
      throw new RecoveryWordsWrongError();
    }
    if (err instanceof RpcError && err.code === "RATE_LIMITED") {
      const retry = (err.details as { retry_after_ms?: number } | undefined)?.retry_after_ms;
      throw new RecoveryThrottledError(typeof retry === "number" ? retry : 10_000);
    }
    throw err;
  } finally {
    verifier.fill(0);
  }
  let seed: Uint8Array;
  try {
    seed = openRecoveryVault(
      { vault: fromBase64(res.vault), nonce: fromBase64(res.nonce) },
      vaultKey,
    );
  } finally {
    vaultKey.fill(0);
  }
  const key = recoveryKeyFromSeed(seed);
  if (
    !constantTimeEqual(key.publicKey, fromBase64(res.recovery_pub)) ||
    (input.expectedRecoveryPub !== null &&
      !constantTimeEqual(key.publicKey, input.expectedRecoveryPub))
  ) {
    key.seed.fill(0);
    key.secretKey.fill(0);
    throw new Error("recovery: the vault's key is not the one this account's roster commits to");
  }
  return key;
}

interface StartRecoveryInput {
  userId: string;
  head: RosterChainHead;
  recoveryKey: RecoveryKeyPair;
  /** This device, joining by recovery. */
  cosigner: ThisDeviceCosigner;
  /** Devices of the account the user chose to keep. Every other one is revoked. */
  keepDeviceIds: ReadonlyArray<string>;
  nowIso: string;
  /** When the recovery link is signed: server time. */
  issuedAt: string;
  rosterExpiresAt: string;
  /**
   * The delivery key this device's credential commits to: held by the
   * server with the recovery and registered beside the credential at its
   * completion.
   */
  deliveryKeys: Pick<DeliveryKeyPair, "x25519Pub" | "mlkemPub">;
}

interface StartRecoveryDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  rpc: Pick<RpcClient, "invoke">;
  admission: Pick<OwnDeviceAdmissionRepository, "put">;
  accountIdentity: AccountIdentityKeyPair;
  /**
   * The server records the session a recovery starts through: it must be this
   * device's key's, and the start proves it is, by both keys:
   * the completion writes that proof as this device's binding.
   */
  sessionKey: Pick<SessionKeyGate, "proveBinding">;
}

export async function startRecovery(
  input: StartRecoveryInput,
  deps: StartRecoveryDeps,
): Promise<{ executeAfterMs: number }> {
  const current = input.head.roster;
  const self = input.cosigner;
  if (input.head.revokedEver.has(self.deviceId)) {
    throw new Error("recovery: this device id was revoked and can never be active again");
  }
  // The keys the credential commits to, or nothing is sent: the server would
  // refuse them by name.
  requireDeliveryKeysMatch(
    self.credential.deliveryKeysHash,
    self.credential.suite,
    input.deliveryKeys.x25519Pub,
    input.deliveryKeys.mlkemPub,
    "recovery start",
  );
  // A device the owner keeps stays only while it is valid: every link lists
  // only devices valid at its `issued_at`, and a lapsed one is
  // revoked with the rest.
  const issued = parseStrictTime(input.issuedAt, "issued_at");
  // Refused for good by every verifier (`issued-before-previous`); callers
  // date with `issuedAtNotBefore`, which cannot produce one.
  if (issued < parseStrictTime(current.issuedAt, "issued_at")) {
    throw new Error(
      `recovery: issued_at ${input.issuedAt} is before the head's ${current.issuedAt}`,
    );
  }
  const keep = new Set(
    input.keepDeviceIds.filter(id =>
      current.devices.some(d => d.deviceId === id && entryValidAt(d, issued)),
    ),
  );
  // Every device the recovery removes commits to "unverified": a
  // pending session reads nothing during the 24 hours, so this device cannot know
  // the profile, and it commits to nothing it did not verify. The residual, stated in protocol
  // During a recovery a removed device colluding with a hostile gateway can steer which
  // published content the restore reads (name, bio, avatar — never messages).
  const link = signRoster(
    {
      suite: CURRENT_SUITE.id,
      userId: input.userId,
      rosterVersion: current.rosterVersion + 1,
      prevRosterHash: input.head.hash,
      recoveryPub: current.recoveryPub,
      issuedAt: input.issuedAt,
      // The device that recovers the account is its primary from now on.
      primaryDeviceId: self.deviceId,
      authorization: { kind: "recovery" },
      renewedCredential: null,
      devices: [
        ...current.devices.filter(d => keep.has(d.deviceId)),
        rosterEntryFor(self.credential),
      ],
      revoked: [
        ...current.revoked,
        ...current.devices
          .filter(d => !keep.has(d.deviceId))
          .map(d => ({
            deviceId: d.deviceId,
            revokedAt: input.issuedAt,
            profileAtRemoval: { state: "unverified" as const },
          })),
      ],
      expiresAt: input.rosterExpiresAt,
    },
    deps.accountIdentity,
    { secretKey: input.recoveryKey.secretKey },
  );
  // `recovery.start` records the session it came through, and the completion
  // admits that session's `did`: it must be the gateway key this device took. Nothing is sent otherwise; the screen asks again. The start
  // carries the proof, by this device's key and the session's own, that the
  // session is this device's: the completion binds it, so a device
  // recovered and removed before it ever bound is still ended at the gateway.
  const bound = await deps.sessionKey.proveBinding(
    { userId: input.userId, deviceId: self.deviceId },
    async message => signAsDevice(message, self.secretKey),
  );
  if (!bound.ok) {
    throw new Error(`recovery held: session key ${describeRefusal(bound.refusal)}`);
  }
  const res = await deps.rpc.invoke<Record<string, unknown>, { execute_after_ms: number }>(
    "recovery.start",
    {
      ...rosterPayload(link),
      credential: toBase64(self.credentialBytes),
      delivery_x25519_pub: toBase64(input.deliveryKeys.x25519Pub),
      delivery_mlkem_pub: toBase64(input.deliveryKeys.mlkemPub),
      ...bound.proof,
    },
  );
  await deps.db.runInTransaction(tx =>
    deps.admission.put(
      {
        user_id: input.userId,
        device_id: self.deviceId,
        path: "recovery",
        status: "waiting",
        sealed_nonce_d: null,
        commit_value: null,
        request_payload: null,
        recovery_pub: null,
        expires_at_ms: null,
        execute_after_ms: res.execute_after_ms,
        created_at: input.nowIso,
        updated_at: input.nowIso,
      },
      tx,
    ),
  );
  return { executeAfterMs: res.execute_after_ms };
}

interface RecoveryStatusWire {
  pending: {
    device_id: string;
    roster_version: number;
    pending_hash: string;
    execute_after_ms: number;
    cancelled: boolean;
    completed: boolean;
    /** Closed because the account's roster moved while it waited. */
    stale?: boolean;
  } | null;
}

async function readRecoveryStatus(deps: {
  rpc: Pick<RpcClient, "invoke">;
}): Promise<RecoveryStatusWire["pending"]> {
  const res = await deps.rpc.invoke<Record<string, never>, RecoveryStatusWire>(
    "recovery.status",
    {},
  );
  return res.pending;
}

export type RecoveryProgress =
  | { kind: "waiting"; executeAfterMs: number }
  /**
   * Stored: this device is listed, and (when it was this device's recovery that
   * completed) the gateway holds its session as a full one. Re-run the
   * identity bootstrap.
   */
  | { kind: "completed" }
  /** A device of the account refused it. */
  | { kind: "cancelled" }
  /** The account's roster moved while it waited; it no longer extends the head. */
  | { kind: "stale" }
  /**
   * The account filled while it waited (other devices were approved meanwhile):
   * `recovery.complete` refused it as `DEVICE_LIMIT` and closed it.
   * Its own outcome, never "stale", and never an error the screen keeps.
   */
  | { kind: "device-limit" }
  /**
   * The gateway refused this device's session as revoked while its recovery was open: `recovery.cancel` denies the recovering session, so the server's own status can
   * no longer be read with it. Final for this device: it cannot sign in again, so nothing is
   * started again from it; the way on is removing the account from this phone.
   */
  | { kind: "stopped" };

/**
 * One step of the waiting screen's loop. A recovery that completes is two
 * admissions, as an approval is: the roster lists this device, and
 * the gateway — which held its session restricted, the account having no
 * device left to approve it — admits that session when `recovery.complete`
 * (or the `recovery.status` poll that sees it completed) asks it to, with no
 * operator. The access token held is still the restricted one, so "completed"
 * is returned after `gateway.becomeActive()`: a refresh, then a check that the
 * gateway holds the session as a full one. Only OUR OWN completed recovery
 * waits for that; "nothing of ours is pending" is the bootstrap's to judge.
 */
export async function advanceRecovery(
  input: { userId: string; deviceId: string; nowMs: number; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    rpc: Pick<RpcClient, "invoke">;
    admission: Pick<OwnDeviceAdmissionRepository, "setStatus">;
    gateway: GatewayAdmission;
    /**
     * The profile escrow's opening key this device kept at the start: a
     * recovery that ends without this device — cancelled, stale, device-limit — deletes it, in
     * the step that records the ending.
     */
    escrowOpeningKey: { discardOpeningKey(why: string): Promise<void> };
  },
): Promise<RecoveryProgress> {
  const mark = async (status: "cancelled" | "stale" | "device-limit") => {
    await deps.db.runInTransaction(tx =>
      deps.admission.setStatus(input.userId, "recovery", status, input.nowIso, tx),
    );
    // After the record: a crash between the two leaves a key the 30-day bound deletes.
    await deps.escrowOpeningKey.discardOpeningKey(`recovery-${status}`);
  };
  const pending = await readRecoveryStatus(deps);
  if (!pending || pending.device_id !== input.deviceId) {
    // Nothing of ours is pending: another recovery replaced it (a completed one
    // stays on file, completed — `recovery.complete` never clears its row), or
    // the account is gone. The bootstrap's review is what tells which. The
    // escrow's opening key was this recovery's: its purpose ended.
    await deps.escrowOpeningKey.discardOpeningKey("recovery-replaced");
    return { kind: "completed" };
  }
  if (pending.completed) {
    await deps.gateway.becomeActive();
    return { kind: "completed" };
  }
  if (pending.stale) {
    await mark("stale");
    return { kind: "stale" };
  }
  if (pending.cancelled) {
    await mark("cancelled");
    return { kind: "cancelled" };
  }
  if (input.nowMs < pending.execute_after_ms) {
    return { kind: "waiting", executeAfterMs: pending.execute_after_ms };
  }
  try {
    await deps.rpc.invoke("recovery.complete", {});
  } catch (err) {
    if (isDeviceLimit(err)) {
      // Closed by the server in the same answer: recorded, so the
      // screen says the account is full rather than "couldn't check".
      await mark("device-limit");
      return { kind: "device-limit" };
    }
    if (!(err instanceof RpcError) || err.code !== "CONFLICT") throw err;
    const reason = err.message;
    if (reason.includes("recovery_not_due")) {
      // Our clock ran ahead of the server's; the server's is the one that counts.
      return { kind: "waiting", executeAfterMs: pending.execute_after_ms };
    }
    if (reason.includes("recovery_cancelled")) {
      await mark("cancelled");
      return { kind: "cancelled" };
    }
    if (reason.includes("recovery_stale")) {
      await mark("stale");
      return { kind: "stale" };
    }
    throw err;
  }
  await deps.gateway.becomeActive();
  return { kind: "completed" };
}

/**
 * The gateway refused this device as revoked while it was on the recovery path: the
 * recovery ended without it — `recovery.cancel` denies the recovering session — and the phone
 * learns it from that refusal, the one answer a denied session still gets. Recorded as its own
 * status (`stopped`), never "cancelled" (the server's word, which this phone could not read) and
 * never left to the poll, which can only fail to connect ("no connection", ADM-009) for ever.
 * The escrow's opening key goes with it, as for any recovery that ended without this device.
 */
export async function recordRecoveryStopped(
  input: { userId: string; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    admission: Pick<OwnDeviceAdmissionRepository, "setStatus">;
    escrowOpeningKey: { discardOpeningKey(why: string): Promise<void> };
  },
): Promise<void> {
  await deps.db.runInTransaction(tx =>
    deps.admission.setStatus(input.userId, "recovery", "stopped", input.nowIso, tx),
  );
  await deps.escrowOpeningKey.discardOpeningKey("recovery-stopped");
}

/**
 * Refuse a pending recovery from a device of the account.
 * Signed by this device's `I_dev` over the exact pending roster — R cannot do
 * this, and neither can the seed. Queued: it must land even if this phone goes
 * offline right after the owner tapped it.
 *
 * Resolves with the version the recovery's link extends (`baseVersion`): the
 * cancel is the server's to keep, and that link — R's and I_acct's signatures
 * over a roster that extends the head — stays acceptable to every verifier for
 * as long as the head stays there. The caller moves the head past it
 * (`supersede-recovery`). And with the row it queued (`outboxId`):
 * QUEUED IS NOT CANCELLED. The server can refuse a cancel for good —
 * the recovery completed first, this phone lapsed or was removed — so the alert
 * says "cancelled" only once that row has landed (`answerProgress.ts`).
 */
export async function cancelRecovery(
  input: { userId: string; cosigner: ThisDeviceCosigner; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    rpc: Pick<RpcClient, "invoke">;
    outbox: Pick<OutboxRepository, "enqueue" | "clearRefused">;
  },
): Promise<{ baseVersion: number; outboxId: string }> {
  const pending = await readRecoveryStatus(deps);
  if (!pending || pending.cancelled || pending.completed) {
    throw new Error("cancelRecovery: there is no pending recovery to cancel");
  }
  const sig = signAsDevice(
    recoveryCancelBytes({
      suite: input.cosigner.credential.suite,
      userId: input.userId,
      pendingRosterHash: fromBase64(pending.pending_hash),
      createdAt: input.nowIso,
    }),
    input.cosigner.secretKey,
  );
  // Keyed by the recovery as the alert names it, so the alert finds THIS row.
  // A refused cancel of the same recovery is cleared first: asking again is a
  // new answer, and the old refusal must not be read as this one's.
  const key = recoveryCancelKey(input.userId, pending.device_id, pending.execute_after_ms);
  const { outbox_id } = await deps.db.runInTransaction(async tx => {
    await deps.outbox.clearRefused(tx, RECOVERY_CANCEL_OP, key);
    return deps.outbox.enqueue(tx, {
      op: RECOVERY_CANCEL_OP,
      idempotency_key: key,
      payload: {
        approver_device_id: input.cosigner.deviceId,
        created_at: input.nowIso,
        sig: toBase64(sig),
      },
    });
  });
  return { baseVersion: pending.roster_version - 1, outboxId: outbox_id };
}
