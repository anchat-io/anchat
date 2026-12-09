/**
 * Which outbox writes must reach the server in the order they were made, and what "the same thing" means for each.
 *
 * A write that SETS a state — a mute, a pin, a setting, a Ghost Trail
 * exception, a reaction — is answered by the last one the server applies. The
 * server does not compare: `conversation-mute` is an unguarded upsert and
 * `conversation-unmute` a delete, `user-settings-update` writes the columns it
 * names. Their order is the order they ARRIVE in, and the router keeps the
 * socket's order for them (`runsInOrder`, rpc-router) on the one assumption that
 * the outbox never sends a later write before an earlier one has been answered.
 * `conversation-privacy-exception-set` says so in as many words: "a device's
 * own decisions are known to it by construction: its outbox runs in order"
 * (migration 0148).
 *
 * The outbox did not hold it. A row that failed retryably went back to PENDING
 * with a `next_attempt_at`, and the selector skipped it — so the NEXT write of
 * the same thing was due, and sent, ahead of it. The older decision then landed
 * last and won: a grant retried after its own revoke put the exception back, on
 * every device.
 *
 * The end state is a key on the row. A write that sets state carries an
 * `order_key`: the thing it sets. A row is not sent while an OLDER row of the
 * same key (same account, earlier insertion) is unsettled — waiting in backoff,
 * in flight, or parked until the next boot. Rows of any other key, in the same
 * conversation or any other, are not held by it: this is no head-of-line block
 * across a lane, only across one thing's own history.
 *
 * It is a property of the row, written when the row is, and read by SQL
 * (`OutboxRepository`), because the selector, the drain's count and the claim
 * must all answer the same question and a rule restated in the flusher is a
 * rule one reader forgets.
 *
 * This orders ONE device's history of a value. Across devices of the account
 * (or admins of a group) the server judges each write by what its device knew
 * (`base_seq`): outboxVersion.ts.
 */

import { MAIL_KIND_PROFILE_CHANGED, MAIL_KIND_PROFILE_GRANT } from "@/data/crypto/v2/profileGrant";

type Payload = Record<string, unknown>;

/** The string field `name` of `payload`: its absence is a bug in the caller, said at enqueue. */
function subject(op: string, payload: Payload, name: string): string {
  const value = payload[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`outbox order key: ${op} payload has no ${name}`);
  }
  return value;
}

/** The order key of every write of the account's pair code. */
export const PAIR_CODE_ORDER_KEY = "pair-code";

/**
 * A `user-settings.update`'s key: the pair code's when it writes the code, the
 * settings' otherwise. A write naming the code AND other fields would set two
 * values under one key, so it is refused at enqueue, inside the caller's
 * transaction.
 */
function settingsUpdateKey(op: string, payload: Payload): string {
  const changes = payload.changes;
  if (typeof changes !== "object" || changes === null || !("invite_code" in changes)) {
    return "user-settings";
  }
  // MUTATION: the code keyed with the settings again — a clear waiting on the budget
  // holds every later setting, or a settings write overtakes a waiting rotation.
  if (Object.keys(changes).length !== 1) {
    throw new Error(`outbox order key: ${op} names invite_code beside other fields`);
  }
  return PAIR_CODE_ORDER_KEY;
}

/**
 * One family per thing a write sets. `key` names the thing, so two writes of a
 * family are ordered only when they set the same one: a mute of conversation A
 * never waits for a mute of conversation B, nor a mute for a pin.
 */
