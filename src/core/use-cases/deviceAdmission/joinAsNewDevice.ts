/**
 * The new device's half of a join (steps 1–2 and 5–6).
 *
 * D asks with a signed request that commits to `nonce_d`; an approver answers
 * with `nonce_a`; D reveals `nonce_d` and shows the 6-digit code both phones
 * derive. D never publishes a roster: it becomes a device only when its own
 * chain verification finds it listed (`ensureDeviceIdentity`).
 *
 * WHY THESE CALLS ARE NOT QUEUED
 *
 * While its request is open the server refuses this device everything but
 * these calls (`DEVICE_PENDING`), so its outbox is held (`standingHoldsWrites`).
 * Each step is also a question the waiting screen shows the answer to — "your
 * request is with your devices", "a device already has a request open" — which
 * an outbox row cannot answer. Durability is the admission row: it holds the
 * sealed `nonce_d` and the signed request, so a restart re-sends the same
 * request byte for byte and can still open the commit.
 *
 * NOTHING IS ASKED UNTIL THE OWNER CHOOSES. A phone signing in
 * with the seed records `choosing` and sends nothing: the request alerts every
 * device and spends a slot of the account's three a day, and an owner who means
 * to recover with the 6 words wants neither. The choice screen's "Approve from
 * another device" is what calls `requestJoin`.
 *
 * NO DEVICE TO ASK. When the account's head lists no device (its
 * only one was Forgotten, the last one removed), the server stores nothing and
 * answers `no_approver`. That is an answer, not a failure: the row records it
 * as its own status (`no-approver`) and the screen says nobody can approve this
 * phone and offers the recovery — never "expired", which says to ask again.
 *
 * THE ACCOUNT IS FULL. The server refuses a request when the head
 * already lists the most devices an account may hold (`DEVICE_LIMIT`):
 * nothing is stored and nothing spent. That too is an answer: recorded as
 * `device-limit`, final for this ask — the row leaves `requested`, so neither a
 * restart nor the waiting screen's loop sends the request again, and the screen
 * says the one sentence (ADM-015) with no "Ask again". It was an error the
 * screen kept as its message, and the device-limit test cannot read a string:
 * the phone said "Couldn't reach your other devices. Try again." instead.
 *
 * THE REQUEST CARRIES THE DELIVERY KEYS ITS CREDENTIAL COMMITS TO. The server
 * holds them with the request and the approval registers them with the
 * credential; a device approved without them would be served no delivery key,
 * and no sender could open a session to it. They are part of the stored
 * payload, so a restart re-sends them with the rest, byte for byte.
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { RpcClient } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import type {
  AdmissionStatus,
  OwnDeviceAdmissionRepository,
  OwnDeviceAdmissionRow,
} from "@/data/repositories/OwnDeviceAdmissionRepository";
import { credentialHash } from "@/data/crypto/v2/roster";
import { type DeliveryKeyPair, requireDeliveryKeysMatch } from "@/data/crypto/v2/deliveryKey";
import {
  drawJoinNonce,
  joinCode,
  joinCommit,
  joinRequestBytes,
  signAsDevice,
} from "@/data/crypto/v2/joinProtocol";
import { openJoinNonce, sealJoinNonce } from "@/data/crypto/v2/secretStore";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { ThisDeviceCosigner } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import type { GatewayAdmission } from "@/infrastructure/auth/gatewayAdmissionState";
import { describeRefusal, type SessionKeyGate } from "@/infrastructure/auth/sessionKeyGate";
import { isDeviceLimit } from "@/shared/deviceLimit";
import type { SessionBindingProofWire } from "@/infrastructure/auth/sessionKeyBinding";

interface JoinRequestPayload {
  device_id: string;
  credential: string;
  platform: string;
  display_name: string;
  commit: string;
  created_at: string;
  request_sig: string;
  /** The delivery key the credential commits to, standard base64. */
  delivery_x25519_pub: string;
  delivery_mlkem_pub: string;
}

