/**
 * An existing device's half of a join (steps 2–4).
 *
 *   1. `challengeJoinRequest` — verify the request, PIN its credential and
 *      commit, then answer it with a fresh `nonce_a` recorded beside the pin:
 *      the code this device shows must come from the nonce IT chose, for the
 *      request IT checked — never from what the server serves afterwards.
 *   2. `prepareJoinConfirmation` — once the new device has revealed `nonce_d`,
 *      check EVERYTHING the server relayed, on this device: the credential is
 *      the account's, the request is signed by that credential's key, the
 *      revealed nonce opens the commit, and the challenge on record is ours.
 *      Only then derive the code and hide it among two decoys.
 *   3. The owner picks the code on the phone in their hand. The right pick
 *      approves (`approveJoinRequest`, a roster link co-signed by this device);
 *      a wrong pick denies (`denyJoinRequest`).
 *
 * Step-up authentication is the caller's: it runs right before the
 * approve or deny, never inside a use case.
 */

import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { DeviceLimitError } from "@/shared/deviceLimit";
import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import { RpcError } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { queueDeviceAdmissionHandOver } from "@/core/use-cases/archive/handOverArchiveKey";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import type {
  AccountJoinRequestRepository,
  AccountJoinRequestRow,
} from "@/data/repositories/AccountJoinRequestRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { verifyAccountIdentitySignature } from "@/data/crypto/v2/accountIdentity";
import { canonicalDeviceCredential, type RosterEntry } from "@/data/crypto/v2/canonical";
import { credentialHash, rosterEntryFor } from "@/data/crypto/v2/roster";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import {
  drawJoinNonce,
  joinChallengeBytes,
  joinCode,
  joinCodeChoices,
  joinCommitOpens,
  joinDenyBytes,
  joinRequestBytes,
  signAsDevice,
  verifyDeviceSignature,
} from "@/data/crypto/v2/joinProtocol";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  credentialDatedAhead,
  notBeforeListing,
  type LifetimePolicy,
} from "@/data/crypto/v2/rosterPolicy";
import type { ServerTime } from "@/infrastructure/time/ServerClock";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import { DEVICE_DENY_OP, denyKey } from "./answerProgress";
import {
  approvalStanding,
  buildNextLink,
  enqueueRosterOp,
  intentEntry,
  JoinDeviceListedUnderOtherKeyError,
  owePrunedRekeys,
  type ThisDeviceCosigner,
} from "@/core/use-cases/deviceIdentity/ownRosterChange";

export { JoinDeviceListedUnderOtherKeyError };

/** A request as `device.join-list` serves it. Every byte field base64. */
export interface JoinRequestWire {
  device_id: string;
  credential: string;
  request_sig: string;
  platform: string;
  display_name: string;
  commit: string;
  nonce_a: string | null;
  nonce_d: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  created_at: string;
  expires_at_ms: number;
}

async function fetchJoinRequests(deps: {
  rpc: Pick<RpcClient, "invoke">;
}): Promise<JoinRequestWire[]> {
  const res = await deps.rpc.invoke<Record<string, never>, { requests: JoinRequestWire[] }>(
    "device.join-list",
    {},
  );
  return res.requests;
}

type EndedStatus = "approved" | "denied" | "expired";

/**
 * The list with what the requests that ended within the last day became: ids and
 * statuses only. A withdrawn request is gone, as an expired one is.
 */
async function fetchJoinList(deps: { rpc: Pick<RpcClient, "invoke"> }): Promise<{
  requests: JoinRequestWire[];
  answered: Array<{ device_id: string; status: EndedStatus }>;
}> {
  const res = await deps.rpc.invoke<
    Record<string, never>,
    { requests: JoinRequestWire[]; answered?: Array<{ device_id: unknown; status: unknown }> }
  >("device.join-list", {});
  if (!Array.isArray(res.answered)) {
    throw new Error("device.join-list answered without `answered`: a server too old to send it");
  }
  const answered = res.answered.map(a => {
    if (typeof a.device_id !== "string" || typeof a.status !== "string") {
      throw new Error("device.join-list: an ended request without its id or status");
    }
    const status: EndedStatus =
      a.status === "approved" || a.status === "denied" ? a.status : "expired";
    return { device_id: a.device_id, status };
  });
  return { requests: res.requests, answered };
}

/**
 * Why a join request made now would be refused: another device's request
 * already holds the account (`join_pending`), or the account's requests of the last day reached
 * the limit (`join_quota`, with when the oldest leaves the day). The existing device asks before
 * it hands the phrase over a link, so a phone that cannot join never receives it.
 */
export type JoinAdmissionRefusal =
  | { reason: "link-join-pending"; retryAtMs: null }
  | { reason: "link-join-quota"; retryAtMs: number | null };

