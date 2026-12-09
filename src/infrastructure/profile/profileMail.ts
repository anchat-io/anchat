/**
 * PROFILE MAIL — a grant, a want, an own-device root mail or a change notice as
 * one device's mail.
 *
 * The carrier is `device-mail.send`, the same mailbox `session.confirm` rides,
 * and the same shape: a row is QUEUED with what it is owed and SEALED WHEN SENT. Sealing steps the pairwise ratchet, so a retry must resend the
 * envelope the first attempt stored, never seal a second message from a state
 * the recipient has already passed.
 *
 * WHAT THE ROW HOLDS, AND WHAT IT NEVER HOLDS. The outbox is in the unencrypted
 * local database. A row names an INTENT — the tier and the epoch a
 * grant is for, the owner a want asks about, a root mail's recipient, the epoch a
 * change notice is for — and never a
 * key. The key is derived from the account's own root at the moment of sealing,
 * and what is stored beside it afterwards is the envelope, which is ciphertext.
 *
 * AND ONLY IF STILL OWED. By the time a grant is sent the audience may have
 * changed (the account was blocked), or the epoch may have moved on (a rotation
 * queued its own grants for the new one). Each is a reason the row is moot, named
 * in the log, and it goes without a send — a grant must never leave for an
 * account the table (profileAudience.ts) no longer gives it to.
 */