interface RequestJoinInput {
  userId: string;
  cosigner: ThisDeviceCosigner;
  /** "iPhone 15", "Pixel 8" — what the approver is shown. Not signed. */
  displayName: string;
  platform: string;
  nowIso: string;
  /**
   * The delivery key this device's credential commits to: its public
   * halves travel with the request, for the approval to register beside the
   * credential.
   */
  deliveryKeys: Pick<DeliveryKeyPair, "x25519Pub" | "mlkemPub">;
}

interface RequestJoinDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  rpc: Pick<RpcClient, "invoke">;
  admission: Pick<OwnDeviceAdmissionRepository, "put" | "setStatus">;
  wrapKey: Uint8Array;
  /**
   * The server records the session a request comes through: it must be this
   * device's key's, and the request proves it is, by both keys:
   * the approval writes that proof as this device's binding.
   */
  sessionKey: Pick<SessionKeyGate, "proveBinding">;
}

/** The server's `details.reason` when the account's head lists no device. */
const NO_APPROVER = "no_approver";

/** The server's `details.reason` when this device's own recovery is open. */
export const RECOVERY_PENDING = "recovery_pending";

/**
 * What asking came to: with the account's devices, nobody to ask, this device's
 * recovery is the way in, or the account is full.
 */
export type JoinAsk = Extract<
  AdmissionStatus,
  "requested" | "no-approver" | "recovery-pending" | "device-limit"
>;

/**
 * Ask the account's devices to let this one in. The commit and the sealed
 * nonce are recorded BEFORE the request leaves: a request the server holds but
 * whose nonce this device lost could never be revealed, and would block every
 * new one until it expired.
 */
export async function requestJoin(
  input: RequestJoinInput,
  deps: RequestJoinDeps,
): Promise<JoinAsk> {
  const { cosigner } = input;
  // The keys the credential commits to, or nothing is sent: the server would
  // refuse them by name, and a request is a slot of the day's three.
  requireDeliveryKeysMatch(
    cosigner.credential.deliveryKeysHash,
    cosigner.credential.suite,
    input.deliveryKeys.x25519Pub,
    input.deliveryKeys.mlkemPub,
    "join request",
  );
  const nonceD = drawJoinNonce();
  const commit = joinCommit(input.userId, credentialHash(cosigner.credential), nonceD);
  const payload: JoinRequestPayload = {
    device_id: cosigner.deviceId,
    credential: toBase64(cosigner.credentialBytes),
    platform: input.platform,
    display_name: input.displayName,
    commit: toBase64(commit),
    created_at: input.nowIso,
    request_sig: toBase64(
      signAsDevice(
        joinRequestBytes({
          userId: input.userId,
          deviceId: cosigner.deviceId,
          credentialBytes: cosigner.credentialBytes,
          commit,
          createdAt: input.nowIso,
        }),
        cosigner.secretKey,
      ),
    ),
    delivery_x25519_pub: toBase64(input.deliveryKeys.x25519Pub),
    delivery_mlkem_pub: toBase64(input.deliveryKeys.mlkemPub),
  };
  const row: OwnDeviceAdmissionRow = {
    user_id: input.userId,
    device_id: cosigner.deviceId,
    path: "join",
    status: "requested",
    sealed_nonce_d: sealJoinNonce(nonceD, deps.wrapKey),
    commit_value: payload.commit,
    request_payload: JSON.stringify(payload),
    recovery_pub: null,
    expires_at_ms: null,
    execute_after_ms: null,
    created_at: input.nowIso,
    updated_at: input.nowIso,
  };
  await deps.db.runInTransaction(tx => deps.admission.put(row, tx));
  try {
    return await sendJoinRequest(input.userId, cosigner, payload, input.nowIso, deps);
  } catch (err) {
    // Refused outright (another request open, the daily quota spent, this
    // device already registered): nothing
    // is pending on the server, so nothing waits here either — the screen says
    // why and offers to ask again. A transport failure keeps the request: the
    // waiting screen re-sends it as it was.
    if (err instanceof RpcError && !err.retryable) {
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(input.userId, "join", "idle", input.nowIso, tx),
      );
    }
    throw err;
  }
}