/**
 * Whether a join request could be stored now, as `device.join-list`'s `admission` says (the
 * count and the limit `device-join-request` refuses on). An answer without it, or with a field
 * of another shape, throws by name: an unknown state is never a pass.
 */
export async function joinAdmissionOf(deps: {
  rpc: Pick<RpcClient, "invoke">;
}): Promise<JoinAdmissionRefusal | null> {
  const res = await deps.rpc.invoke<Record<string, never>, { admission?: unknown }>(
    "device.join-list",
    {},
  );
  const a = res.admission as
    | {
        requests_today?: unknown;
        request_limit?: unknown;
        others_open?: unknown;
        next_slot_at_ms?: unknown;
      }
    | null
    | undefined;
  if (!a || typeof a !== "object") {
    throw new Error("device.join-list answered without `admission`: a server too old to send it");
  }
  if (
    typeof a.requests_today !== "number" ||
    typeof a.request_limit !== "number" ||
    typeof a.others_open !== "boolean" ||
    (a.next_slot_at_ms !== null && typeof a.next_slot_at_ms !== "number")
  ) {
    throw new Error("device.join-list: an `admission` of another shape");
  }
  if (a.others_open) return { reason: "link-join-pending", retryAtMs: null };
  if (a.requests_today >= a.request_limit) {
    return { reason: "link-join-quota", retryAtMs: a.next_slot_at_ms as number | null };
  }
  return null;
}

/**
 * Bring the local list in line with the server's: the drift net under the
 * account-topic events, run whenever the requests are looked at. A request the
 * server no longer lists as pending was answered or expired elsewhere.
 */
export async function reconcileJoinRequests(
  input: { userId: string; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    rpc: Pick<RpcClient, "invoke">;
    joinRequests: Pick<
      AccountJoinRequestRepository,
      "upsertRequested" | "expireAllExcept" | "listQueuedAnswers" | "settleUnheldAnswer"
    >;
    outbox: Pick<OutboxRepository, "unsettledOrParkedPayloads">;
  },
): Promise<void> {
  // The answers still on their way BEFORE the server is asked: an answer that
  // landed after this read is in the list the server serves next.
  const heldBefore = await deps.db.runInTransaction(tx =>
    answersOnTheirWay(input.userId, deps, tx),
  );
  const { requests: served, answered } = await fetchJoinList(deps);
  const pending = served.filter(r => r.status === "pending");
  await deps.db.runInTransaction(async tx => {
    // An answer of this device's with no row left to send it: it
    // landed and its `device.join_answered` was missed, or its row is gone. No
    // event will move it any more, so it takes the server's word now: what the
    // list says it is (approved, denied, expired, or still pending — put back
    // to answer), or expired when the list no longer has it. An answer still on
    // its way (now, or before the server was asked) is left to its row.
    const heldNow = await answersOnTheirWay(input.userId, deps, tx);
    for (const q of await deps.joinRequests.listQueuedAnswers(input.userId, tx)) {
      if (heldBefore.has(q.device_id) || heldNow.has(q.device_id)) continue;
      // The list's open requests, else what an ended one became (the server names a day of
      // them); a request it no longer names at all ended long ago: expired.
      // MUTATION: open requests only — an approve that landed settles "expired" here.
      const said =
        served.find(r => r.device_id === q.device_id)?.status ??
        answered.find(r => r.device_id === q.device_id)?.status ??
        "expired";
      await deps.joinRequests.settleUnheldAnswer(
        input.userId,
        q.device_id,
        q.status,
        said,
        input.nowIso,
        tx,
      );
    }
    for (const r of pending) {
      await deps.joinRequests.upsertRequested(
        {
          user_id: input.userId,
          device_id: r.device_id,
          display_name: r.display_name,
          platform: r.platform,
          expires_at_ms: r.expires_at_ms,
          created_at: r.created_at,
          revealed: r.nonce_d !== null,
        },
        true,
        tx,
      );
    }
    await deps.joinRequests.expireAllExcept(
      input.userId,
      pending.map(r => r.device_id),
      input.nowIso,
      tx,
    );
    tx.emit(joinRequestsTopic(input.userId));
  });
}

/** The devices whose approve or deny of this account's is still to be sent (PENDING, INFLIGHT, parked). */
async function answersOnTheirWay(
  userId: string,
  deps: { outbox: Pick<OutboxRepository, "unsettledOrParkedPayloads"> },
  tx: Tx,
): Promise<Set<string>> {
  const held = new Set<string>();
  for (const op of [DEVICE_APPROVE_OP, DEVICE_DENY_OP]) {
    for (const row of await deps.outbox.unsettledOrParkedPayloads(op, userId, tx)) {
      const deviceId = (JSON.parse(row.payload) as { device_id?: unknown }).device_id;
      if (typeof deviceId !== "string" || deviceId === "") {
        throw new Error(`answersOnTheirWay: ${op} row ${row.outbox_id} names no device`);
      }
      held.add(deviceId);
    }
  }
  return held;
}

