/**
 * What an overwriting write knew when the user decided it.
 *
 * The outbox orders ONE device's writes of a value (outboxOrder.ts). Across two
 * devices of one account — or two admins of one group — the server applied
 * them in arrival order, so a phone that was offline put an earlier decision
 * back over a later one: B muted offline, A unmuted, B came online, and the
 * chat was muted on both. (Mutes are account records, last-writer-wins on
 * their own clock; the families below still need the server's judgement.)
 *
 * The server now judges each such write by `base_seq`: how far this device had
 * read the write's HOME topic when the user decided. It refuses the write, by
 * name (CONFLICT `stale_write`), when a value it sets was last decided by
 * another decider above that seq, and never holds a decider's own decisions
 * against it (serverless/oramahost/decisions.go). A refused write is not sent
 * again: the device converges to the server's value by reading the topic the
 * refusal names (OutboxFlusher, `outbox.stale_write`).
 *
 * The base is stamped HERE, by the outbox, in the transaction that writes the
 * row — which is the decision's own transaction (every use case enqueues in
 * it), so it is fixed when the user decided, never when the row is sent. Read
 * at send time it would take in whatever this device synced while the row
 * waited, and a stale write would pass as one that knew.
 *
 * WHICH SEQ IS "WHAT THE DEVICE KNEW" (the soundness argument, per family):
 *
 *   - The home topic's cursor (`local_sync_state.last_seq`). It moves only with
 *     the events it applies, in one transaction with them, in order (SyncEngine
 *     `syncTopic`), a snapshot seeds it at the lowest tip read with any of the
 *     rows it holds (`topic_tips`), and it never moves back
 *     (MAX-guarded). So every decision
 *     at or below it has been applied here, and none above it.
 *   - Where the value also reaches this device on ANOTHER topic — a copy on its
 *     feed stamped with the home seq — the device can apply a decision before
 *     its home cursor passes it. Judged by the cursor alone, a write made
 *     knowing that copy would be refused, and the value's next event, equal
 *     in seq to the copy already applied, would lose the row's own LWW compare:
 *     the device would show its refused value for good. So for those families
 *     the base is the higher of the cursor and the row's own `server_seq` on
 *     the home axis, which only an applied event or this device's own ack
 *     moves: conversation.update (conversations), room.update (group_rooms),
 *     participant.promote/demote (the member's participant row), message.edit
 *     (messages) — all fanned to members' feeds.
 *   - The row's seq ALONE is not a version: a row an unmute, an unpin, a
 *     folder delete or a cleared background removed has none; mutes, pins and
 *     settings rows carry none locally; and an own ack can move it (a
 *     message's `markEditSynced` — a conversation's no longer does, since it
 *     hid another admin's earlier change for good). The cursor has none of
 *     those holes.
 *
 * A device's second write of a value made before its first landed carries the
 * same (or a higher) base, below the first's new seq: that is fine, because the
 * server never holds a decider's own decisions against it, and the outbox sends
 * the second only once the first is settled (the outbox's order key). A refused
 * first leaves the other decider's decision standing, so the second, decided
 * on the same stale view, is refused too — unless the device read past it
 * before deciding the second.
 */

import type { Tx } from "@/infrastructure/db";
import { groupAdminsTopic } from "@/data/repositories/GroupBanRepository";
import type { SyncEngine } from "./SyncEngine";
import type { OutboxOpInput } from "./types";

type Payload = Record<string, unknown>;

/** The string field `name` of `payload`: its absence is a bug in the caller, said at enqueue. */
function field(op: string, payload: Payload, name: string): string {
  const value = payload[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`outbox version: ${op} payload has no ${name}`);
  }
  return value;
}

/** The home topic of a write, and the row whose home-axis seq also says what this device knew. */
interface Home {
  topic: string;
  row?: { sql: string; args: string[] };
}

const settings = (op: string, p: Payload): Home => ({
  topic: `user/${field(op, p, "user_id")}/settings`,
});
// A block is the owner's, on the owner's blocks topic: the group block names its
// owner `user_id`, the others a blocker.
const blocks = (op: string, p: Payload, owner: string): Home => ({
  topic: `user/${field(op, p, owner)}/blocks`,
});
const groupAdmins = (op: string, p: Payload): Home => ({
  topic: groupAdminsTopic(field(op, p, "conversation_id")),
});
const conversation = (op: string, p: Payload): Home => ({
  topic: `conversation/${field(op, p, "conversation_id")}`,
});