const FAMILIES: Record<string, (op: string, payload: Payload) => string | null> = {
  // The account's settings: one key. Fields are sparse columns of one row; two
  // writes of different fields could be told apart, but a user changing settings
  // is nowhere near a rate where a second round trip costs.
  //
  // The pair code is a value of its own: its writes are charged to a
  // budget of 10 an hour (`pair_code_budget`), and a refused one waits the hour
  // out. Under the settings' key that wait held every later setting behind it. So
  // a write of the code — a rotation, or the update that clears it — is keyed
  // `pair-code`, and a settings write never names the code beside other fields
  // (Invite Only switched off is two rows: the switch, then the clear).
  "user-settings.update": settingsUpdateKey,
  "user-settings.rotate-stealth-code": () => PAIR_CODE_ORDER_KEY,
  // The profile's blobs: one family per account. Fields are
  // names, the values come from the local row when the row is sent, so two rows
  // are redundant rather than conflicting; the order still keeps a retry of an
  // older row from landing after a newer one's version.
  "profile.publish": (op, p) => `profile:${subject(op, p, "user_id")}`,
  // The own-device keyring: the row names nothing and reads the keys when it flushes, so a
  // second row is redundant, not conflicting; the order keeps an older retry from landing after a newer.
  "keyring.publish": (op, p) => `keyring:${subject(op, p, "user_id")}`,
  // The own avatar's upload: the account's avatar is what the last upload to
  // land set, so two uploads of the account go in order. A newer choice takes an older
  // pending one back in its own transaction, so they coexist only while the older one is
  // already in the air; the key keeps a newer upload from running ahead of an older one that
  // is waiting in backoff, which is the whole of this family's job.
  "avatar.upload": (op, p) => `avatar:${subject(op, p, "user_id")}`,
  "username.set": (op, p) => `username:${subject(op, p, "user_id")}`,
  // The development tier switch (the development namespace only): the account's tier is
  // what the last switch to land set, so two switches of the account go in order.
  "subscription.tier-switch": (op, p) => `tier-switch:${subject(op, p, "user_id")}`,
  "device.rename": (op, p) => `device-name:${subject(op, p, "device_id")}`,

  // A conversation's mute, pin, folder and background are the account's own
  // records: `account-record.put` / `.delete`, keyed per record.
  "conversation.update": (op, p) => `conversation:${subject(op, p, "conversation_id")}`,
  // The exception row is one per (conversation, member) holding every feature's
  // flag; each write carries only the flag that changed, so they all key to it.
  "conversation.privacy-exception-set": (op, p) =>
    `privacy-exception:${subject(op, p, "conversation_id")}:${subject(op, p, "user_id")}`,

  // A block and its unblock set one value, the pair's: the same key on both
  // halves, per kind. A person's block is the account's record, a
  // person's calls too; a group's stays with its plane, a value of its own.

  // Which of the account's doors show its presence. One value per
  // account (a flags write names door ids only, never a peer), so all of them in order.
  "door.presence-flags": () => "door-presence-flags",
  // Which of the account's doors ring (a call block silences the doors handed to
  // that person). One value per account, as the presence flags, and for their reason: the
  // payload names door ids only, so a key naming the peer would write the pair down on the row.
  "door.ring-flags": () => "door-ring-flags",
  // The account's "don't accept calls", one value held on all its mailboxes.
  "mailbox.rings-off": () => "mailbox-rings-off",
  "block.group": (op, p) =>
    `block:GROUP:${subject(op, p, "user_id")}:${subject(op, p, "conversation_id")}`,
  "block.group-remove": (op, p) =>
    `block:GROUP:${subject(op, p, "user_id")}:${subject(op, p, "conversation_id")}`,

  // A group's ban and its lifting set one value, the person's in that group:
  // the same key on both halves. It is not the block's key: the ban is the group's
  // fact, and the personal block of the same person is a value of its own.
  "group.ban": (op, p) =>
    `group-ban:${subject(op, p, "conversation_id")}:${subject(op, p, "user_id")}`,
  "group.unban": (op, p) =>
    `group-ban:${subject(op, p, "conversation_id")}:${subject(op, p, "user_id")}`,

  "room.update": (op, p) => `room:${subject(op, p, "room_id")}`,
  "room.delete": (op, p) => `room:${subject(op, p, "room_id")}`,
  "participant.promote": (op, p) =>
    `member-role:${subject(op, p, "conversation_id")}:${subject(op, p, "target_user_id")}`,
  "participant.demote": (op, p) =>
    `member-role:${subject(op, p, "conversation_id")}:${subject(op, p, "target_user_id")}`,

  "message.pin": (op, p) => `message-pin:${subject(op, p, "message_id")}`,
  "message.unpin": (op, p) => `message-pin:${subject(op, p, "message_id")}`,
  // Edits only: the server keeps the version it commits last. A delete is final
  // and a later-landing edit is refused by its own guard (message-edit
  // `notDeleted`), so it is not ordered (see UNORDERED).
  "message.edit": (op, p) => `message-edit:${subject(op, p, "message_id")}`,
  "reaction.add": (op, p) => `reaction:${subject(op, p, "message_id")}`,
  "reaction.remove": (op, p) => `reaction:${subject(op, p, "message_id")}`,

  // Device mail sets nothing, but for two kinds. A profile change notice says "my profile is at version v" to one device, and a profile grant gives it the key of an epoch; device-mail-send keeps only the LAST of
  // each kind to arrive from this device to that one. A notice or grant sealed before a
  // later publish or rotation carries the older version or epoch; retried after the
  // newer one landed, it would replace it and the recipient would stop one behind. So
  // the notices to one device go in order, and so do the grants (a family each: a grant
  // never waits for a notice); every other kind is not ordered.
  "device-mail.send": (op, p) =>
    p.kind === MAIL_KIND_PROFILE_CHANGED
      ? `profile-changed:${subject(op, p, "recipient_device_id")}`
      : p.kind === MAIL_KIND_PROFILE_GRANT
        ? `profile-grant:${subject(op, p, "recipient_device_id")}`
        : null,

  // THE DELIVERY PLANE. A `dm.send` is not keyed: its place is the
  // author's position, assigned at its plan, and what hangs off it (an edit, a
  // reaction, a pin of a message not sent yet) carries its parent link.
  "dm.edit": (op, p) => `message-edit:${subject(op, p, "message_id")}`,
  "dm.react": (op, p) => `reaction:${subject(op, p, "message_id")}`,
  "dm.pin": (op, p) => `message-pin:${subject(op, p, "message_id")}`,
  // Coalesced (`OutboxRepository.replacePending`): a newer receipt of the same
  // conversation replaces one not sent yet.
  "dm.receipt": (op, p) => `receipt:${subject(op, p, "conversation_id")}`,
  // One contact's lifecycle, in the order it was decided: a request, its accept,
  // a close.
  "dm.request": (op, p) => `dm:${subject(op, p, "peer_user_id")}`,
  "dm.accept": (op, p) => `dm:${subject(op, p, "peer_user_id")}`,
  "dm.close": (op, p) => `dm:${subject(op, p, "peer_user_id")}`,
  // A control event that sets a state at the peer goes in order with the next of
  // its type to the same peer; every other control is one act (DM_CONTROL_UNORDERED).
  "dm.control": (op, p) =>
    DM_CONTROL_STATE_TYPES.has(subject(op, p, "type"))
      ? `control:${subject(op, p, "type")}:${subject(op, p, "peer_user_id")}`
      : null,
  // THE GROUP OPS. The same keys as a DM's — what an edit, a
  // reaction or a pin sets is the message's — and the group's own: a receipt
  // coalesces per conversation, and a revocation of doors is deliberately
  // unkeyed (as `door.revoke`).
  "grp.edit": (op, p) => `message-edit:${subject(op, p, "message_id")}`,
  "grp.react": (op, p) => `reaction:${subject(op, p, "message_id")}`,
  "grp.pin": (op, p) => `message-pin:${subject(op, p, "message_id")}`,
  "grp.receipt": (op, p) => `group-receipt:${subject(op, p, "conversation_id")}`,
  // THE GROUP LOG: one device's changes to one private group go in order, so
  // the CAS it loses is to another device, never to itself. The key names the group's
  // conversation, which the log never sees. The duties the device schedules on its own clock
  // (a rekey, a key rotation: `lane: "duty"`, GroupLogWriter.GROUP_LOG_DUTY_LANE) wait on
  // purpose for minutes or hours and have a lane of their own: they never hold a change the
  // person made.
  "grp.log-append": (op, p) =>
    p.lane === "duty"
      ? `group-log-duty:${subject(op, p, "conversation_id")}`
      : `group-log:${subject(op, p, "conversation_id")}`,
  // A record is compare-and-set on its version; one device never races itself.
  "account-record.put": (op, p) => `record:${subject(op, p, "record_id")}`,
  "account-record.delete": (op, p) => `record:${subject(op, p, "record_id")}`,
  // `door.revoke` is NOT keyed: an order key naming the
  // peer is one more place a pair is written down, and a revoke only closes — an
  // older one landing late closes the same doors again.
  // The account's sealed intro records: one record per publish, and
  // one value per FORM: a username record waiting for the
  // rename it is sealed for (its parent) never holds a code record. The payload
  // names no account (the selector orders within the row's own account; on a
  // phone, keyed on a `user_id` the payload never had, every publish threw).
  // The server orders what lands (DIRECTORY_RECORD_STALE); this keeps one
  // device's own publishes of a form from overtaking each other.
  "directory.publish": (op, p) => {
    const form = (p.record as { form?: unknown } | undefined)?.form;
    if (typeof form !== "string" || form === "") {
      throw new Error(`outbox order key: ${op} payload names no record form`);
    }
    return `directory-publish:${form}`;
  },
};