/** The topic the request alert listens on. */
export function joinRequestsTopic(userId: string): string {
  return `join_requests_changed:${userId}`;
}

export class JoinRequestTakenError extends Error {
  constructor() {
    super("another of your devices is answering this request");
    this.name = "JoinRequestTakenError";
  }
}

/**
 * Answer the request with this device's `nonce_a`. Interactive rather than
 * queued: whether this device or another one is answering decides what the
 * screen shows next, and the new device's 10-minute window does not wait for
 * a flush. Re-running it after a restart re-sends the nonce already recorded.
 */
export async function challengeJoinRequest(
  input: {
    userId: string;
    deviceId: string;
    cosigner: ThisDeviceCosigner;
    accountPublicKey: Uint8Array;
    nowIso: string;
  },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    rpc: Pick<RpcClient, "invoke">;
    joinRequests: Pick<AccountJoinRequestRepository, "find" | "recordChallenge">;
  },
): Promise<void> {
  // VERIFY AND PIN FIRST. `nonce_a` answers ONE request: the credential and
  // commit checked here. Sent before they are pinned, it would answer
  // whatever the server serves later — and a server holding the seed, having
  // seen `nonce_a`, could grind a request of its own to the real phone's code.
  const [local, served] = await Promise.all([
    deps.joinRequests.find(input.userId, input.deviceId),
    fetchJoinRequests(deps),
  ]);
  if (!local) throw new Error(`challengeJoinRequest: no request from ${input.deviceId}`);
  const request = served.find(r => r.device_id === input.deviceId && r.status === "pending");
  if (!request) throw new JoinRequestGoneError();
  const verified = verifyJoinRequest(request, input.userId, input.accountPublicKey);
  if (verified.kind === "refused") throw new JoinRequestRefusedError(verified.reason);

  const credHashB64 = toBase64(verified.credHash);
  const commitB64 = request.commit;
  const samePin =
    local.nonce_a !== null &&
    local.pinned_cred_hash === credHashB64 &&
    local.pinned_commit === commitB64;
  // A nonce is never reused for a different request: a re-ask after expiry
  // under the same device id is a new commit, and the old nonce is one the
  // server has already seen.
  const nonceA = samePin && local.nonce_a ? fromBase64(local.nonce_a) : drawJoinNonce();
  if (!samePin) {
    await deps.db.runInTransaction(tx =>
      deps.joinRequests.recordChallenge(
        input.userId,
        input.deviceId,
        { nonceA: toBase64(nonceA), credHash: credHashB64, commit: commitB64 },
        input.nowIso,
        tx,
      ),
    );
  }
  try {
    await deps.rpc.invoke("device.join-challenge", {
      device_id: input.deviceId,
      nonce_a: toBase64(nonceA),
      approver_device_id: input.cosigner.deviceId,
      created_at: input.nowIso,
      sig: toBase64(
        signAsDevice(
          joinChallengeBytes({
            suite: input.cosigner.credential.suite,
            userId: input.userId,
            deviceId: input.deviceId,
            nonceA,
            createdAt: input.nowIso,
          }),
          input.cosigner.secretKey,
        ),
      ),
    });
  } catch (err) {
    if (err instanceof RpcError && err.code === "CONFLICT") {
      // Only "another nonce is already set" means another of our devices is
      // answering. Expired, answered, no longer pending: the request is gone.
      const reason = (err.details as { reason?: unknown } | undefined)?.reason ?? err.message;
      throw reason === "join_challenged" ? new JoinRequestTakenError() : new JoinRequestGoneError();
    }
    throw err;
  }
}

/** The request is no longer pending on the server: answered elsewhere, or expired. */
export class JoinRequestGoneError extends Error {
  constructor() {
    super("this request is no longer waiting for an answer");
    this.name = "JoinRequestGoneError";
  }
}

/** The request failed a check this device makes before answering it. */
export class JoinRequestRefusedError extends Error {
  constructor(readonly reason: JoinConfirmationRefusal) {
    super(`this request could not be verified (${reason})`);
    this.name = "JoinRequestRefusedError";
  }
}

/** Why a request cannot be confirmed. Each is a reason to deny, and says so. */
export type JoinConfirmationRefusal =
  | "not-this-account"
  | "credential-not-signed-by-account"
  | "request-signature-invalid"
  | "commit-does-not-open"
  | "challenge-not-ours"
  /** The served request is not the one this device pinned when it answered. */
  | "request-changed"
  /** Its credential is dated past server time: no honest phone minted it. */
  | "credential-dated-ahead"
  | "not-pending";