import { sealLabelled, openLabelled } from "@/data/crypto/v2/boundPlaintext";
import { retryOnConcurrentStateWrite } from "@/data/repositories/ConcurrentStateWrite";
import {
  LABEL_PROFILE_CHANGED,
  LABEL_PROFILE_GRANT,
  LABEL_PROFILE_KEYS,
  LABEL_PROFILE_WANT,
  MAIL_KIND_PROFILE_CHANGED,
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  encodeOwnRoot,
  encodeProfileChanged,
  encodeProfileGrant,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import { deriveProfileKey, isProfileTier, type ProfileTier } from "@/data/crypto/v2/profileKeys";
import type { OwnProfileKey, ProfileKeyRepository } from "@/data/repositories/ProfileKeyRepository";
import type { Tx } from "@/infrastructure/db";
import type { DirectMessageCrypto } from "@/infrastructure/crypto/DirectMessageCrypto";
import { logger } from "@/infrastructure/logger";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import {
  GROWING_WAIT_STEPS_MS,
  OutboxWait,
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  RpcError,
  type OutboxOpInput,
} from "@/infrastructure/sync/types";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { generateUUID } from "@/shared/uuid";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import type { DmEventType, OwnSeal } from "@/infrastructure/delivery/interfaces";
import type { ProfileMailCarried, RelationOf } from "@/infrastructure/delivery/planeOf";
import { isFriendEntry, type AudienceEntry } from "./profileAudience";
import { inSessionSendLane } from "@/data/crypto/v2/sessionSendLane";

export const PROFILE_MAIL_OP = "device-mail.send";

/** The recipient device is listed but has not published its prekeys yet. */
export const PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED = "recipient-not-published";
/** The server serves no keys of an account this one shares no conversation with. */
export { PROFILE_MAIL_NO_SHARED_CONVERSATION };

/**
 * Did the server refuse a change-notice row because this account is incognito
 * (`device-mail-send`: AUTH_FORBIDDEN `presence_not_shared`)? It is the local rule's word
 * (no change notice goes out as device mail while Ghost Trail is on), so the row is moot —
 * not a failure, and not worth a retry. Only a `profile.changed` row and only that reason:
 * every other kind and refusal stays what it was.
 */
export function isMootRefusedChangeNotice(
  row: { op: string; payload: string },
  err: unknown,
): boolean {
  return (
    row.op === PROFILE_MAIL_OP &&
    err instanceof RpcError &&
    err.code === "AUTH_FORBIDDEN" &&
    err.details?.reason === "presence_not_shared" &&
    (JSON.parse(row.payload) as { kind?: unknown }).kind === MAIL_KIND_PROFILE_CHANGED
  );
}

/**
 * A device its account admitted a moment ago, which has not published its keys
 * (`sealToDevices` refuses `not-published`): a wait, not a failure. The roster
 * advancing or this account's own roster being written releases it; the floor
 * only bounds a release that was missed.
 */
export class ProfileMailRecipientNotPublished extends OutboxWait {
  constructor(readonly deviceId: string) {
    super(
      `profile mail recipient device ${deviceId} has not published its keys yet`,
      PROFILE_MAIL_RECIPIENT_NOT_PUBLISHED,
      GROWING_WAIT_STEPS_MS[0],
      true,
    );
    this.name = "ProfileMailRecipientNotPublished";
  }
}

/**
 * The recipient's account shares no conversation with this one yet (a message
 * request not accepted): the server will not serve its keys. Final for now,
 * not for ever — a shared conversation releases it.
 *
 * Asking again changes nothing until a fact does, and every fact that can is announced: a
 * participant row written in a conversation the recipient is in (`releaseWaiting` with
 * `participantOf`: a join request landing, a member let in), a request accepted or a join
 * request taken by this account (`SHARED_CONVERSATION_OPS`). So the floor is the longest step
 * from the first wait on, only a bound on a release that was missed: rechecked at the short
 * steps, a phone holding many such rows kept the outbox asking the server again and again.
 * Past the events horizon the row ends as moot (`no-shared-conversation`).
 */
export class ProfileMailNoSharedConversation extends OutboxWait {
  constructor(detail: string) {
    super(
      `profile mail waits for a shared conversation: ${detail}`,
      PROFILE_MAIL_NO_SHARED_CONVERSATION,
      GROWING_WAIT_STEPS_MS[GROWING_WAIT_STEPS_MS.length - 1],
      true,
    );
    this.name = "ProfileMailNoSharedConversation";
  }
}
export type ProfileMailKind =
  | typeof MAIL_KIND_PROFILE_GRANT
  | typeof MAIL_KIND_PROFILE_WANT
  | typeof MAIL_KIND_PROFILE_KEYS
  | typeof MAIL_KIND_PROFILE_CHANGED;

export const PROFILE_MAIL_KINDS: ReadonlySet<string> = new Set([
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_WANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_CHANGED,
]);

export function isProfileMailKind(kind: unknown): kind is ProfileMailKind {
  return typeof kind === "string" && PROFILE_MAIL_KINDS.has(kind);
}

/** The outer label each kind travels under: the message reader refuses every one. */
export function labelOfKind(kind: ProfileMailKind): string {
  switch (kind) {
    case MAIL_KIND_PROFILE_GRANT:
      return LABEL_PROFILE_GRANT;
    case MAIL_KIND_PROFILE_WANT:
      return LABEL_PROFILE_WANT;
    case MAIL_KIND_PROFILE_KEYS:
      return LABEL_PROFILE_KEYS;
    case MAIL_KIND_PROFILE_CHANGED:
      return LABEL_PROFILE_CHANGED;
  }
}

/** What a row is owed — never a key, never a value that opens anything. */
export type ProfileMailIntent =
  /**
   * `recordedAt` is the `profile_grants_out` record this row stands for: a row
   * that turns out moot or is refused for good forgets exactly that record, never a later one.
   */
  | { kind: typeof MAIL_KIND_PROFILE_GRANT; epoch: number; tier: ProfileTier; recordedAt: string }
  | {
      kind: typeof MAIL_KIND_PROFILE_WANT;
      ownerUserId: string;
      tier: ProfileTier;
      epochHeld: number;
    }
  /**
   * `pairCode`: the mail is owed for the pair code a write of this device's just made the
   * server's, so it goes to the own devices whether or not this device holds a
   * profile root — the root rides along when it does. Without it the mail is the root's
   * (a hand-over, an answer to a sibling's ask, a rotation) and is moot with no root.
   */
  | { kind: typeof MAIL_KIND_PROFILE_KEYS; pairCode?: true }
  /**
   * The epoch the notice is for; the VERSION is read when it is sealed, so a row
   * that waited says the newest one.
   */
  | { kind: typeof MAIL_KIND_PROFILE_CHANGED; epoch: number };

export interface ProfileMailRequest {
  mailId: string;
  recipientUserId: string;
  recipientDeviceId: string;
  intent: ProfileMailIntent;
}

interface ProfileMailWire {
  mail_id: string;
  recipient_user_id: string;
  recipient_device_id: string;
  kind: ProfileMailKind;
  /** Base64 of the pairwise envelope. */
  envelope: string;
}

/** Why a row is not sent — each a fact, logged by name. */
export type ProfileMailMoot =
  /** The audience table no longer gives the recipient anything (a block, a departure). */
  | "not-in-audience"
  /** A block lies between the two accounts: a notice is mail nobody asked for. */
  | "blocked"
  /** This account is incognito (Ghost Trail): no mail goes out unasked. */
  | "incognito"
  /** It gives a different tier now; the reconcile queued the right one. */
  | "audience-changed"
  /** A rotation moved the account to another epoch; its grants are queued for that one. */
  | "epoch-superseded"
  /** The grant record this row stood for is gone: forgotten, or replaced by a newer grant. */
  | "grant-superseded"
  /** The recipient device is no longer listed, or has lapsed. */
  | "device-gone"
  /** A root mail is for this account's own devices and nothing else. */
  | "not-an-own-device"
  /** This device holds no root to send (or, for a pair-code mail, neither a root nor a code the server accepted). */
  | "nothing-to-send"
  /**
   * The server refused it for want of a shared conversation for as long as a wait is kept (the
   * events horizon): nothing that could change that came. Never delivered, so nothing it stood
   * for was given.
   */
  | "no-shared-conversation";

export type PreparedProfileMail =
  { kind: "moot"; reason: ProfileMailMoot } | { kind: "sealed"; wire: ProfileMailWire };

export function mailPayload(req: ProfileMailRequest): Record<string, unknown> {
  const profile: Record<string, unknown> = {};
  const i = req.intent;
  if (i.kind === MAIL_KIND_PROFILE_GRANT) {
    profile.epoch = i.epoch;
    profile.tier = i.tier;
    profile.recorded_at = i.recordedAt;
  } else if (i.kind === MAIL_KIND_PROFILE_WANT) {
    profile.owner_user_id = i.ownerUserId;
    profile.tier = i.tier;
    profile.epoch_held = i.epochHeld;
  } else if (i.kind === MAIL_KIND_PROFILE_CHANGED) {
    profile.epoch = i.epoch;
  } else if (i.pairCode) {
    profile.pair_code = true;
  }
  return {
    mail_id: req.mailId,
    recipient_user_id: req.recipientUserId,
    recipient_device_id: req.recipientDeviceId,
    kind: i.kind,
    profile,
  };
}

/** A row's payload: what it is owed, and its envelope once sealed. */
export function readProfileMail(payload: Record<string, unknown>): {
  request: ProfileMailRequest;
  sealed: ProfileMailWire | null;
} {
  const { mail_id, recipient_user_id, recipient_device_id, kind, profile } = payload;
  if (
    typeof mail_id !== "string" ||
    typeof recipient_user_id !== "string" ||
    typeof recipient_device_id !== "string" ||
    !isProfileMailKind(kind) ||
    typeof profile !== "object" ||
    profile === null
  ) {
    throw new Error("profile mail row names no mail, device or kind");
  }
  const p = profile as Record<string, unknown>;
  let intent: ProfileMailIntent;
  if (kind === MAIL_KIND_PROFILE_GRANT) {
    if (!Number.isInteger(p.epoch) || !isProfileTier(p.tier)) {
      throw new Error("profile grant row names no epoch or tier");
    }
    // A row of the earlier shape names no record: refused by name, never guessed.
    if (typeof p.recorded_at !== "string" || p.recorded_at === "") {
      throw new Error("profile grant row names no grant record (recorded_at)");
    }
    intent = { kind, epoch: p.epoch as number, tier: p.tier, recordedAt: p.recorded_at };
  } else if (kind === MAIL_KIND_PROFILE_WANT) {
    if (
      typeof p.owner_user_id !== "string" ||
      !isProfileTier(p.tier) ||
      !Number.isInteger(p.epoch_held)
    ) {
      throw new Error("profile want row names no owner, tier or epoch");
    }
    intent = {
      kind,
      ownerUserId: p.owner_user_id,
      tier: p.tier,
      epochHeld: p.epoch_held as number,
    };
  } else if (kind === MAIL_KIND_PROFILE_CHANGED) {
    if (!Number.isInteger(p.epoch)) throw new Error("profile change row names no epoch");
    intent = { kind, epoch: p.epoch as number };
  } else if (p.pair_code === true) {
    intent = { kind, pairCode: true };
  } else if (p.pair_code !== undefined) {
    throw new Error("profile keys row names a pair_code that is not true");
  } else {
    intent = { kind };
  }
  const request: ProfileMailRequest = {
    mailId: mail_id,
    recipientUserId: recipient_user_id,
    recipientDeviceId: recipient_device_id,
    intent,
  };
  if (payload.envelope === undefined) return { request, sealed: null };
  if (typeof payload.envelope !== "string" || payload.envelope === "") {
    throw new Error("profile mail row carries an unreadable envelope");
  }
  return {
    request,
    sealed: {
      mail_id,
      recipient_user_id,
      recipient_device_id,
      kind,
      envelope: payload.envelope,
    },
  };
}

/**
 * The outbox key of a grant's mail: the record it stands for (its time included), so a grant
 * recorded again is a new row — and a row that ends unsent names, by this key
 * alone, the one record that goes with it (`profileMailOfClosedRow`).
 */
export function grantMailKey(
  g: { epoch: number; recipientDeviceId: string; tier: ProfileTier },
  recordedAt: string,
): string {
  return `profile.grant:${g.epoch}:${g.recipientDeviceId}:${g.tier}:${recordedAt}`;
}

/**
 * The outbox key of one device's copy of a want, as the part every copy of that ask shares
 * (`prefix`, `suffix`: the ask and its time) around the device it goes to.
 */
export function wantMailKey(
  w: { ownerUserId: string; tier: ProfileTier; epochHeld: number },
  askedAt: string,
): { prefix: string; suffix: string; of: (recipientDeviceId: string) => string } {
  const prefix = `profile.want:${w.ownerUserId}:${w.tier}:${w.epochHeld}:`;
  const suffix = `:${askedAt}`;
  return { prefix, suffix, of: deviceId => `${prefix}${deviceId}${suffix}` };
}

/** A profile mail's row at its final end, as far as its record needs it. */
export interface ClosedProfileMail {
  kind: ProfileMailKind;
  recipientUserId: string;
  recipientDeviceId: string;
  /** The row's outbox key: which record of that device the row stood for. */
  idempotencyKey: string;
}

/**
 * The profile mail a row carries, on either plane (the account plane's device mail, the
 * delivery plane's `dm.control` deposit), or null for any other row. Read where a row is
 * closed for good, so the one consequence — its record goes with it — is the same whichever
 * plane the mail was queued on (`ProfileDistribution.mailRefused`).
 */
export function profileMailOfClosedRow(row: {
  op: string;
  payload: string;
  idempotency_key: string;
}): ClosedProfileMail | null {
  if (row.op !== PROFILE_MAIL_OP && row.op !== DM_CONTROL_OP) return null;
  const p = JSON.parse(row.payload) as Record<string, unknown>;
  const account = row.op === PROFILE_MAIL_OP;
  const kind = account
    ? isProfileMailKind(p.kind)
      ? p.kind
      : null
    : typeof p.type === "string"
      ? profileMailKindOfDeposit(p.type)
      : null;
  if (kind === null) return null;
  const recipientUserId = account ? p.recipient_user_id : p.peer_user_id;
  const recipientDeviceId = account ? p.recipient_device_id : p.to_device_id;
  if (typeof recipientUserId !== "string" || typeof recipientDeviceId !== "string") {
    throw new Error("profile mail row names no recipient device");
  }
  return { kind, recipientUserId, recipientDeviceId, idempotencyKey: row.idempotency_key };
}

interface MailOutbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
  /**
   * This account's newest `dm.control` row of `type` bound to `toDeviceId` that
   * nothing has taken yet (PENDING, never attempted, not planned), or null.
   */
  waitingDmControlTo(type: DmEventType, toDeviceId: string, tx: Tx): Promise<string | null>;
  /** Replace a row's payload while it is still PENDING and never attempted; false once claimed. */
  replacePendingPayload(
    tx: Tx,
    outboxId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean>;
  /** The newest untaken `dm.control` row whose key starts with `keyPrefix`, or null. */
  waitingDmControlByKeyPrefix(
    keyPrefix: string,
    tx: Tx,
  ): Promise<{ outbox_id: string; idempotency_key: string } | null>;
  /** Replace a row's payload and key while it is still PENDING and never attempted. */
  replacePendingPayloadAndKey(
    tx: Tx,
    outboxId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ): Promise<boolean>;
}

/** The `dm.control` types a profile mail travels as on the delivery plane. */
const DEPOSIT_TYPE_OF_KIND: Record<ProfileMailKind, DmEventType> = {
  [MAIL_KIND_PROFILE_GRANT]: "profile.grant",
  [MAIL_KIND_PROFILE_WANT]: "profile.want",
  [MAIL_KIND_PROFILE_KEYS]: "profile.keys",
  [MAIL_KIND_PROFILE_CHANGED]: "profile.changed",
};

/** The deposit type a profile mail kind travels as. */
export function depositTypeOfKind(kind: ProfileMailKind): DmEventType {
  return DEPOSIT_TYPE_OF_KIND[kind];
}

/** The device-mail kind a profile deposit stands for, or null for any other event type. */
export function profileMailKindOfDeposit(type: string): ProfileMailKind | null {
  for (const [kind, t] of Object.entries(DEPOSIT_TYPE_OF_KIND)) {
    if (t === type) return kind as ProfileMailKind;
  }
  return null;
}

/**
 * Where a piece of profile mail is queued. The plane is decided
 * once, at the enqueue, by `relationOf` (a `profile.want` by `wantRelationOf`):
 *
 * - `none` — no relation this device holds: nothing is queued, on either plane.
 * - `account` — a member of a PUBLIC group who is not a contact: the device mail as
 *   before (a private group's co-member is `delivery`: a `co_member`
 *   record, its pair doors), its intent in the row and its bytes made and sealed when it is sent.
 * - `delivery` — a contact or an own device: a `dm.control` deposit bound to
 *   that one device. The scheduler fixes a deposit's plaintext at its plan step
 *   and seals each copy just in time on the session it sends on, so the bytes
 *   are made HERE, from the facts read through this transaction, and a mail that
 *   is moot now is not queued at all (a grant's record is forgotten with it). The bytes rest in the row under this device's own seal only: a
 *   grant carries a profile key, which never sits in a payload in the clear.
 *   What this gives up, stated: a grant queued just before a rotation goes out
 *   for the old epoch; the receiver keeps the newest, and the rotation's own
 *   grants follow.
 */
export interface ProfileMailQueue {
  outbox: MailOutbox;
  relationOf: RelationOf;
  /**
   * `wantRelationOf`: where a `profile.want` goes. A want asks for a key to READ a profile
   * with, so it goes where that profile is read: a contact we asked who has not answered holds
   * no door, and a want to a public-group co-member in that state goes as device mail, as it
   * would with no contact record at all. But it is still sent: an account this device knows
   * only as the author of messages it holds (a former member) is read, never asked, and its
   * want is queued nowhere. Every other kind goes where `relationOf` says: an unasked grant on
   * the account plane would tell the server about the request.
   */
  wantRelationOf: RelationOf;
  /**
   * `profileMailCarried` (planeOf.ts): asked once the relation says `account`. Not carried: not
   * queued, and its record forgotten, as for no relation at all.
   */
  profileMailCarried: ProfileMailCarried;
  ownSeal: Pick<OwnSeal, "seal">;
  /** The facts a mail is made from, read through the enqueue's transaction. */
  readsIn: (tx: Tx) => ProfileMailReads;
  /** A grant that will never be sent was never given. */
  forgetGrant: (req: ProfileMailRequest, tx: Tx) => Promise<void>;
}

/**
 * Queue one piece of profile mail. The idempotency key is the caller's: a grant
 * is one per (device, epoch, tier), a want one per fact, a root mail one per
 * act — so the same intent queued twice owes once. Null: nothing queued — the
 * recipient is no relation of this device's (`none`), or a deposit is moot
 * already (device mail decides that when it is sealed).
 */
export async function enqueueProfileMail(
  tx: Tx,
  queue: ProfileMailQueue,
  req: Omit<ProfileMailRequest, "mailId">,
  idempotencyKey: string,
  /**
   * The row this mail follows (`parent_outbox_id`): a DM request's or accept's
   * grant goes behind the request or accept it belongs to, so it is never sent
   * ahead of it and never left behind when that row is taken back.
   */
  parentOutboxId?: string,
): Promise<{ outbox_id: string; coalesced?: true } | null> {
  const request: ProfileMailRequest = { ...req, mailId: generateUUID() };
  const parent = parentOutboxId ? { parent_outbox_id: parentOutboxId } : {};
  // MUTATION: the want asked of `relationOf` — a want to a requested co-member waits for a door
  //   it never hands us, and its profile stays unread.
  // MUTATION: the want asked of `readRelationOf` — a want goes to a former member this device
  //   knows only from their messages; they refuse it and learn that this account asked.
  const relation =
    req.intent.kind === MAIL_KIND_PROFILE_WANT
      ? await wantRelationOf(queue, req.recipientUserId, tx)
      : await relationOf(queue, req.recipientUserId, tx);
  // No relation: no mail, on either plane. Device mail would name a pair the
  // server does not hold, and there is no door to deposit through. The grant's
  // record goes with it (a grant never sent was never given), so
  // nothing this device keeps says the mail went.
  // MUTATION: `none` read as `account` — the mail is queued as device mail and
  // names a stranger to the server.
  if (relation === "none") {
    await queue.forgetGrant(request, tx);
    logger.info("profile.mail_not_queued", {
      kind: req.intent.kind,
      recipientDeviceId: req.recipientDeviceId,
      reason: "no_relation",
    });
    return null;
  }
  if (relation === "account") {
    // The server carries profile mail only between the people it is owed to; anything else it
    // refuses, after a seal and a round trip, and the row waits at its floor for days.
    // MUTATION: not asked — a want to a member of a group this account left is queued, sealed
    //   and refused.
    if (!(await queue.profileMailCarried(req.recipientUserId, tx))) {
      await queue.forgetGrant(request, tx);
      logger.info("profile.mail_not_queued", {
        kind: req.intent.kind,
        recipientDeviceId: req.recipientDeviceId,
        reason: "not_carried",
      });
      return null;
    }
    // A change notice on the account plane is device mail, which the server refuses for good
    // while this account is incognito (`presence_not_shared`): Ghost Trail queues none there,
    // whoever the recipient. A friend reached through a door is still told, by deposit.
    // MUTATION: not checked here — a ghost's publish queues notices the server refuses.
    if (req.intent.kind === MAIL_KIND_PROFILE_CHANGED && (await queue.readsIn(tx).isIncognito())) {
      logger.info("profile.mail_not_queued", {
        kind: req.intent.kind,
        recipientDeviceId: req.recipientDeviceId,
        reason: "incognito",
      });
      return null;
    }
    return queue.outbox.enqueue(tx, {
      op: PROFILE_MAIL_OP,
      idempotency_key: idempotencyKey,
      payload: mailPayload(request),
      ...parent,
    });
  }
  const made = await profileMailBytes(request, queue.readsIn(tx));
  if (made.kind === "moot") {
    await queue.forgetGrant(request, tx);
    logger.info("profile.mail_not_queued", {
      kind: req.intent.kind,
      recipientDeviceId: req.recipientDeviceId,
      reason: made.reason,
    });
    return null;
  }
  const type = DEPOSIT_TYPE_OF_KIND[req.intent.kind];
  const payload = {
    type,
    peer_user_id: req.recipientUserId,
    to_device_id: req.recipientDeviceId,
    event_id: newEventId(),
    own_copy: false,
    body: { self_sealed: await queue.ownSeal.seal(made.bytes) },
  };
  // A change notice says only "read my profile again, it is at version v". One
  // still waiting for that device is superseded, not joined: it takes THIS
  // notice (the newest version), so a burst of edits is one deposit — what
  // `hasUnsealedDeviceMail` gives the device mail, whose row is sealed at send.
  // Replaced rather than skipped, because these bytes were made at the enqueue:
  // the waiting row names an older version, which a device already holding it
  // would read as nothing new.
  if (req.intent.kind === MAIL_KIND_PROFILE_CHANGED) {
    const waiting = await queue.outbox.waitingDmControlTo(type, req.recipientDeviceId, tx);
    if (waiting && (await queue.outbox.replacePendingPayload(tx, waiting, payload))) {
      return { outbox_id: waiting, coalesced: true };
    }
  }
  // A pair-code mail carrying a newer server state replaces an older one still waiting for the
  // same device: a burst of rotations is one deposit, the last code, and the older
  // codes never take the device's mailbox. Found by the pair-code key prefix alone, so no root
  // mail (a hand-over's or any other) is ever touched; the row takes the newer key with it.
  const newSeq = seqOfPairCodeMailKey(req.recipientDeviceId, idempotencyKey);
  if (req.intent.kind === MAIL_KIND_PROFILE_KEYS && req.intent.pairCode && newSeq !== null) {
    const waiting = await queue.outbox.waitingDmControlByKeyPrefix(
      pairCodeMailKeyPrefix(req.recipientDeviceId),
      tx,
    );
    const waitingSeq = waiting
      ? seqOfPairCodeMailKey(req.recipientDeviceId, waiting.idempotency_key)
      : null;
    if (
      waiting &&
      waitingSeq !== null &&
      waitingSeq < newSeq &&
      (await queue.outbox.replacePendingPayloadAndKey(
        tx,
        waiting.outbox_id,
        idempotencyKey,
        payload,
      ))
    ) {
      logger.info("profile.pair_code_mail_superseded", {
        recipientDeviceId: req.recipientDeviceId,
        from_seq: waitingSeq,
        seq: newSeq,
      });
      return { outbox_id: waiting.outbox_id, coalesced: true };
    }
  }
  return queue.outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: idempotencyKey,
    payload,
    ...parent,
  });
}