/**
 * Every write the server judges by `base_seq`, and its home topic — the topic
 * whose seq the server records its decision at (the function's `home`). A
 * function and its entry here are one contract: tests/specs/outbox-version.test.ts
 * holds each to the other.
 */
const VERSIONED: Record<string, (input: OutboxOpInput) => Home> = {
  // Mutes, chat pins, backgrounds, folders and person blocks left this table:
  // they are account records, judged by their own compare-and-set (UNVERSIONED).
  "block.group": i => blocks(i.op, i.payload, "user_id"),
  "block.group-remove": i => blocks(i.op, i.payload, "user_id"),

  "user-settings.update": i => settings(i.op, i.payload),
  "user-settings.rotate-stealth-code": i => settings(i.op, i.payload),

  "conversation.update": i => {
    const conversationId = field(i.op, i.payload, "conversation_id");
    return {
      topic: `conversation/${conversationId}`,
      row: {
        sql: `SELECT server_seq AS seq FROM conversations WHERE conversation_id = ?`,
        args: [conversationId],
      },
    };
  },
  // A room's entity lives on its PARENT group's topic (room-update's home);
  // the outbox row names the parent as its conversation.
  "room.update": i => {
    if (!i.conversation_id) throw new Error("outbox version: room.update names no parent group");
    return {
      topic: `conversation/${i.conversation_id}`,
      row: {
        sql: `SELECT server_seq AS seq FROM group_rooms WHERE room_id = ?`,
        args: [field(i.op, i.payload, "room_id")],
      },
    };
  },
  "participant.promote": i => memberRole(i),
  "participant.demote": i => memberRole(i),
  // A group's ban of a person, on the group's ADMINS' topic: the ban list is secret
  // at the data level, so its events and its decisions are on a topic only the owner and admins
  // read. It reaches a device on that topic alone (no feed copy), so the cursor is the whole of
  // what the device knew.
  "group.ban": i => groupAdmins(i.op, i.payload),
  "group.unban": i => groupAdmins(i.op, i.payload),

  "message.pin": i => conversation(i.op, i.payload),
  "message.unpin": i => conversation(i.op, i.payload),
  "message.edit": i => ({
    ...conversation(i.op, i.payload),
    row: {
      sql: `SELECT server_seq AS seq FROM messages WHERE message_id = ?`,
      args: [field(i.op, i.payload, "message_id")],
    },
  }),
  "reaction.add": i => conversation(i.op, i.payload),
  "reaction.remove": i => conversation(i.op, i.payload),
};

function memberRole(i: OutboxOpInput): Home {
  const conversationId = field(i.op, i.payload, "conversation_id");
  return {
    topic: `conversation/${conversationId}`,
    row: {
      sql: `SELECT server_seq AS seq FROM conversation_participants
             WHERE conversation_id = ? AND user_id = ?`,
      args: [conversationId, field(i.op, i.payload, "target_user_id")],
    },
  };
}

/** The ops whose writes carry `base_seq` (see VERSIONED). */
export const VERSIONED_OPS: ReadonlySet<string> = new Set(Object.keys(VERSIONED));

/**
 * The ordered ops (outboxOrder's FAMILIES) that carry no version from here, and
 * why. tests/specs/outbox-version.test.ts fails on an ordered op in neither.
 */