type JoinConfirmation =
  /** Not revealed yet: keep waiting. */
  | { kind: "waiting" }
  | {
      kind: "ready";
      /** Three codes in random order; exactly one is the new device's. */
      choices: string[];
      /** Kept by the caller to judge the pick; never displayed as "the" code. */
      code: string;
      deviceId: string;
      credHash: Uint8Array;
      /** What the roster lists the device under once approved. */
      entry: RosterEntry;
    }
  | { kind: "refused"; reason: JoinConfirmationRefusal };

export async function prepareJoinConfirmation(
  input: {
    userId: string;
    deviceId: string;
    accountPublicKey: Uint8Array;
    /** Server time and this build's signing step, to judge the credential's date. */
    clock: JudgeClock;
  },
  deps: {
    rpc: Pick<RpcClient, "invoke">;
    joinRequests: Pick<AccountJoinRequestRepository, "find">;
  },
): Promise<JoinConfirmation> {
  const [local, served] = await Promise.all([
    deps.joinRequests.find(input.userId, input.deviceId),
    fetchJoinRequests(deps),
  ]);
  const request = served.find(r => r.device_id === input.deviceId);
  if (!request || request.status !== "pending") return { kind: "refused", reason: "not-pending" };
  return judgeJoinRequest(request, local, input.userId, input.accountPublicKey, input.clock);
}

/** What the judge reads the time through: server time, and this build's signing step. */
interface JudgeClock {
  nowMs: number;
  quantumMs: number;
}

/**
 * The request's own signatures: the credential is this account's, and the
 * request is signed by that credential's key. Pure; exported for tests.
 */
export function verifyJoinRequest(
  request: JoinRequestWire,
  userId: string,
  accountPublicKey: Uint8Array,
):
  | { kind: "verified"; credHash: Uint8Array; entry: RosterEntry; commit: Uint8Array }
  | { kind: "refused"; reason: JoinConfirmationRefusal } {
  const credentialBytes = fromBase64(request.credential);
  const credential = decodeCredential(credentialBytes);
  if (credential.userId !== userId || credential.deviceId !== request.device_id) {
    return { kind: "refused", reason: "not-this-account" };
  }
  if (
    !verifyAccountIdentitySignature(
      canonicalDeviceCredential(credential),
      credential.accountSig,
      accountPublicKey,
    )
  ) {
    return { kind: "refused", reason: "credential-not-signed-by-account" };
  }
  const commit = fromBase64(request.commit);
  const requestBytes = joinRequestBytes({
    userId,
    deviceId: request.device_id,
    credentialBytes,
    commit,
    createdAt: request.created_at,
  });
  if (
    !verifyDeviceSignature(fromBase64(request.request_sig), requestBytes, credential.ed25519Pub)
  ) {
    return { kind: "refused", reason: "request-signature-invalid" };
  }
  return {
    kind: "verified",
    credHash: credentialHash(credential),
    entry: rosterEntryFor(credential),
    commit,
  };
}

/** Every check the approver makes before it shows a code. Pure; exported for tests. */
export function judgeJoinRequest(
  request: JoinRequestWire,
  local: Pick<AccountJoinRequestRow, "nonce_a" | "pinned_cred_hash" | "pinned_commit"> | null,
  userId: string,
  accountPublicKey: Uint8Array,
  clock: JudgeClock,
): JoinConfirmation {
  const verified = verifyJoinRequest(request, userId, accountPublicKey);
  if (verified.kind === "refused") return verified;
  const { credHash, entry, commit } = verified;
  if (credentialDatedAhead(entry.credExpiresAt, clock.nowMs, clock.quantumMs)) {
    return { kind: "refused", reason: "credential-dated-ahead" };
  }
  // The request must be the one this device answered: same credential, same
  // commit. A server that swapped either after seeing our nonce would be
  // choosing the code.
  if (
    !local?.pinned_cred_hash ||
    !local.pinned_commit ||
    !constantTimeEqual(fromBase64(local.pinned_cred_hash), credHash) ||
    !constantTimeEqual(fromBase64(local.pinned_commit), commit)
  ) {
    return { kind: "refused", reason: "request-changed" };
  }
  if (!request.nonce_d) return { kind: "waiting" };
  // The challenge on record must be the one THIS device sent: a server that
  // substituted its own nonce would be choosing the code.
  if (
    !local.nonce_a ||
    !request.nonce_a ||
    !constantTimeEqual(fromBase64(local.nonce_a), fromBase64(request.nonce_a))
  ) {
    return { kind: "refused", reason: "challenge-not-ours" };
  }
  const nonceD = fromBase64(request.nonce_d);
  if (!joinCommitOpens(commit, userId, credHash, nonceD)) {
    return { kind: "refused", reason: "commit-does-not-open" };
  }
  const code = joinCode(userId, credHash, nonceD, fromBase64(local.nonce_a));
  return {
    kind: "ready",
    choices: joinCodeChoices(code),
    code,
    deviceId: request.device_id,
    credHash,
    entry,
  };
}