/** The hand-over's count of groups to an own device was asked of a plane other than delivery. */
export class OwnHandoverPlaneError extends Error {
  constructor(relation: string) {
    super(`an own device's hand-over must travel on the delivery plane, not ${relation}`);
    this.name = "OwnHandoverPlaneError";
  }
}

/**
 * Queue an own device's word that it took a new device's ask up (`handover.taken`) to that
 * device, bound to it, in the transaction that claims its hand-over and queued before the
 * hand-over's root mail, so it normally reaches the new device first. Not always: the word has no
 * order key and the root mail has one (`control:profile.keys:<self>`), so the two can pass each
 * other in planning and sealing. A word that lands after the root is harmless: the root is
 * already held, and the profile row no longer waits. An empty control: what it says is that it
 * was sent. An own
 * device is reached through an own door: any other plane is a wiring fault, thrown by name.
 */
export async function enqueueOwnHandoverTaken(
  tx: Tx,
  queue: ProfileMailQueue,
  to: { selfUserId: string; deviceId: string },
  idempotencyKey: string,
): Promise<{ outbox_id: string }> {
  const relation = await relationOf(queue, to.selfUserId, tx);
  if (relation !== "delivery") throw new OwnHandoverPlaneError(relation);
  return queue.outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: idempotencyKey,
    payload: {
      type: "handover.taken",
      peer_user_id: to.selfUserId,
      to_device_id: to.deviceId,
      event_id: newEventId(),
      own_copy: false,
      body: {},
    },
  });
}