async function sendJoinRequest(
  userId: string,
  cosigner: ThisDeviceCosigner,
  payload: JoinRequestPayload,
  nowIso: string,
  deps: Pick<RequestJoinDeps, "db" | "rpc" | "admission" | "sessionKey">,
): Promise<JoinAsk> {
  // The server records the session this request comes through (its `did`),
  // and the approval admits THAT session: it must run on the gateway key this
  // device took, never one another device used. Not a refusal of
  // the request: nothing was sent, and the waiting screen sends it again.
  //
  // The request also carries the proof, by this device's key AND the session's
  // own hardware key, that the session is this device's. Made at
  // each send, over the session the gate claims now, and never stored with
  // the signed payload: the request's own signature does not cover the
  // session, so without it a holder of these bytes could re-send them from a
  // session of its own once this one ran out, and the approval would admit
  // THAT session at the gateway.
  const bound = await deps.sessionKey.proveBinding(
    { userId, deviceId: payload.device_id },
    async message => signAsDevice(message, cosigner.secretKey),
  );
  if (!bound.ok) {
    throw new Error(`join request held: session key ${describeRefusal(bound.refusal)}`);
  }
  let res: { expires_at_ms: number };
  try {
    res = await deps.rpc.invoke<
      JoinRequestPayload & SessionBindingProofWire,
      { expires_at_ms: number }
    >("device.join-request", { ...payload, ...bound.proof });
  } catch (err) {
    if (isDeviceLimit(err)) {
      // The account is full: nothing was stored or spent, and asking
      // again is refused the same way until a device is removed. Recorded as
      // what it is, so nothing re-sends it.
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(userId, "join", "device-limit", nowIso, tx),
      );
      return "device-limit";
    }
    if (isRecoveryPending(err)) {
      // One phone, one way in: this device's recovery is open, so
      // the server took no request. Not a failure and not "idle": recorded as
      // what it is, for the screen to show the recovery it is already in.
      await deps.db.runInTransaction(tx =>
        deps.admission.setStatus(userId, "join", "recovery-pending", nowIso, tx),
      );
      return "recovery-pending";
    }
    if (!isNoApprover(err)) throw err;
    // Nothing is pending on the server, and nothing can be: recorded as what
    // it is, for the screen to offer the recovery.
    await deps.db.runInTransaction(tx =>
      deps.admission.setStatus(userId, "join", "no-approver", nowIso, tx),
    );
    return "no-approver";
  }
  await deps.db.runInTransaction(tx =>
    deps.admission.setStatus(userId, "join", "requested", nowIso, tx, {
      expiresAtMs: res.expires_at_ms,
    }),
  );
  return "requested";
}

/** The server's word that the account's head lists no device to approve. */
function isNoApprover(err: unknown): boolean {
  return err instanceof RpcError && err.code === "NOT_FOUND" && err.details?.reason === NO_APPROVER;
}

/** The server's word that this device's own recovery is open. */
function isRecoveryPending(err: unknown): boolean {
  return (
    err instanceof RpcError && err.code === "CONFLICT" && err.details?.reason === RECOVERY_PENDING
  );
}

/** Where a join stands, as the waiting screen shows it. */
export type JoinProgress =
  /**
   * Nothing was sent: the owner has not yet chosen between an
   * approval from another device and the recovery words. No request, no poll.
   */
  | { kind: "choosing" }
  /** With the account's devices; nobody has answered yet. */
  | { kind: "waiting"; expiresAtMs: number | null }
  /** An approver answered: show this code, and wait for the pick. */
  | { kind: "code"; code: string; expiresAtMs: number | null }
  /**
   * Approved — the roster lists this device AND the gateway holds its session
   * as a full one. Re-run the identity bootstrap.
   */
  | { kind: "approved" }
  | { kind: "denied" }
  | { kind: "expired" }
  /**
   * This device started a recovery after asking to join, and the server closed
   * the request: the recovery is the way in now. Never "expired".
   */
  | { kind: "withdrawn" }
  /**
   * The server took no request: this device's recovery is open.
   * The recovery is the way in; not an error, and not "expired".
   */
  | { kind: "recovery-pending" }
  /** The account's head lists no device: nobody can approve this phone. */
  | { kind: "no-approver" }
  /** The account already holds the most devices it may: nothing was asked. */
  | { kind: "device-limit" };