/**
 * When an approval is signed: server time, never before the head
 * it extends and never before the credential it lists allows
 * (`notBeforeListing`).
 */
export function approvalIssuedAt(
  clock: Pick<ServerTime, "issuedAtNotBefore">,
  headIssuedAt: string,
  entry: RosterEntry,
  policy: LifetimePolicy,
): string {
  return clock.issuedAtNotBefore(
    notBeforeListing(headIssuedAt, entry.credExpiresAt),
    policy.signedTimeQuantumMs,
  );
}

interface ApproveJoinRequestInput {
  userId: string;
  deviceId: string;
  /** From `prepareJoinConfirmation` — the entry of the credential the new device committed to. */
  entry: RosterEntry;
  head: RosterChainHead;
  cosigner: ThisDeviceCosigner;
  nowIso: string;
  /** When the link is signed: server time. */
  issuedAt: string;
  rosterExpiresAt: string;
  /** The groups a device this link prunes must retire keys from. */
  groupsToRekey: readonly string[];
  /**
   * The profile as this device verified it: what a companion this link prunes commits to; null when the link prunes nobody (`removalsOf`).
   */
  profileAtRemoval: ProfileAtRemoval | null;
}

/**
 * Version N+1 = N ∪ {D}, co-signed by this device. Queued: it
 * is a roster write like any other, rebuilt on the new head if another of our
 * devices extended the chain first.
 *
 * QUEUED IS NOT APPROVED (as a deny). Until the row lands the server
 * lists the request as pending, and a request held as "approved" here was put
 * back to pending by the next reconcile against that list: the card the owner
 * had just answered came back until `device.join_answered` arrived. So a queued
 * link leaves the request `approving` (off the list of requests to answer, and
 * never overridden by the server's list); the server's answer turns it into
 * what it is, and a refusal for good puts it back (`restoreRefusedApprove`,
 * from `useOutboxFailureHandler`). With no link to queue — the head already
 * lists exactly this key — the request IS approved, and says so.
 */
export async function approveJoinRequest(
  input: ApproveJoinRequestInput,
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    outbox: Pick<OutboxRepository, "enqueue">;
    accountIdentity: AccountIdentityKeyPair;
    ownRoster: Pick<OwnRosterRepository, "acknowledgeDevice" | "contestDevice">;
    joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
    rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
    /** The archive keys this device holds: the new device is owed each. */
    archiveKeys: Pick<ArchiveKeyRepository, "listHeld">;
  },
): Promise<void> {
  // Decided against the head by KEY (`approvalStanding`), the same decision a
  // rebuild makes in `runRosterIntent`.
  const standing = approvalStanding(input.head.roster, input.deviceId, input.entry.credHash);
  if (standing === "listed-other-key") {
    await recordContested(input.userId, input.deviceId, input.nowIso, deps);
    throw new JoinDeviceListedUnderOtherKeyError(input.deviceId);
  }
  // THE ACCOUNT IS FULL: nothing is signed and nothing queued. The server would
  // refuse the link (`device-limit`, DEVICE_LIMIT) and the owner would learn it
  // later from a failed row; saying it at the tap names the way out while the
  // owner is looking. A device the head already lists under this key is no
  // addition (`standing` is not "absent").
  if (standing === "absent" && input.head.roster.devices.length >= MAX_DEVICES_PER_ACCOUNT) {
    throw new DeviceLimitError();
  }
  const link =
    standing === "absent"
      ? buildNextLink(
          input.head,
          {
            add: [input.entry],
            issuedAt: input.issuedAt,
            expiresAt: input.rosterExpiresAt,
            profileAtRemoval: input.profileAtRemoval,
          },
          input.cosigner,
          deps.accountIdentity,
        )
      : null;
  await deps.db.runInTransaction(async tx => {
    if (link) {
      await owePrunedRekeys(
        tx,
        deps.rekeyOwed,
        input.groupsToRekey,
        input.head.roster,
        link,
        input.nowIso,
      );
      // No acknowledgement here: the review does not ask about a device whose
      // adding link carries this device's own co-signature (`reviewOwnRoster`).
      const linkOutboxId = await enqueueRosterOp(
        tx,
        deps.outbox,
        "device.approve",
        link,
        { kind: "approve", deviceId: input.deviceId, ...intentEntry(input.entry) },
        { device_id: input.deviceId },
      );
      // THE APPROVAL IS AN ADMISSION INTO THE ACCOUNT'S PUBLIC GROUPS:
      // this device, online by definition now, owes the new one every archive key
      // it holds, as writes behind the link — never left to the new device's wants,
      // which only a holder's app in front answered.
      await queueDeviceAdmissionHandOver(
        tx,
        {
          userId: input.userId,
          deviceId: input.deviceId,
          rosterVersion: link.rosterVersion,
          parentOutboxId: linkOutboxId,
        },
        { outbox: deps.outbox, heldArchiveKeys: t => deps.archiveKeys.listHeld(t) },
      );
    } else {
      // Another of our devices already added exactly the key the owner just
      // confirmed. That link is not ours, so the review may be asking about it;
      // the owner's confirmation of this key is the answer.
      await deps.ownRoster.acknowledgeDevice(input.userId, input.deviceId, tx);
    }
    await deps.joinRequests.setStatus(
      input.userId,
      input.deviceId,
      link ? "approving" : "approved",
      input.nowIso,
      tx,
    );
    tx.emit(ownRosterTopic(input.userId));
    tx.emit(joinRequestsTopic(input.userId));
  });
}

