/**
 * Every device a direct message must reach: the peer's, and our own
 * other devices.
 *
 * WHERE THE LIST COMES FROM
 *
 * From verified rosters only — the peer's, checked against their pinned
 * account key by `refreshPeerTrust`, and ours, checked against the key this
 * device derives from its seed. NOT from the gateway and not from
 * `user_devices`: both are lists the server controls, and a server that can add
 * a device to the list is a server that gets handed a copy of every message.
 *
 * WHY OUR OWN DEVICES ARE HERE
 *
 * An account is its set of devices, and a second phone that is not sent what
 * the first one says never sees half of its own conversations. Earlier this
 * list excluded self and a DM send threw the moment the account had a second
 * device — on BOTH phones.
 *
 * FRESH READS. A send runs outside any transaction, often straight after a
 * refresh whose whole point was to change the answer (`ReadVia`).
 */

import type { RatchetTarget, RefusedDevice } from "@/core/use-cases/messages/encryptDirectMessage";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import {
  localMemberTrust,
  requireOwnTrust,
  type LocalMemberTrustDeps,
} from "@/core/use-cases/deviceIdentity/memberTrust";
import { liveDevices } from "@/data/crypto/v2/roster";
import type { ServerTime } from "@/infrastructure/time/ServerClock";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import type { LapsedCopyRechecks } from "./LapsedCopyRechecks";
import type { RecentRosterReads } from "./RecentRosterReads";

export class DirectMessageCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectMessageCryptoError";
  }
}

/**
 * The recipient has devices on a roster that verified, and not one of them
 * could be sealed to — each refused, by name (`refusals`).
 *
 * Its own class because it is a different fact from "no roster to
 * verify". And it is FINAL only when every refusal is a verdict about the
 * keys (`isFinal`): a device that has not published yet, a credential at the
 * edge of its window, a session this build could not read are states the next
 * attempt may find changed, so for those the send is retried, not failed.
 */
export class NoDeviceSealedError extends DirectMessageCryptoError {
  constructor(
    message: string,
    /** The refusals of the PEER's devices — every one of them, since none sealed. */
    readonly refusals: readonly RefusedDevice[],
  ) {
    super(message);
    this.name = "NoDeviceSealedError";
  }

  /**
   * Every peer device was refused for a reason that is a finding about its
   * keys. `unreadable` (a bundle the gateway served garbled) is not one: it is
   * a statement about the response, not about the device, and a second fetch
   * may be whole.
   */
  get isFinal(): boolean {
    return (
      this.refusals.length > 0 && this.refusals.every(r => KEY_VERIFICATION_FAILURES.has(r.reason))
    );
  }
}

const KEY_VERIFICATION_FAILURES: ReadonlySet<RefusedDevice["reason"]> = new Set([
  "malformed",
  "bad-credential-signature",
  "device-not-in-roster",
  "credential-mismatch",
  "device-revoked",
  "bad-prekey-signature",
  // A published key no exchange or encapsulation accepts: the same keys are served at the next fetch, so the device's send is final.
  "prekey-key-invalid",
  // A suite this build cannot read, none at all, or a session suite on a credential
  // or a signed prekey: the same answer on the next fetch, so the send is final.
  "unsupported-suite",
  "no-suite",
  "wrong-scope",
  // A signed prekey that advertises no session suites (a v4 prekey) or a suite this
  // build does not know: the same answer on the next fetch.
  "no-session-suites",
  "unsupported-session-suites",
  // NOT `no-common-suite` nor `suite-below-floor`: a peer that updates, or
  // a fetch that serves a current prekey, answers otherwise (`retryClass.ts`).
  // The session holds a peer ratchet key no turn can be made with:
  // the same key is read at the next try, so the device's send is final.
  "ratchet-key-invalid",
]);

/**
 * The peer's roster was served and REFUSED: a link the chain rule does not
 * accept, two histories, a rollback, or an account key other than the pinned
 * one. A finding about what was served, and the same again on the next
 * fetch — so the send is final.
 */