/**
 * Queue the count of groups a hand-over carried (`handover.groups`, decision N4) to one own
 * device, bound to it, beside the root mail, with how many parts its history-key package has
 * (`key_parts`, zero included: without it "no keys" and "not yet" are the same silence). A
 * fixed-size JSON control: nothing that grows with the contacts or the groups. An own device is
 * reached through an own door: any other plane is a wiring fault, thrown by name.
 */
export async function enqueueOwnHandoverGroups(
  tx: Tx,
  queue: ProfileMailQueue,
  to: { selfUserId: string; deviceId: string },
  groups: number,
  keyParts: number,
  idempotencyKey: string,
): Promise<{ outbox_id: string }> {
  const relation = await relationOf(queue, to.selfUserId, tx);
  if (relation !== "delivery") throw new OwnHandoverPlaneError(relation);
  return queue.outbox.enqueue(tx, {
    op: DM_CONTROL_OP,
    idempotency_key: idempotencyKey,
    payload: {
      type: "handover.groups",
      peer_user_id: to.selfUserId,
      to_device_id: to.deviceId,
      event_id: newEventId(),
      own_copy: false,
      // MUTATION: `key_parts` left out when zero — the new phone waits for parts that never come.
      body: { groups, key_parts: keyParts },
    },
  });
}