export const UNVERSIONED: Readonly<Record<string, string>> = {
  "profile.publish":
    "judged by its own compare-and-set, `expected_version`: a publish that lost is rebuilt from the new state by the flusher, never refused as stale (ProfilePublisher)",
  "account-record.put":
    "judged by its own compare-and-set, `expected_version`: a put that lost is merged with the current record by the kind's rule and put again by the flusher, never refused as stale (AccountRecordSync)",
  "account-record.delete":
    "judged by its own compare-and-set, `expected_version`: a delete of a tombstone another device has since written over is moot, and the newer record is fetched (AccountRecordSync)",
  "keyring.publish":
    "judged by its own compare-and-set, `expected_version`: the flusher merges what it lost to and writes again, never refused as stale (ProfileKeyring)",
  "username.set":
    "one writer, and the server's uniqueness decides: a name taken is refused for good (CONFLICT), whatever another device knew",
  "conversation.privacy-exception-set":
    "judged by its own base_seq, a grant only (migration 0148): a revoke always applies, since an exposure is always taken back",
  "device.rename":
    "one writer: a device names only itself (ensureDeviceIdentity), so no other device decides the same value",
  "room.delete":
    "final: an edit of a deleted room is refused by room-update's own guard (no_room), and a delete never needs to know an edit to be meant",
  "subscription.tier-switch":
    "a development tool on the development namespace only: the account's own tier for testing, set by whoever switched it last, whatever another device knew",
  "avatar.upload":
    "not a write the server judges: a storage upload that runs beside the pass and sends no rpc; which avatar the profile names is the publish's own compare-and-set, and a newer pick takes an older pending upload back",
  "device-mail.send":
    "a mailbox, not a decision: only a profile change notice is ordered, per sending and receiving device, and another device of the account mails from its own pair",
  "door.presence-flags":
    "names door ids only, each one device's own door, and sets exactly the ids it names: another device's write sets other doors, never this one's",
  "door.ring-flags":
    "names door ids only, each one device's own door, and sets exactly the ids it names: another device's write sets other doors, never this one's",
  "mailbox.rings-off":
    "the account's calls-off, set whole on every mailbox of the account: the account's `calls-off` record is the value every device reasserts when it serves",
  "directory.publish":
    "any device publishes, and the server orders the records by what it holds itself: stored only under the account's current tag of the form and, for that tag, a later intro door than the held one; anything else is DIRECTORY_RECORD_STALE",
  "dm.edit":
    "a deposit, not a server write: the receiver keeps an edit by its version and the author's position, whatever order the deposits land in",
  "dm.react":
    "a deposit, not a server write: the receiver keeps the newer reaction by the author's clock",
  "dm.pin":
    "a deposit, not a server write: the receiver keeps the newer pin by the author's clock",
  "dm.receipt":
    "a deposit, not a server write: a read position only moves forward at the receiver, and a newer unsent receipt replaces an older one (replacePending)",
  "dm.request":
    "a deposit, not a server write: the relation is the two accounts' records, and each device judges what lands by the contact state it holds",
  "dm.accept":
    "a deposit, not a server write: the relation is the two accounts' records, and each device judges what lands by the contact state it holds",
  "dm.close":
    "a deposit, not a server write: a close ends the generation it names, and a later request opens a new one",
  "dm.control":
    "a deposit, not a server write: a control that sets a state carries its own epoch or version, which the receiver compares",
  // The group ops are deposits too, judged by the members, never by a server position.
  "grp.send":
    "a deposit, not a server write: a message's place is its author's position, sealed in the event",
  "grp.edit":
    "a deposit, not a server write: the receiver keeps an edit by its version and the author's position",
  "grp.delete":
    "a deposit, not a server write: final, and judged by the head's roles at the receiver",
  "grp.react":
    "a deposit, not a server write: the receiver keeps the newer reaction by the author's clock",
  "grp.pin":
    "a deposit, not a server write: the receiver keeps the newer pin by the author's clock, from an owner or admin of its head",
  "grp.receipt":
    "a deposit, not a server write: a read position only moves forward at the receiver, and a newer unsent receipt replaces an older one",
  "grp.control":
    "a deposit, not a server write: a control carries its own version or event id, which the receiver compares",
  "grp.log-append":
    "a group-log entry is judged by the log's own compare-and-set on (rev, prev_hash): a lost CAS is GLOG_STALE, read and re-judged against the head that won",
};

/**
 * How far this device knew the home of a write when the user decided it, read
 * in the transaction that queues it — or null for an op that is not judged.
 */
export async function baseSeqOf(tx: Tx, input: OutboxOpInput): Promise<number | null> {
  const homeOf = VERSIONED[input.op];
  if (!homeOf) return null;
  const home = homeOf(input);
  const cursor = await tx.get<{ last_seq: number }>(
    `SELECT last_seq FROM local_sync_state WHERE topic = ?`,
    [home.topic],
  );
  // No cursor is a topic this device has read nothing of: 0, an answer — it
  // knew no decision on it.
  let base = cursor?.last_seq ?? 0;
  if (home.row) {
    const row = await tx.get<{ seq: number | null }>(home.row.sql, home.row.args);
    if (row?.seq != null && row.seq > base) base = row.seq;
  }
  return base;
}

/** The server's `details.reason` for a write decided without knowing the last decision on a value it sets. */
export const STALE_WRITE = "stale_write";