/**
 * The `dm.control` types that set a state at the peer: a later one
 * replaces an earlier one, so they go in order per (type, peer).
 */
const DM_CONTROL_STATE_TYPES: ReadonlySet<string> = new Set([
  "privacy.exempt",
  "door.handover",
  // Profile mail on the delivery plane: the rule `device-mail.send` keeps
  // for its profile kinds. A grant or a change notice sealed before a later
  // rotation or publish carries the older epoch or version; retried after the
  // newer one landed, it would arrive last and the contact would stop one
  // behind. A key hand-over the same, for its epoch.
  "profile.grant",
  "profile.changed",
  "profile.keys",
]);

/**
 * The `dm.control` types that are one act each, and why no order is needed.
 * Said, not left out: `tests/specs/outbox-order.test.ts` holds every control
 * type the catalogue names to one of the two lists.
 */
export const DM_CONTROL_UNORDERED: Readonly<Record<string, string>> = {
  "profile.want": "a request to be answered; asking twice is answered twice, harmlessly",
  "tier.changed": "a hint to read the contact's door.profile again: the read is the state",
  "wallets.want": "a request to be answered",
  "handover.taken": "a word that a hand-over began: the first one recorded stands",
  "handover.groups": "one count per hand-over, the larger of two sources standing",
  "archive.keys": "a snapshot of keys; a store keyed on the key's hash absorbs any order",
  wallets: "the answer to the last want: the newest one read is the state",
  "retry.request": "one request, dedup'd on its event id",
  "retry.resend": "one answer, dedup'd on its event id",
  "retry.decline": "one answer, dedup'd on its event id",
  "session.confirm": "one confirmation of one session",
  "account.vanishing": "one act, never repeated or undone",
  "attachment.caps-want": "a request to be answered; asking twice is answered twice, harmlessly",
  "attachment.caps": "fresh caps of one file: any answer opens it, the newest held is used",
  "calls.seen": "ids of calls seen: marking one already seen marks nothing, in any order",
  "call.ring-word": "one ring's end, said once: a missed row already taken back takes nothing",
};