/**
 * The outbox key prefix of the pair-code mails to one own device. Its own prefix,
 * apart from a hand-over's (`…:handover:`) and any other root mail's (`…:<why>:<second>`), so a
 * newer pair-code mail replaces only an older pair-code mail, never a root.
 */
export function pairCodeMailKeyPrefix(deviceId: string): string {
  return `profile.keys:${deviceId}:pair-code-seq:`;
}

/** The outbox key of the pair-code mail to one own device carrying the server state at `seq`. */
export function pairCodeMailKey(deviceId: string, seq: number): string {
  return `${pairCodeMailKeyPrefix(deviceId)}${seq}`;
}

/** The seq a pair-code mail's key names, or null for any other key. */
function seqOfPairCodeMailKey(deviceId: string, key: string): number | null {
  const prefix = pairCodeMailKeyPrefix(deviceId);
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  return /^[1-9][0-9]*$/.test(rest) ? Number(rest) : null;
}

/** The outbox key prefix of one hand-over's rows to one own device (`<prefix>root|groups`). */
export function ownHandoverKeyPrefix(deviceId: string, handoverId: string): string {
  return `profile.keys:${deviceId}:handover:${handoverId}:`;
}

/** Whether a closed `profile.keys` row was part of a hand-over (and not a rotation's root mail). */
export function isOwnHandoverKey(idempotencyKey: string, deviceId: string): boolean {
  return idempotencyKey.startsWith(`profile.keys:${deviceId}:handover:`);
}