/**
 * A stale write's refusal, as the server builds it in the commit that refused
 * it: the home topic, the seq the value stands at, the base the write carried,
 * and — for a write whose newer events do not carry everything it overwrote —
 * the value itself as an event to apply (`restore`).
 */
export interface StaleWriteRefusal {
  topic: string;
  serverSeq: number;
  baseSeq: number;
  restore: { type: string; data: Record<string, unknown> } | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether a refusal's `details` name a stale write, without reading the rest of
 * them. The flusher classifies a failure by this BEFORE it logs one, so that an
 * expected outcome is never reported as a failure: the
 * outcome has its own line (`outbox.stale_write`).
 */
export function isStaleWriteDetails(details: unknown): boolean {
  return isRecord(details) && details.reason === STALE_WRITE;
}

/**
 * The refusal in `details`, or null when it is not a stale write. A stale
 * write whose details do not say where to converge from is a server bug, said
 * by throwing: guessing a topic would converge from the wrong one.
 */
export function staleWriteOf(details: unknown): StaleWriteRefusal | null {
  if (!isStaleWriteDetails(details) || !isRecord(details)) return null;
  const { topic, server_seq: serverSeq, base_seq: baseSeq, restore } = details;
  if (typeof topic !== "string" || typeof serverSeq !== "number" || typeof baseSeq !== "number") {
    throw new Error("stale_write refusal without its topic, server_seq and base_seq");
  }
  if (restore !== null && restore !== undefined) {
    if (!isRecord(restore) || typeof restore.type !== "string" || !isRecord(restore.data)) {
      throw new Error("stale_write refusal with a malformed restore");
    }
    return { topic, serverSeq, baseSeq, restore: { type: restore.type, data: restore.data } };
  }
  return { topic, serverSeq, baseSeq, restore: null };
}

/**
 * How a device converges from a stale write's refusal, through its sync
 * engine: the value the refusal sent back, when it sent one (applied as that
 * event, under its own last-writer-wins), then a read of the home topic — the
 * newer decision there is one this device had not applied when the user
 * decided, and its apply overwrites the value this device wrote ahead of the
 * server (every optimistic write of these families leaves the row's seq where
 * it was, so the newer event wins its compare). The flusher's
 * `convergeStaleWrite`.
 */
export function convergeStaleWriteThrough(
  engine: Pick<SyncEngine, "applyRestored" | "syncTopic">,
): (refusal: StaleWriteRefusal) => Promise<void> {
  return async refusal => {
    if (refusal.restore) {
      await engine.applyRestored(
        refusal.topic,
        refusal.restore.type,
        refusal.restore.data,
        refusal.serverSeq,
      );
    }
    await engine.syncTopic(refusal.topic);
  };
}

/**
 * A refusal that hands the value back as the server holds it: `details.topic`, `details.server_seq` and `details.restore` — the shape
 * of a stale write's restore, for an edit refused for a fact of its own (a taken
 * slug, a tier gate, a right it no longer has). The edit was written to this
 * device's row before the server saw it, and a refused edit is never sent again,
 * so nothing else would bring the row back.
 */
export interface RefusalRestore {
  topic: string;
  serverSeq: number;
  type: string;
  data: Record<string, unknown>;
}

/**
 * The restore in a refusal's `details`, or null when it carries none (a caller
 * outside the conversation is given nothing of it). A restore that does not say
 * where it applies, or what it is, is a server bug, said by throwing.
 */
export function refusalRestoreOf(details: unknown): RefusalRestore | null {
  if (!isRecord(details)) return null;
  const { topic, server_seq: serverSeq, restore } = details;
  if (restore === null || restore === undefined) return null;
  if (
    typeof topic !== "string" ||
    typeof serverSeq !== "number" ||
    !isRecord(restore) ||
    typeof restore.type !== "string" ||
    !isRecord(restore.data)
  ) {
    throw new Error("a refusal carries a malformed restore");
  }
  return { topic, serverSeq, type: restore.type, data: restore.data };
}

/** How a device lays a refusal's restore back: applied as that event, under its own last-writer-wins. */
export function restoreRefusedThrough(
  engine: Pick<SyncEngine, "applyRestored">,
): (restore: RefusalRestore) => Promise<void> {
  return restore =>
    engine.applyRestored(restore.topic, restore.type, restore.data, restore.serverSeq);
}