/**
 * The owner confirmed one key by code; the account lists the id under another.
 * The request is not approved, and the device stays a question only its removal
 * answers (`OwnRosterRepository.contestDevice`). Shared by the first attempt
 * and the rebuild (`runRosterIntent`), so the fact is recorded the same way.
 */
export async function recordContested(
  userId: string,
  deviceId: string,
  nowIso: string,
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    ownRoster: Pick<OwnRosterRepository, "contestDevice">;
    joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
  },
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    await deps.joinRequests.setStatus(userId, deviceId, "contested", nowIso, tx);
    await deps.ownRoster.contestDevice(userId, deviceId, tx);
    tx.emit(ownRosterTopic(userId));
    tx.emit(joinRequestsTopic(userId));
  });
}

/**
 * Refuse the request. Final for the new device's key set; it may only sign out.
 *
 * QUEUED IS NOT DENIED. The server can refuse the deny for good —
 * this phone was removed or lapsed, its signature does not verify, the request
 * was answered first — and then the new phone's request is still waiting. So
 * the request is `denying` here (off the list of requests to answer, and never
 * "denied") until the row lands; the card says "Denied" from the row
 * (`answerProgress.ts`), and a refusal puts the request back
 * (`useOutboxFailureHandler`). Resolves with the row it queued.
 */
export async function denyJoinRequest(
  input: { userId: string; deviceId: string; cosigner: ThisDeviceCosigner; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    outbox: Pick<OutboxRepository, "enqueue" | "clearRefused">;
    joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
  },
): Promise<{ outboxId: string }> {
  const sig = signAsDevice(
    joinDenyBytes({
      suite: input.cosigner.credential.suite,
      userId: input.userId,
      deviceId: input.deviceId,
      createdAt: input.nowIso,
    }),
    input.cosigner.secretKey,
  );
  const key = denyKey(input.userId, input.deviceId);
  return deps.db.runInTransaction(async tx => {
    // A refused deny of the same request is cleared first: denying again is a
    // new answer, and the old refusal must not be read as this one's.
    await deps.outbox.clearRefused(tx, DEVICE_DENY_OP, key);
    const { outbox_id } = await deps.outbox.enqueue(tx, {
      op: DEVICE_DENY_OP,
      idempotency_key: key,
      payload: {
        device_id: input.deviceId,
        approver_device_id: input.cosigner.deviceId,
        created_at: input.nowIso,
        sig: toBase64(sig),
      },
    });
    await deps.joinRequests.setStatus(input.userId, input.deviceId, "denying", input.nowIso, tx);
    tx.emit(joinRequestsTopic(input.userId));
    return { outboxId: outbox_id };
  });
}

/**
 * The refusals of a deny that are about THIS phone (it may not deny): the
 * request still waits on the server, so it goes back to the list to answer.
 */
const DENY_REFUSED_FOR_THIS_PHONE: ReadonlySet<string> = new Set([
  "approver_not_active",
  "signer_expired",
  "signature_invalid",
]);

/**
 * A deny the server refused for good: the request leaves `denying`
 * for what is true of it — still waiting when the refusal was about this phone,
 * not waiting when the server held no pending request (answered first, or gone;
 * the server's own event or the next reconcile names which). Returns the
 * device whose request it was, or null when the row names none.
 */