/** `relationOf`, named at its call so the one decider is visible where it is asked. */
function relationOf(queue: ProfileMailQueue, recipientUserId: string, tx: Tx) {
  return queue.relationOf(recipientUserId, tx);
}

/** `wantRelationOf`, named at its call: where a want, which asks for a key to read with, goes. */
function wantRelationOf(queue: ProfileMailQueue, recipientUserId: string, tx: Tx) {
  return queue.wantRelationOf(recipientUserId, tx);
}

export interface PrepareProfileMailDeps {
  selfUserId: string;
  selfDeviceId: () => Promise<string>;
  keys: Pick<ProfileKeyRepository, "getOwnFresh">;
  /** The audience entry of one account NOW, or null. */
  audienceOf: (userId: string) => Promise<AudienceEntry | null>;
  /**
   * This account's pair code as the server last held it: the code ("" for
   * none) and the settings-topic seq it stood at; seq 0 when no server state is known here (a
   * code drawn and not yet accepted is no one's to hand on).
   */
  pairCode: () => Promise<PairCodeAtSeq>;
  /** Whether this account is incognito (Ghost Trail) NOW: a change notice is mail nobody asked for. */
  isIncognito: () => Promise<boolean>;
  directCrypto: Pick<DirectMessageCrypto, "deviceTarget" | "sealToDevices" | "commitSessions">;
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  /** This device's clock: what every session write records its time on. */
  deviceNowMs: () => number;
}

/**
 * Whether a mail ALREADY SEALED has become moot before it is sent.
 * Only a grant can, and for the facts that make an unsealed one moot, read again at each try:
 *   - a rotation since made the owner's current epoch another — the rotation queued a grant for
 *     that one, so this one would only take a slot in the recipient's mailbox;
 *   - the audience no longer gives the recipient this tier, or anything: the join request it
 *     was made for ended (answered, rejected, withdrawn), a block, a departure. A grant must
 *     never leave for an account the table no longer gives it to;
 *   - the record it stands for is gone: forgotten, or replaced by a newer grant to the same
 *     device (a new request, a want answered again), which says it instead.
 * A change notice too, by the audience facts its seal read: owed only to a holder still in the
 * audience with no block between. Sealed, it waited (for a shared conversation, say) and was
 * sent again after the recipient had left or been blocked.
 * A sealed mail already stepped the session; dropping it is safe — the recipient reads a later
 * message with this one's number skipped. Kept, it was tried for ever. Every other kind says
 * the same thing whenever it is sent.
 * MUTATION: the epoch alone — a grant for a request that ended is retried until the next rotation.
 */