/** Every `dm.control` type the catalogue names, ordered or not. */
export const DM_CONTROL_TYPES: readonly string[] = [
  ...DM_CONTROL_STATE_TYPES,
  ...Object.keys(DM_CONTROL_UNORDERED),
];

/** The ops whose writes are ordered by a key (see FAMILIES). */
export const ORDERED_OPS: ReadonlySet<string> = new Set(Object.keys(FAMILIES));

/**
 * The key of a write, or null when it sets no state. Throws when a payload
 * lacks the field that names what it sets: a write that cannot say what it
 * overwrites cannot be ordered, and the enqueue — inside the caller's
 * transaction, so nothing is written — is where that bug is cheapest to see.
 */
export function orderKeyOf(op: string, payload: Payload): string | null {
  const family = FAMILIES[op];
  return family ? family(op, payload) : null;
}

/**
 * The ops the router keeps in socket order (`runsInOrder`) that are NOT keyed
 * above, and why. Said, not left out: `tests/specs/outbox-order.test.ts` reads
 * `runsInOrder` and fails on an op that is in neither place, so a new
 * state-setting op cannot be added to the router and forgotten here.
 */
export const UNORDERED: Readonly<Record<string, string>> = {
  "door.revoke":
    "a revocation is monotonic (closed stays closed, an unblock hands NEW doors), and an order key would name the peer the doors were handed to",
  "roster.publish":
    "a link of the account's roster chain: versioned, one in flight (rosterOpInFlight)",
  "device.revoke":
    "a link of the account's roster chain: versioned, one in flight (rosterOpInFlight)",
  "device.approve":
    "a link of the account's roster chain: versioned, one in flight (rosterOpInFlight)",
  "recovery.complete": "sent directly, not through the outbox",
  "device.bind": "sent directly, not through the outbox",
  "message.delete":
    "final: a later-landing edit of a deleted message is refused by the server (message-edit notDeleted)",
  "message.delete-bulk": "final, like message.delete; it names many messages, which one key cannot",
  "space.mute": "sent directly, not through the outbox",
  "space.stage": "sent directly, not through the outbox",
  "space.hand": "sent directly, not through the outbox",
  "account.vanish": "one act, never repeated or undone",
  "nft.reconcile":
    "reads the chain when it runs; the last one sent sees everything an earlier one would (a new ask coalesces into a waiting one)",
  "storage.clear-attachments": "one act: marks what exists when it runs",
  "report.create": "one report, no state: each is its own, keyed by its id",
  "attachment.reserve":
    "sent directly by the upload job, not through the outbox; a reservation is keyed by its attachment id and judged in its own commit",
};

/**
 * The delivery plane's ops that are NOT keyed, and why. Apart from
 * `UNORDERED`, which answers for the router's list: these never reach the router
 * as RPCs. `tests/specs/outbox-order.test.ts` holds every `dm.*` op to FAMILIES
 * or this list.
 */
export const DM_UNORDERED: Readonly<Record<string, string>> = {
  "grp.send":
    "a message's place is the author's position, assigned at its plan; what hangs off it carries its parent link",
  "grp.delete":
    "final, like message.delete: a later-landing edit of a deleted message is dropped by the receiver",
  "grp.control":
    "one act each (a sender key, an introduction, a state request, an admin-state record): dedup'd on the event id, and the newest of a state is the receiver's to judge by its own version. A key want (`group.key-want`) is a request to be answered: asking twice is answered once, the sender bounds it by its record's ten minutes",
  "dm.send":
    "a message's place is the author's position, assigned at its plan; what hangs off it carries its parent link",
  "dm.delete":
    "final, like message.delete: a later-landing edit of a deleted message is dropped by the receiver",
};