export async function restoreRefusedDeny(
  input: { outboxId: string; reason: string | null; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    outbox: Pick<OutboxRepository, "findById">;
    joinRequests: Pick<AccountJoinRequestRepository, "settleRefusedAnswer">;
  },
): Promise<{ deviceId: string; restoredTo: "pending" | "expired" } | null> {
  const row = await deps.outbox.findById(input.outboxId);
  if (!row || row.op !== DEVICE_DENY_OP || !row.user_id) return null;
  const deviceId = (JSON.parse(row.payload) as { device_id?: unknown }).device_id;
  if (typeof deviceId !== "string" || deviceId === "") {
    throw new Error(`restoreRefusedDeny: ${input.outboxId} names no device`);
  }
  const restoredTo =
    input.reason !== null && DENY_REFUSED_FOR_THIS_PHONE.has(input.reason) ? "pending" : "expired";
  const userId = row.user_id;
  await deps.db.runInTransaction(async tx => {
    await deps.joinRequests.settleRefusedAnswer(
      userId,
      deviceId,
      "denying",
      restoredTo,
      input.nowIso,
      tx,
    );
    tx.emit(joinRequestsTopic(userId));
  });
  return { deviceId, restoredTo };
}

export const DEVICE_APPROVE_OP = "device.approve";

/**
 * The refusals of an approve that say the server held no pending request for
 * it (`oh.AckUnlessOpen`): none on file, past its window, or answered first.
 * Every other final refusal leaves the request waiting on the server — about
 * THIS phone (not an active device, lapsed, a signature or a link the server
 * would not take) or something the owner can change and approve again after
 * (the account is full, `device-limit`; another request waiting first,
 * `join_pending`) — so it goes back to the list to answer. A refusal that is a
 * lost race to another link (`isLostRosterRace`) is no refusal of the answer:
 * the approve is rebuilt on the new head and stays on its way.
 */
const APPROVE_REFUSED_NOT_PENDING: ReadonlySet<string> = new Set([
  "no_join_request",
  "join_expired",
  "join_not_pending",
]);

/** What a request whose approve was refused for good is again. */
export function refusedApproveRestoresTo(reason: string | null): "pending" | "expired" {
  return reason !== null && APPROVE_REFUSED_NOT_PENDING.has(reason) ? "expired" : "pending";
}

/**
 * An approve of this device's that will not land: refused for good
 * by the server, or a lost race whose rebuild could not be made. The request
 * leaves `approving` for `restoredTo` (`refusedApproveRestoresTo` for a
 * refusal). Only a row still `approving`: an answer the server announced
 * meanwhile, or a contested request, is kept. Returns the device whose request
 * it was, or null when the outbox row is not an approve of this account's.
 */
export async function restoreRefusedApprove(
  input: { outboxId: string; restoredTo: "pending" | "expired"; nowIso: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    outbox: Pick<OutboxRepository, "findById">;
    joinRequests: Pick<AccountJoinRequestRepository, "settleRefusedAnswer">;
  },
): Promise<{ deviceId: string; restored: boolean } | null> {
  const row = await deps.outbox.findById(input.outboxId);
  if (!row || row.op !== DEVICE_APPROVE_OP || !row.user_id) return null;
  const deviceId = (JSON.parse(row.payload) as { device_id?: unknown }).device_id;
  if (typeof deviceId !== "string" || deviceId === "") {
    throw new Error(`restoreRefusedApprove: ${input.outboxId} names no device`);
  }
  const userId = row.user_id;
  const changed = await deps.db.runInTransaction(async tx => {
    const n = await deps.joinRequests.settleRefusedAnswer(
      userId,
      deviceId,
      "approving",
      input.restoredTo,
      input.nowIso,
      tx,
    );
    tx.emit(joinRequestsTopic(userId));
    return n;
  });
  return { deviceId, restored: changed > 0 };
}

// ---------------------------------------------------------------------------
// A LINKED device (the existing device's half).
// ---------------------------------------------------------------------------

/**
 * What the owner's typed link code covered: the device id and the identity keys
 * (`deviceKeysHash`) the new phone named in its HELLO. The join request that
 * follows must carry exactly these.
 */
export interface LinkedJoinPin {
  deviceId: string;
  keysHash: Uint8Array;
}

/** What answering a linked device's request came to. Every outcome but `approved` leaves the request ordinary. */
export type LinkedJoinOutcome =
  | { kind: "approved" }
  /** The request is not for the device and keys the code covered: left to the ordinary card. */
  | { kind: "mismatch"; reason: string }
  /** Another device of the account answered first (`join_challenged`). */
  | { kind: "taken" }
  /** No request for the pinned device before the window closed, or it stopped waiting. */
  | { kind: "interrupted" };