export async function mootOfSealedProfileMail(
  req: ProfileMailRequest,
  deps: {
    selfUserId: string;
    keys: Pick<ProfileKeyRepository, "getOwnFresh" | "grantedOutAt">;
    /** The audience entry of one account NOW, or null. */
    audienceOf: (userId: string) => Promise<AudienceEntry | null>;
  },
): Promise<ProfileMailMoot | null> {
  const intent = req.intent;
  if (intent.kind === MAIL_KIND_PROFILE_CHANGED) {
    // MUTATION: not judged — a sealed notice goes to someone who left, or was blocked.
    const entry = await deps.audienceOf(req.recipientUserId);
    if (!entry) return "not-in-audience";
    return entry.blocked ? "blocked" : null;
  }
  if (intent.kind !== MAIL_KIND_PROFILE_GRANT) return null;
  const own = await deps.keys.getOwnFresh(deps.selfUserId);
  // No root here at all is not a statement about the epoch: the bytes are already sealed.
  if (own && own.epoch !== intent.epoch) return "epoch-superseded";
  const entry = await deps.audienceOf(req.recipientUserId);
  if (!entry) return "not-in-audience";
  if (entry.tier !== intent.tier) return "audience-changed";
  const recordedAt = await deps.keys.grantedOutAt({
    epoch: intent.epoch,
    recipientUserId: req.recipientUserId,
    recipientDeviceId: req.recipientDeviceId,
    tier: intent.tier,
  });
  return recordedAt === intent.recordedAt ? null : "grant-superseded";
}

/** The facts a profile mail is made from, read where the caller reads. */
export interface ProfileMailReads {
  selfUserId: string;
  selfDeviceId: () => Promise<string>;
  /** This account's own profile root, or null when this device holds none. */
  ownKey: () => Promise<OwnProfileKey | null>;
  audienceOf: (userId: string) => Promise<AudienceEntry | null>;
  pairCode: () => Promise<PairCodeAtSeq>;
  isIncognito: () => Promise<boolean>;
}

/** The pair code at the server's seq it stood at; `{code: "", seq: 0}` says nothing. */
export interface PairCodeAtSeq {
  code: string;
  seq: number;
}

/** The settings row's pair code columns (migrations 0305, 0307). */
export interface PairCodeRow {
  invite_code: string | null;
  invite_code_seq: number | null;
  invite_code_awaited: number;
}

/**
 * What a mail may say of the pair code: the code with its server seq, or nothing (seq 0) when
 * this device knows no server state — a code drawn here and not yet accepted is handed to no one.
 */
export function pairCodeAtSeq(row: PairCodeRow | null): PairCodeAtSeq {
  // Awaited: the server holds a code this device has not received; a mail
  // now would say "no code" at that seq. It says nothing.
  // MUTATION (awaited not read): a sibling takes "no code" over the rotation it waits for.
  if (!row || row.invite_code_seq === null || row.invite_code_awaited === 1) {
    return { code: "", seq: 0 };
  }
  return { code: row.invite_code ?? "", seq: row.invite_code_seq };
}

/**
 * What a piece of profile mail says, as bytes — or why it is moot. The facts are
 * read through `deps`: fresh reads at the seal of a device mail, the caller's
 * transaction at the enqueue of a deposit (`ProfileMailQueue`).
 */
export async function profileMailBytes(
  req: ProfileMailRequest,
  deps: ProfileMailReads,
): Promise<{ kind: "moot"; reason: ProfileMailMoot } | { kind: "bytes"; bytes: Uint8Array }> {
  const intent = req.intent;
  if (intent.kind === MAIL_KIND_PROFILE_KEYS && req.recipientUserId !== deps.selfUserId) {
    return { kind: "moot", reason: "not-an-own-device" };
  }
  const selfDeviceId = await deps.selfDeviceId();

  let bytes: Uint8Array;
  if (intent.kind === MAIL_KIND_PROFILE_GRANT) {
    const entry = await deps.audienceOf(req.recipientUserId);
    if (!entry) return { kind: "moot", reason: "not-in-audience" };
    if (entry.tier !== intent.tier) return { kind: "moot", reason: "audience-changed" };
    const own = await deps.ownKey();
    if (!own) return { kind: "moot", reason: "nothing-to-send" };
    if (own.epoch !== intent.epoch) return { kind: "moot", reason: "epoch-superseded" };
    bytes = encodeProfileGrant({
      ownerUserId: deps.selfUserId,
      ownerDeviceId: selfDeviceId,
      recipientUserId: req.recipientUserId,
      recipientDeviceId: req.recipientDeviceId,
      tier: intent.tier,
      epoch: own.epoch,
      key: deriveProfileKey(own.root, intent.tier, deps.selfUserId, own.epoch),
      versionHint: own.version,
    });
  } else if (intent.kind === MAIL_KIND_PROFILE_CHANGED) {
    // Still owed only to a holder still in the audience, with no block between, while
    // the account shows itself — the same facts the queueing read, read again now.
    const entry = await deps.audienceOf(req.recipientUserId);
    if (!entry) return { kind: "moot", reason: "not-in-audience" };
    if (entry.blocked) return { kind: "moot", reason: "blocked" };
    // Ghost Trail: a friend is still told; no one else.
    if (!isFriendEntry(entry) && (await deps.isIncognito())) {
      return { kind: "moot", reason: "incognito" };
    }
    const own = await deps.ownKey();
    if (!own) return { kind: "moot", reason: "nothing-to-send" };
    // A rotation happened meanwhile: its grants (version hint included) say it instead.
    if (own.epoch !== intent.epoch) return { kind: "moot", reason: "epoch-superseded" };
    bytes = encodeProfileChanged({
      ownerUserId: deps.selfUserId,
      ownerDeviceId: selfDeviceId,
      recipientUserId: req.recipientUserId,
      recipientDeviceId: req.recipientDeviceId,
      epoch: own.epoch,
      // The version NOW, not at the enqueue: a row that waited behind a later
      // publish says the later one, and one notice answers both.
      version: own.version,
    });
  } else if (intent.kind === MAIL_KIND_PROFILE_WANT) {
    bytes = encodeProfileWant({
      requesterUserId: deps.selfUserId,
      requesterDeviceId: selfDeviceId,
      ownerUserId: intent.ownerUserId,
      tierWanted: intent.tier,
      epochHeld: intent.epochHeld,
    });
  } else {
    // The root and the pair code, nothing that grows with the contacts: theirs are in the
    // keyring object (profileKeyring.ts), which a device that holds the root reads. The pair
    // code travels with the seq the server accepted it at, so a sibling takes only a newer one; a pair-code mail goes without a root when this device holds none.
    const own = await deps.ownKey();
    const pair = await deps.pairCode();
    if (!own && !(intent.pairCode && pair.seq > 0)) {
      return { kind: "moot", reason: "nothing-to-send" };
    }
    bytes = encodeOwnRoot({
      root: own ? { key: own.root, epoch: own.epoch, version: own.version } : null,
      pairCode: pair.code,
      pairCodeSeq: pair.seq,
    });
  }
  return { kind: "bytes", bytes };
}