interface JoinStatusWire {
  status: "pending" | "approved" | "denied" | "expired" | "withdrawn";
  nonce_a: string | null;
  expires_at_ms: number;
  revealed: boolean;
}

/**
 * One step of the waiting screen's loop: ask where the request stands, reveal
 * `nonce_d` once an approver has answered, and derive the code to show.
 *
 * AN APPROVAL IS TWO ADMISSIONS. `device.join-status` answers
 * "approved" only once the gateway has admitted this session too (it asks the
 * gateway itself), but the access token held is still the restricted one: it
 * turns into a full one with a refresh. So "approved" is returned after
 * `gateway.becomeActive()` — a refresh, then a check that the gateway now holds
 * the session as a full one — and a refresh that left it pending throws, the
 * screen's loop asks again. Everything the device does next (the roster chain
 * review, the session binding, the sync) runs on a session that may do it.
 */
export async function advanceJoin(
  input: { userId: string; cosigner: ThisDeviceCosigner; nowIso: string },
  deps: RequestJoinDeps & {
    admission: Pick<OwnDeviceAdmissionRepository, "find">;
    gateway: GatewayAdmission;
  },
): Promise<JoinProgress> {
  const row = await deps.admission.find(input.userId, "fresh");
  if (!row || row.path !== "join") throw new Error("advanceJoin: this device has no join request");
  if (row.status === "choosing") return { kind: "choosing" };
  if (row.status === "denied") return { kind: "denied" };
  if (row.status === "no-approver") return { kind: "no-approver" };
  if (row.status === "withdrawn") return { kind: "withdrawn" };
  if (row.status === "recovery-pending") return { kind: "recovery-pending" };
  if (row.status === "device-limit") return { kind: "device-limit" };
  if (row.status === "expired" || row.status === "idle") return { kind: "expired" };
  if (!row.sealed_nonce_d || !row.request_payload) {
    throw new Error("advanceJoin: the join request lost its nonce or its signed payload");
  }

  let status: JoinStatusWire;
  try {
    status = await deps.rpc.invoke<{ device_id: string }, JoinStatusWire>("device.join-status", {
      device_id: input.cosigner.deviceId,
    });
  } catch (err) {
    if (!(err instanceof RpcError) || err.code !== "NOT_FOUND") throw err;
    // The request never reached the server (its answer was lost in transit).
    // Re-send it as it was: same commit, same signature.
    const asked = await sendJoinRequest(
      input.userId,
      input.cosigner,
      JSON.parse(row.request_payload) as JoinRequestPayload,
      input.nowIso,
      deps,
    );
    if (asked === "no-approver") return { kind: "no-approver" };
    if (asked === "recovery-pending") return { kind: "recovery-pending" };
    if (asked === "device-limit") return { kind: "device-limit" };
    return { kind: "waiting", expiresAtMs: row.expires_at_ms };
  }

  if (status.status === "approved") {
    await deps.gateway.becomeActive();
    return { kind: "approved" };
  }
  const answered = status.status;
  if (answered === "denied" || answered === "expired" || answered === "withdrawn") {
    await deps.db.runInTransaction(tx =>
      deps.admission.setStatus(input.userId, "join", answered, input.nowIso, tx),
    );
    if (answered === "withdrawn") {
      logger.info("admission.join_withdrawn", { deviceId: input.cosigner.deviceId });
    }
    return { kind: answered };
  }
  if (!status.nonce_a) return { kind: "waiting", expiresAtMs: status.expires_at_ms };

  const nonceD = openJoinNonce(row.sealed_nonce_d, deps.wrapKey);
  if (!status.revealed) {
    await deps.rpc.invoke("device.join-reveal", {
      device_id: input.cosigner.deviceId,
      nonce_d: toBase64(nonceD),
    });
  }
  return {
    kind: "code",
    code: joinCode(
      input.userId,
      credentialHash(input.cosigner.credential),
      nonceD,
      fromBase64(status.nonce_a),
    ),
    expiresAtMs: status.expires_at_ms,
  };
}