/**
 * Answer a linked device's join request and approve it WITHOUT SHOWING THE JOIN
 * CODE: the typed link code already authenticated these exact keys, under the
 * step-up taken before the grant. A NEW caller of the existing path, never a
 * second one: the same `challengeJoinRequest` (verify, pin, `nonce_a`), the same
 * `prepareJoinConfirmation` (every relayed field checked here, the reveal against
 * the commit), and the same approval (`approve`: roster N+1 co-signed by this
 * device, `approveJoinRequest`). What differs is only who confirms: the pin, in
 * place of the owner's pick of a code.
 *
 * A request that names the pinned device under other keys, or whose credential
 * or signature does not verify, is left alone (`mismatch`): it stays an ordinary
 * pending request with its ordinary card and code. Nothing is approved on the
 * device id alone.
 */
export async function approveLinkedJoin(
  input: {
    userId: string;
    pin: LinkedJoinPin;
    cosigner: ThisDeviceCosigner;
    accountPublicKey: Uint8Array;
  },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    rpc: Pick<RpcClient, "invoke">;
    joinRequests: Pick<
      AccountJoinRequestRepository,
      | "find"
      | "recordChallenge"
      | "upsertRequested"
      | "expireAllExcept"
      | "listQueuedAnswers"
      | "settleUnheldAnswer"
    >;
    outbox: Pick<OutboxRepository, "unsettledOrParkedPayloads">;
    /** Server time and the signing step, for the credential's date. */
    clock: () => JudgeClock;
    nowIso: () => string;
    nowMs: () => number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    /** The window's end: the link session's 10 minutes after the grant. */
    deadlineMs: number;
    signal?: AbortSignal;
    /** The approval of a confirmed entry (`approveJoinRequest` on the newest verified head). */
    approve: (deviceId: string, entry: RosterEntry) => Promise<void>;
    pollMs?: number;
  },
): Promise<LinkedJoinOutcome> {
  const pollMs = deps.pollMs ?? 2_000;
  const live = () => !deps.signal?.aborted && deps.nowMs() < deps.deadlineMs;
  const pause = async () => {
    try {
      await deps.sleep(pollMs, deps.signal);
    } catch {
      // Aborted: the loop's own check ends it.
    }
  };

  // 1. The request for the pinned device, as the server serves it, verified here.
  let served: JoinRequestWire | null = null;
  while (live()) {
    const pending = (await fetchJoinRequests(deps)).filter(r => r.status === "pending");
    served = pending.find(r => r.device_id === input.pin.deviceId) ?? null;
    if (served) break;
    await pause();
  }
  if (!served) return { kind: "interrupted" };
  const verified = verifyJoinRequest(served, input.userId, input.accountPublicKey);
  if (verified.kind === "refused") return { kind: "mismatch", reason: verified.reason };
  if (!constantTimeEqual(verified.entry.keysHash, input.pin.keysHash)) {
    return { kind: "mismatch", reason: "keys-not-pinned" };
  }

  // 2. The ordinary challenge: the request recorded here as the account topic would.
  await reconcileJoinRequests({ userId: input.userId, nowIso: deps.nowIso() }, deps);
  try {
    await challengeJoinRequest(
      {
        userId: input.userId,
        deviceId: input.pin.deviceId,
        cosigner: input.cosigner,
        accountPublicKey: input.accountPublicKey,
        nowIso: deps.nowIso(),
      },
      deps,
    );
  } catch (err) {
    if (err instanceof JoinRequestTakenError) return { kind: "taken" };
    if (err instanceof JoinRequestGoneError) return { kind: "interrupted" };
    if (err instanceof JoinRequestRefusedError) return { kind: "mismatch", reason: err.reason };
    throw err;
  }

  // 3. The reveal, checked against the commit as for any request.
  while (live()) {
    const result = await prepareJoinConfirmation(
      {
        userId: input.userId,
        deviceId: input.pin.deviceId,
        accountPublicKey: input.accountPublicKey,
        clock: deps.clock(),
      },
      deps,
    );
    if (result.kind === "refused") {
      return result.reason === "not-pending"
        ? { kind: "interrupted" }
        : { kind: "mismatch", reason: result.reason };
    }
    if (result.kind === "ready") {
      // The confirmed entry must be the pinned one: same id, same keys.
      if (
        result.deviceId !== input.pin.deviceId ||
        !constantTimeEqual(result.entry.keysHash, input.pin.keysHash)
      ) {
        return { kind: "mismatch", reason: "keys-not-pinned" };
      }
      // The window is the link session's: past it, the owner's step-up no longer stands for this.
      if (!live()) return { kind: "interrupted" };
      await deps.approve(result.deviceId, result.entry);
      return { kind: "approved" };
    }
    await pause();
  }
  return { kind: "interrupted" };
}