/**
 * Seal the mail a row owes — or say why it is moot. The session is stepped and
 * the envelope stored in the row in ONE transaction (`store`), so the message
 * exists exactly when the state that produced it does; the anchor is raised
 * after that commits.
 */
export async function prepareProfileMail(
  req: ProfileMailRequest,
  store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
  deps: PrepareProfileMailDeps,
): Promise<PreparedProfileMail> {
  const intent = req.intent;
  // Device mail: a change notice queued before Ghost Trail was turned on is dropped before it is
  // sealed, a friend's too — the server refuses every one while the account is incognito.
  // MUTATION: left to `profileMailBytes` — a friend's queued notice is sealed and refused.
  if (intent.kind === MAIL_KIND_PROFILE_CHANGED && (await deps.isIncognito())) {
    return { kind: "moot", reason: "incognito" };
  }
  const made = await profileMailBytes(req, {
    selfUserId: deps.selfUserId,
    selfDeviceId: deps.selfDeviceId,
    ownKey: () => deps.keys.getOwnFresh(deps.selfUserId),
    audienceOf: deps.audienceOf,
    pairCode: deps.pairCode,
    isIncognito: deps.isIncognito,
  });
  if (made.kind === "moot") return made;
  const bytes = made.bytes;

  // Under the suite of the session each envelope is sealed in.
  const plaintext = (suite: number) => sealLabelled(labelOfKind(intent.kind), bytes, suite);
  // The seal, its commit and its anchor raise in the device's send lane: a deposit seal
  // to the same device committing between this commit and its raise would leave the session two
  // sends ahead of its anchor. Every retry inside it: each one loads the session again.
  // MUTATION: no lane — a profile mail and a deposit seal commit a gap of two.
  const outcome = await namedWaitIfNoSharedConversation(() =>
    inSessionSendLane(deps.selfUserId, req.recipientUserId, req.recipientDeviceId, () =>
      retryOnConcurrentStateWrite(
        async (): Promise<PreparedProfileMail> => {
          const { target } = await deps.directCrypto.deviceTarget(
            req.recipientUserId,
            req.recipientDeviceId,
          );
          if (!target) return { kind: "moot", reason: "device-gone" };
          const nowMs = deps.deviceNowMs();
          const nowIso = new Date(nowMs).toISOString();
          const sealed = await deps.directCrypto.sealToDevices({
            targets: [target],
            plaintext,
            nowIso,
            nowMs,
          });
          const envelope = sealed.envelopes.get(req.recipientDeviceId);
          if (!envelope) {
            const refused = sealed.refused.find(r => r.deviceId === req.recipientDeviceId);
            if (refused?.reason === "not-published") {
              throw new ProfileMailRecipientNotPublished(req.recipientDeviceId);
            }
            throw new Error(
              `profile mail could not be sealed: ${refused?.reason ?? "no envelope"}`,
            );
          }
          const wire: ProfileMailWire = {
            mail_id: req.mailId,
            recipient_user_id: req.recipientUserId,
            recipient_device_id: req.recipientDeviceId,
            kind: intent.kind,
            envelope: toBase64(envelope),
          };
          const raise = await deps.db.runInTransaction(async tx => {
            const raiseAnchors = await deps.directCrypto.commitSessions(
              tx,
              sealed.sessions,
              nowIso,
            );
            await store(tx, { ...mailPayload(req), envelope: wire.envelope });
            return raiseAnchors;
          });
          await raise();
          return { kind: "sealed", wire };
        },
        (err, attempt) =>
          logger.info("profile.mail_state_moved", {
            attempt,
            detail: err.message,
            kind: intent.kind,
          }),
      ),
    ),
  );
  return outcome;
}

/**
 * Fetching the recipient's roster or keys is refused when this account shares
 * no conversation with it. That is a fact the shared conversation
 * will change, so the mail waits for it by name instead of failing as an
 * unknown error and spending attempts.
 */
async function namedWaitIfNoSharedConversation<T>(seal: () => Promise<T>): Promise<T> {
  try {
    return await seal();
  } catch (err) {
    if (err instanceof NoSharedConversationError) {
      throw new ProfileMailNoSharedConversation(err.message);
    }
    throw err;
  }
}

/**
 * What a labelled mail plaintext holds, for the receiver: the bytes under the
 * kind's own label, naming the suite of the session that opened it.
 */
export function openMailPlaintext(
  kind: ProfileMailKind,
  plaintext: Uint8Array,
  sessionSuite: number,
): Uint8Array {
  return openLabelled(plaintext, labelOfKind(kind), sessionSuite);
}