export class PeerRosterUnverifiableError extends DirectMessageCryptoError {
  constructor(
    readonly peerUserId: string,
    readonly verdict: string,
  ) {
    super(`the roster served for ${peerUserId} does not verify (${verdict})`);
    this.name = "PeerRosterUnverifiableError";
  }
}

/**
 * The peer has published no roster YET (`roster.chain` answered NOT_FOUND): an
 * account that has not finished setting up its first device. It will — so the
 * send waits and is retried, never failed.
 */
export class PeerRosterNotPublishedError extends DirectMessageCryptoError {
  constructor(readonly peerUserId: string) {
    super(`no roster published for ${peerUserId} yet — their account has not finished setting up`);
    this.name = "PeerRosterNotPublishedError";
  }
}

/**
 * The peer's newest roster link is dated past this device's server time: judged again later, not refused. The send waits.
 */
export class PeerRosterNotYetError extends DirectMessageCryptoError {
  constructor(readonly peerUserId: string) {
    super(`the roster served for ${peerUserId} is dated ahead of this device's clock`);
    this.name = "PeerRosterNotYetError";
  }
}

/**
 * The refresh ran and the peer's roster is STILL behind what the server
 * announced: the gateway served nothing newer than the copy held, or
 * only links up to a point short of the announcement. Not sealed from: an
 * announcement ahead of the copy is exactly a revocation this device has not
 * seen, and the copy would keep addressing the removed device.
 *
 * TRANSIENT, and a different fact from both neighbours. It is not "the refresh
 * never reached the network" (an `RpcError`, which the outbox treats as no
 * attempt spent) and not "the roster served did not verify"
 * (`PeerRosterUnverifiableError`, final): the server ANSWERED, with a roster
 * that verified and is older than it said. A replica that has not caught up
 * serves that answer, and the next fetch may be whole.
 */
export class PeerRosterBehindError extends DirectMessageCryptoError {
  constructor(
    readonly peerUserId: string,
    readonly heldVersion: number,
    readonly announcedVersion: number,
  ) {
    super(
      `the roster served for ${peerUserId} is version ${heldVersion}, ` +
        `behind the ${announcedVersion} the server announced`,
    );
    this.name = "PeerRosterBehindError";
  }
}

/** What a refresh that left no roster means for the send that asked for it. */
function noRosterError(peerUserId: string, r: RefreshPeerTrustResult): DirectMessageCryptoError {
  if (r.anchor === "substituted") return new PeerRosterUnverifiableError(peerUserId, "anchor");
  if (r.roster === "refused" || r.roster === "equivocation" || r.roster === "rolled-back") {
    return new PeerRosterUnverifiableError(peerUserId, r.roster);
  }
  if (r.roster === "absent") return new PeerRosterNotPublishedError(peerUserId);
  if (r.roster === "not-yet") return new PeerRosterNotYetError(peerUserId);
  // Anything else (a vanished account, a refresh that stored nothing and said
  // nothing): not a verdict this layer knows how to call final.
  return new DirectMessageCryptoError(
    `no verified roster for ${peerUserId} (anchor ${r.anchor}, roster ${r.roster})`,
  );
}

/**
 * Whether the roster held after a refresh is the one the server announced, and
 * if not, WHY. Null when it is current. Shared by a DM send and a
 * group's key fan-out so both decide the same way.
 *
 * `row` is read fresh AFTER the refresh. `result` says what the refresh found:
 * a roster that was refused, rolled back or forked, or an account key other
 * than the pinned one, is a finding about what was served (final); a link dated
 * ahead of this clock and a server that simply has not served the announced
 * version yet are states the next fetch may change (transient).
 */
export function behindAfterRefresh(
  peerUserId: string,
  row: { roster_version: number; announced_version: number } | null,
  result: RefreshPeerTrustResult,
): DirectMessageCryptoError | null {
  if (!row || row.announced_version <= row.roster_version) return null;
  if (result.anchor === "substituted") return new PeerRosterUnverifiableError(peerUserId, "anchor");
  if (
    result.roster === "refused" ||
    result.roster === "equivocation" ||
    result.roster === "rolled-back"
  ) {
    return new PeerRosterUnverifiableError(peerUserId, result.roster);
  }
  if (result.roster === "not-yet") return new PeerRosterNotYetError(peerUserId);
  return new PeerRosterBehindError(peerUserId, row.roster_version, row.announced_version);
}

/**
 * A peer's roster refresh, with the failure NAMED in the log before it is
 * rethrown untouched. A refresh that threw never got an answer: it is
 * a different fact from an answer that did not verify, and the log used to show
 * both as one send that failed. Rethrown as it is, never wrapped: the outbox
 * decides retry from the error's own type (an `RpcError` that left nothing
 * sent spends no attempt).
 */
export async function refreshPeerRoster(
  peerUserId: string,
  refresh: (peerUserId: string) => Promise<RefreshPeerTrustResult>,
  why: "missing-or-behind" | "lapsed-copy",
): Promise<RefreshPeerTrustResult> {
  try {
    return await refresh(peerUserId);
  } catch (err) {
    // The server serves no roster of an account that shares no conversation with
    // this one: an answer, not a failed fetch. Final until a shared
    // conversation exists; the callers turn it into their own outcome (a send's
    // `noSharedConversation`, an outbox wait) from the rethrown error.
    if (err instanceof NoSharedConversationError) {
      logger.info("peerRoster.not_shared", { peerUserId, why, reason: err.reason });
      throw err;
    }
    logger.warn("peerRoster.refresh_failed", {
      peerUserId,
      why,
      error: err instanceof RpcError ? err.code : err instanceof Error ? err.name : "unknown",
    });
    throw err;
  }
}

/**
 * Every device the recipient's verified roster lists has lapsed:
 * nothing is sealed to a lapsed device, so this message reaches nobody. Said
 * to the sender as "not delivered", never shown as sent. The message text is
 * what `humanizeError` recognises.
 */
export class RecipientInactiveError extends DirectMessageCryptoError {
  constructor(readonly peerUserId: string) {
    super(`not delivered: every device of the recipient is inactive (${peerUserId})`);
    this.name = "RecipientInactiveError";
  }
}

export interface DirectTargetsDeps extends LocalMemberTrustDeps {
  /** Server time: a device lapsed by it is sealed nothing. */
  serverTime: Pick<ServerTime, "nowMs">;
  /** Once per listed lapse, a stored copy is read again before it is believed. */
  lapsedRechecks: LapsedCopyRechecks;
  /** The peer rosters verified against the server a moment ago (what a seal may lean on). */
  recentRosterReads: RecentRosterReads;
  selfDeviceId: string;
  /** Fetch, VERIFY and store a peer's roster. */
  refreshPeerTrust: (peerUserId: string) => Promise<RefreshPeerTrustResult>;
  /** Re-read this account's own roster and record it. Rejects if it did not happen. */
  refreshOwnRoster: () => Promise<void>;
}

export interface DirectTargets {
  targets: RatchetTarget[];
  /**
   * Which of those belong to the peer. A send must reach at least one of them:
   * a message that reached only our own devices is a note to self the user
   * believes they sent to someone else.
   */
  peerDevices: ReadonlySet<string>;
}

export async function directTargets(
  peerUserId: string,
  deps: DirectTargetsDeps,
): Promise<DirectTargets> {
  const [peer, own] = [await peerTrust(peerUserId, deps), await requireOwnTrust(deps)];
  // Only devices still valid: a lapsed one — companion or primary — is listed
  // until a link of its account prunes it, and is sealed nothing meanwhile.
  const now = deps.serverTime.nowMs();
  const toPeer = liveDevices(peer.roster, now).map(d => target(peer, d.deviceId));
  if (toPeer.length === 0) throw new RecipientInactiveError(peerUserId);
  const toSelf = liveDevices(own.roster, now)
    .filter(d => d.deviceId !== deps.selfDeviceId)
    .map(d => target(own, d.deviceId));
  return {
    targets: [...toPeer, ...toSelf],
    peerDevices: new Set(toPeer.map(t => t.deviceId)),
  };
}

/**
 * Every device on the peer's verified roster, and nothing of our own.
 *
 * What a call rings: a call is answered on one device of the person
 * called, and our own other phones have no part in it. Read fresh, from the
 * same verified roster a message goes to, so a device the peer removed is not
 * addressed and a device the gateway made up never was.
 */
export async function peerTargets(
  peerUserId: string,
  deps: Pick<
    DirectTargetsDeps,
    "refreshPeerTrust" | "serverTime" | "lapsedRechecks" | "recentRosterReads"
  > &
    LocalMemberTrustDeps,
): Promise<RatchetTarget[]> {
  const peer = await peerTrust(peerUserId, deps);
  // A lapsed device does not ring: nothing is sealed to it.
  return liveDevices(peer.roster, deps.serverTime.nowMs()).map(d => target(peer, d.deviceId));
}

/**
 * Every device of an account that a profile grant, want or key bundle is
 * addressed to: the account's VERIFIED roster, refreshed
 * first, live devices only. For this account itself, its own other
 * devices — this one is skipped, it holds what it would send.
 */
export async function devicesOf(userId: string, deps: DirectTargetsDeps): Promise<RatchetTarget[]> {
  if (userId !== deps.selfUserId) return peerTargets(userId, deps);
  await deps.refreshOwnRoster();
  const own = await requireOwnTrust(deps);
  return liveDevices(own.roster, deps.serverTime.nowMs())
    .filter(d => d.deviceId !== deps.selfDeviceId)
    .map(d => target(own, d.deviceId));
}

function target(trust: MemberTrust, deviceId: string): RatchetTarget {
  return {
    userId: trust.userId,
    deviceId,
    accountPublicKey: trust.accountPublicKey,
    roster: trust.roster,
  };
}

/**
 * The peer's verified roster, refreshed first when none is held or when the
 * server has announced a newer version than the one verified.
 *
 * Behind is as bad as missing: a peer who added a phone announces it, and a
 * send from the older roster would leave the new phone without a copy — or,
 * for a revocation, keep addressing a device the account removed. Fetched here
 * rather than trusting some screen to have done it, because a send is the one
 * caller that cannot proceed on "unknown". This is not trusting the gateway:
 * the refresh stores only what verifies against the pinned key.
 */
async function peerTrust(
  peerUserId: string,
  deps: Pick<
    DirectTargetsDeps,
    "refreshPeerTrust" | "serverTime" | "lapsedRechecks" | "recentRosterReads"
  > &
    LocalMemberTrustDeps,
): Promise<MemberTrust> {
  const row = await deps.peerTrust.findRoster(peerUserId, "fresh");
  let trust = await localMemberTrust(peerUserId, deps, "fresh");
  // A holder, not a `let`: the lapsed-copy branch assigns it from a closure,
  // which TypeScript's narrowing cannot see.
  const ran: { result: RefreshPeerTrustResult | null } = { result: null };
  // LAPSED IN OUR COPY IS NOT LAPSED. A device that renewed while
  // this phone was offline for weeks reads as lapsed here — the announcement
  // of its renewal was pruned from the event log after a week — and "not
  // delivered, their device is inactive" would be a lie about an active
  // contact. So a copy that lists a lapsed device is read again before it is
  // believed — once per listed lapse (`LapsedCopyRechecks`): a contact who is
  // away keeps a lapsed device listed for as long as they stay away.
  // When the refresh below, if any, began: what a seal of the next seconds measures it from.
  const began = deps.recentRosterReads.stamp();
  if (!trust || (row && row.announced_version > row.roster_version)) {
    ran.result = await refreshPeerRoster(peerUserId, deps.refreshPeerTrust, "missing-or-behind");
    trust = await localMemberTrust(peerUserId, deps, "fresh");
  } else if (
    await deps.lapsedRechecks.recheck(
      peerUserId,
      trust.roster,
      deps.serverTime.nowMs(),
      async () => {
        ran.result = await refreshPeerRoster(peerUserId, deps.refreshPeerTrust, "lapsed-copy");
      },
    )
  ) {
    trust = await localMemberTrust(peerUserId, deps, "fresh");
  }
  const refreshed = ran.result;
  if (!trust) {
    // The refresh that ran says WHY: nothing published yet, a link dated ahead
    // and a roster that was refused are three different facts.
    // `refreshed` is set whenever `trust` was empty on entry; the other branch
    // started with a roster, and one that vanished since is not a verdict.
    if (!refreshed) throw new DirectMessageCryptoError(`no verified roster for ${peerUserId}`);
    throw noRosterError(peerUserId, refreshed);
  }
  // NEVER SEAL FROM A STALE ROSTER. A refresh can run and leave the
  // copy behind the announcement; `trust` is then the old roster, and sealing
  // from it is the revocation this device has not seen. Judged on the row as it
  // stands AFTER the refresh, and only when a refresh ran.
  if (refreshed) {
    const after = await deps.peerTrust.findRoster(peerUserId, "fresh");
    // What this read verified, for a seal of the next few seconds (`deviceTarget`).
    deps.recentRosterReads.noteRefresh(peerUserId, refreshed, after, began);
    const behind = behindAfterRefresh(peerUserId, after, refreshed);
    if (behind) {
      logger.warn("directTargets.roster_unusable", {
        peerUserId,
        fact: behind.name,
        held: after?.roster_version ?? null,
        announced: after?.announced_version ?? null,
        refresh: `${refreshed.anchor}/${refreshed.roster}`,
      });
      throw behind;
    }
  }
  return trust;
}

/**
 * One device of an account — this account's own included — and the account's
 * verified roster, REFRESHED first: an answer to a retry goes to a
 * device the account still lists and that is valid now, judged on the roster
 * as it stands rather than as this device last saw it. `target` is null when
 * the device is not listed and valid.
 *
 * A peer's roster read from the server and verified within the last few seconds, and not moved
 * since, IS that refresh (`RecentRosterReads`): the mail one distribution queues for an account's
 * devices is sealed seconds after the read that addressed it, and a second read then can only
 * answer the same. Anything older, or a copy behind a newer announcement, is read again.
 * MUTATION: the refresh skipped whenever a roster is held — a device removed since the mail was
 *   queued is sealed to.
 */
export async function deviceTarget(
  userId: string,
  deviceId: string,
  deps: DirectTargetsDeps,
): Promise<{ trust: MemberTrust; target: RatchetTarget | null }> {
  let trust: MemberTrust | null;
  if (userId === deps.selfUserId) {
    await deps.refreshOwnRoster();
    trust = await requireOwnTrust(deps);
  } else {
    const held = await deps.peerTrust.findRoster(userId, "fresh");
    if (deps.recentRosterReads.covers(userId, held)) {
      logger.info("directTargets.roster_read_recent", { userId });
    } else {
      const began = deps.recentRosterReads.stamp();
      const refreshed = await deps.refreshPeerTrust(userId);
      deps.recentRosterReads.noteRefresh(
        userId,
        refreshed,
        await deps.peerTrust.findRoster(userId, "fresh"),
        began,
      );
    }
    trust = await localMemberTrust(userId, deps, "fresh");
  }
  if (!trust) {
    throw new DirectMessageCryptoError(`no verified roster for ${userId}`);
  }
  const live = liveDevices(trust.roster, deps.serverTime.nowMs()).some(
    d => d.deviceId === deviceId && d.deviceId !== deps.selfDeviceId,
  );
  return { trust, target: live ? target(trust, deviceId) : null };
}
