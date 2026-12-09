/**
 * Handing a public group's archive key to the members an action of this device
 * admitted — through the OUTBOX, in the transaction of that action.
 *
 * WHY THE OUTBOX. The hand-over used to be a note in memory, sealed and uploaded
 * by the next reconcile. On a phone, an admin added a member and put
 * the phone down; iOS suspended the app between the group's key and the room's,
 * and the newcomer read the group and not one word of the room until that phone
 * was opened again. A key hand-over is a write to the server like any other, and
 * every write here goes through the outbox: durable across a kill, retried with
 * backoff, ordered behind the action it belongs to (`parent_outbox_id`). The
 * device that admits hands over, and only it — the same rule the group's
 * Welcome follows in MLS: the member who changes the group delivers its keys
 * with the change, and the server holds them until the newcomer comes.
 *
 * ONE ROW PER CONVERSATION, FOR EVERY MEMBER IT IS OWED TO: the
 * group and each of its rooms, because admission is to all of them and the key
 * is per conversation. The row names its recipients (`user_ids`), not a device
 * list: what key, and which devices, are decided when the row is SENT
 * (`prepareArchiveHandOver`), against the chain and the keys this device holds
 * then — not now, when the membership this row waits on has not reached the
 * server yet. Sealed once for every device of every recipient, one
 * `archivekey.distribute`.
 *
 * It used to be one row per (conversation, member), so a key owed to four
 * members went out as FOUR rows — four chain reads, four trust checks, four
 * sealings, four RPCs, one after the other on the flusher's lane. A test on
 * phones logged exactly that for one room key (`handover_sealed` with devices 1,
 * 2, 1, 1) and a newcomer, second in line, waited more than ten seconds for the
 * room's last message. The unit is the key, so the row is.
 *
 * A recipient that cannot be sealed to YET (its roster is behind, its devices
 * all refused a session) does not hold the others back: the row sends to those
 * that can, and the rest are queued as a row of their own in the same
 * transaction (`remainder`), with the same parent and the same key. The server
 * takes at most `ARCHIVE_DISTRIBUTE_MAX_ENTRIES` envelopes in one call
 * (serverless/archivekey-distribute), so a row that would exceed it sends what
 * fits and queues the rest the same way.
 *
 * Sealed ONCE: the sealed envelopes are stored in the row in the transaction
 * that commits the sessions they advanced, so a retry sends the same envelopes
 * (the server keeps the first of each `share_id`), never a second sealing from
 * a state the recipient has already passed.
 *
 * TWO CALLERS, ONE ROW. An ADMISSION owes the newest key it holds to the
 * newcomer. A SEND that minted a key owes THAT key to every current member: a key handed only to the sender's own devices left every other
 * member asking (`archivekey.want`) for a key only the sender could answer with,
 * so a sender that closed the app right after sending left its message
 * unreadable to the whole group until it came back. A DM has a copy per device
 * on the server and a private group's sender key travels with the message
 * through the outbox; this is the same rule for the archive's key.
 *
 * A DEVICE ADDED TO THE ACCOUNT IS NOT HANDED KEYS HERE. It is owed every key the
 * account holds, every era, and they go in ONE sealed package (`queueArchiveKeyPackage`,
 * `archive.keys`) as part of the account's hand-over to it, in the transaction that claims
 * that hand-over's debt: one row per part (about 490 keys a part), sealed pairwise to the new
 * device on the delivery plane, which shows the server no conversation, key or device of it.
 * It used to be one `archivekey.distribute` row per key: a chain read, a trust read, a sealing
 * and a call for each, and every one named in the clear to the server. A row of that retired
 * shape (`key_id`, `device_ids`) is refused by name and closed (`HANDOVER_UNREADABLE`).
 *
 * THE ROWS OF A MINTED KEY ARE CHILDREN OF THE MESSAGE THAT MINTED IT
 * (`parent_outbox_id`), and have its fate: they wait while it is on
 * its way or parked, go when it lands, and are closed PARENT_FAILED /
 * PARENT_MISSING — nothing sealed, nothing sent — when it is refused for good
 * or gone. The flusher then takes the key itself back (`discardUnsentArchiveKey`):
 * it sealed nothing that was sent, and a key left bound would be adopted by the
 * next send with no hand-over. A group message nothing has sealed yet is not
 * selected while such a job is unsettled (`AWAITS_MINTED_KEY`). An ADMISSION's
 * rows owe a key that exists on its own and name no `minted_key_id`: they close
 * with their parent and take nothing back.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { GROWING_WAIT_STEPS_MS, OutboxWait, type OutboxOpInput } from "@/infrastructure/sync/types";
import {
  ARCHIVE_KEY_PACKAGE_ID_BYTES,
  cutArchiveKeyPackage,
  type PackagedConversation,
} from "@/data/crypto/v2/archiveKeyPackage";

/** The server call the row becomes. */
export const ARCHIVE_HANDOVER_OP = "archivekey.distribute";

/** This device's bookkeeping in the row's payload; never sent. */
export const HANDOVER_KEY = "archive_handover";

export interface ArchiveHandOverRequest {
  /**
   * The members the key is owed to; sealed to every device of each one's
   * verified roster. Never empty. After the row is sealed it names the members
   * the sealed envelopes cover.
   */
  user_ids: string[];
  /**
   * The group whose membership link admits them — set for an admission, on the
   * group's row and on each room's. The link travels inside the admission this
   * row is queued behind (admissionSigning), so by the time the row is sent the
   * server holds both; a chain read that has not caught up yet waits, and the
   * admission landing makes every hand-over waiting on it due at once
   * (`HANDOVER_GROUP_PATH`). Absent for a key a send minted: its members are
   * the chain's head the send was sealed against, so no link is awaited.
   */
  group_id?: string;
  /**
   * The key a SEND minted and owes — set on every row of a minted key's hand-over,
   * absent on an admission's. What is handed is exactly this key: "the newest key
   * held" is a different key the moment another era's key lands here before the
   * row is sent, and the message written under this one would stay shut to
   * everyone. A key that is not held is `no-key-held`, never swapped.
   */
  minted_key_id?: string;
  /**
   * An admission's clock, so a test on a phone can read approve → open:
   * when the action began, how long until its rows were committed, and how many
   * rows it queued. Measured at the queueing, logged at the sealing
   * (`archiveCrypto.admission_timing`). Absent for a key a send minted and for a
   * group's creation, which approve nobody.
   */
  admission?: ArchiveAdmissionClock;
}

/** What an admission measured when it queued its hand-over rows. */
export interface ArchiveAdmissionClock {
  /** Epoch ms of the tap (this device's clock; read on the same device). */
  started_ms: number;
  /** From the tap to the rows committed. */
  queued_after_ms: number;
  /** Rows the admission queued: one per conversation that owes a key. */
  rows: number;
}

/**
 * The most envelopes the server takes in one `archivekey.distribute`: DERIVED
 * from the body the database takes, the statements a transaction holds and the
 * largest envelope (`data/crypto/v2/fanout.ts`), the same number the function
 * refuses at (`maxEntries` in serverless/archivekey-distribute/function.go
 * is `oh.ArchiveDistributeMaxEntries`, from the same file).
 */
export { ARCHIVE_DISTRIBUTE_MAX_ENTRIES } from "@/data/crypto/v2/fanout";

/** Where a row's `group_id` lives in its payload, for the release by group. */
export const HANDOVER_GROUP_PATH = `$.${HANDOVER_KEY}.group_id`;

/** What the server is sent: one key, the envelopes sealed to one member's devices. */
export interface ArchiveHandOverWire {
  conversation_id: string;
  key_id: string;
  entries: { recipient_device_id: string; share_id: string; sealed_share: string }[];
}

/**
 * What preparing a row came to. THREE DIFFERENT FACTS, never one:
 *  - `send`: sealed and stored; the wire goes out. Recipients that could not be
 *    sealed to yet were queued as a row of their own in the same transaction
 *    (`remainder` of the store), so a `send` is never "everyone but nobody
 *    knows who is left".
 *  - `wait`: cannot be done YET for ANY recipient and may be later — no key held
 *    here yet, none of them in the chain's head yet, their rosters behind, their
 *    devices not reachable yet. Retried with the outbox's backoff, and sooner
 *    when a key for the conversation, or the link admitting them, lands.
 *  - `moot`: nothing will ever be owed to any of them — they left, or have no
 *    device to seal to, or every device they list has lapsed (nothing
 *    is sealed to a lapsed device — a member that comes back asks, as any
 *    newcomer does), or nothing was ever written there. The row is removed, with
 *    the reason, never marked as if the server had it.
 */
export type ArchiveHandOverPrepared =
  | { kind: "send"; wire: ArchiveHandOverWire }
  | {
      kind: "wait";
      reason:
        | "chain-unverified"
        | "link-pending"
        | "membership-unknown"
        | "no-key-held"
        | "unreachable"
        | "roster-behind"
        /** The member's roster fetch failed: the member waits, the others go. */
        | "roster-unfetched"
        /**
         * The member's keys are not served to this device (`NoSharedConversationError`:
         * no relation held, so nothing asked; the server refused; no open door). An
         * answer, not a failed fetch: final until a relation appears. The member waits
         * as a row of its own on a growing recheck; the others go.
         */
        | "keys-not-served";
    }
  | {
      kind: "moot";
      reason:
        | "left"
        | "no-devices"
        | "devices-lapsed"
        | "nothing-written"
        /** The member's vanish was verified on this device (`keyNotOwedTo`): owed no key. */
        | "vanished";
    };

/**
 * How a row's sealing is stored: in the transaction that commits the sessions it
 * advanced. `remainder` is the recipients it could not seal to yet (or that did
 * not fit the server's per-call bound), to be queued as a row of their own in
 * that same transaction; null when every recipient is covered or owed nothing.
 */
export type ArchiveHandOverStore = (
  tx: Tx,
  sealed: Record<string, unknown>,
  remainder: ArchiveHandOverRequest | null,
) => Promise<void>;

/**
 * Why a hand-over waits, one plain constant per cause. Each is also the
 * `failed_reason` of the row waiting for it, so the fact that arrives frees the
 * rows of its own cause and no other (`HANDOVER_RELEASED_BY`).
 */
export const HANDOVER_WAIT = {
  CHAIN_UNVERIFIED: "chain-unverified",
  LINK_PENDING: "link-pending",
  MEMBERSHIP_UNKNOWN: "membership-unknown",
  NO_KEY_HELD: "no-key-held",
  ROSTER_BEHIND: "roster-behind",
  ROSTER_UNFETCHED: "roster-unfetched",
  /** No fact announces a relation appearing: released by no event, rechecked less and less often. */
  KEYS_NOT_SERVED: "keys-not-served",
} as const;

/**
 * Which waiting hand-overs each fact frees — the ONE map. A fact frees exactly
 * the causes it can have resolved: before the wait was named a key arriving or a
 * link landing freed every hand-over of the group, and a newcomer waiting for the
 * chain, the membership or a roster must not wait out a backoff for them.
 *  - `keyArrived`: the archive key reached this device.
 *  - `linkLanded`: a membership link landed (on its own or inside an admission) —
 *    the chain, the served membership and the pending link are all read from it.
 *  - `rosterAdvanced`: a member's roster moved on.
 */
export const HANDOVER_RELEASED_BY = {
  keyArrived: [HANDOVER_WAIT.NO_KEY_HELD],
  linkLanded: [
    HANDOVER_WAIT.LINK_PENDING,
    HANDOVER_WAIT.MEMBERSHIP_UNKNOWN,
    HANDOVER_WAIT.CHAIN_UNVERIFIED,
  ],
  rosterAdvanced: [HANDOVER_WAIT.ROSTER_BEHIND, HANDOVER_WAIT.ROSTER_UNFETCHED],
} as const;

/** The floor of a hand-over's wait when no fact arrives to release it. */
export const HANDOVER_WAIT_RECHECK_MS = GROWING_WAIT_STEPS_MS[0];

type ArchiveHandOverWaitReason = Exclude<
  Extract<ArchiveHandOverPrepared, { kind: "wait" }>["reason"],
  "unreachable"
>;

/**
 * A hand-over that cannot be done YET: the key or the member's link is on its
 * way. An outbox wait — named, no attempt spent, released by its fact — because
 * waiting for what is coming is not a failed send. (`unreachable` is not one: a
 * network failure spends an attempt like any other, and the flusher throws it as
 * a plain error.)
 */
export class ArchiveHandOverWaiting extends OutboxWait {
  constructor(
    readonly reason: ArchiveHandOverWaitReason,
    /**
     * What it waited for arrived while this attempt was running — the member's
     * link landed after the attempt read the chain. Due again at once (a
     * recheck of 0), not at its floor: the release that link triggered could
     * not reach a row that was in flight.
     */
    readonly retryNow = false,
  ) {
    super(
      `archive hand-over waiting: ${reason}${retryNow ? " (arrived meanwhile)" : ""}`,
      reason,
      retryNow ? 0 : HANDOVER_WAIT_RECHECK_MS,
      true,
    );
    this.name = "ArchiveHandOverWaiting";
  }
}

/** The row as the enqueue writes it, before anything is sealed. */
interface ArchiveHandOverPayload {
  conversation_id: string;
  [HANDOVER_KEY]: ArchiveHandOverRequest & { sealed?: true };
  key_id?: string;
  entries?: ArchiveHandOverWire["entries"];
}

/**
 * A hand-over row that cannot be read as one: written by a bug, or of a retired
 * shape (per member, or a device admission's per key). Never sent, and never a reason to stop
 * reading the rows beside it.
 */
export class ArchiveHandOverUnreadableError extends Error {
  constructor(problem: string) {
    super(`archive hand-over row ${problem}`);
    this.name = "ArchiveHandOverUnreadableError";
  }
}

/** The outcome a row that could not be read is closed with, for good. */
export const HANDOVER_UNREADABLE = "handover_unreadable";

/**
 * Read a row: who it is owed to, and — once it has been sealed — exactly what
 * to send again. Throws on a row that is not a hand-over: a malformed one is a
 * bug in whoever wrote it, not something to send. A row of the retired
 * per-member shape (`user_id`) is refused BY NAME, not read as
 * a one-member row: the devnet is reset with the batch that changed it, so no
 * such row is supposed to exist and one that does is not to be quietly sent. A row of the
 * retired device-admission shape (`key_id`, `device_ids`, `devices_listed_at`: one key to
 * one new own device) is refused by name the same way: a device added to the account is
 * handed its keys in one package now, and a row of that shape still queued when this build
 * arrived is closed, the new device asking for its keys instead.
 * Every refusal is an `ArchiveHandOverUnreadableError`, so a reader that must go
 * on past one row (`readQueuedHandOvers`) can tell it from any other failure.
 */
export function readArchiveHandOver(payload: Record<string, unknown>): {
  conversationId: string;
  request: ArchiveHandOverRequest;
  sealed: ArchiveHandOverWire | null;
} {
  const request = payload[HANDOVER_KEY] as
    | (Partial<ArchiveHandOverRequest> & {
        sealed?: true;
        user_id?: unknown;
        key_id?: unknown;
        device_ids?: unknown;
        devices_listed_at?: unknown;
      })
    | undefined;
  const conversationId = payload.conversation_id;
  if (typeof conversationId !== "string" || !request) {
    throw new ArchiveHandOverUnreadableError("names no conversation or members");
  }
  if ("user_id" in request) {
    throw new ArchiveHandOverUnreadableError(
      "is of the retired per-member shape (user_id): refused, not read",
    );
  }
  if (
    !Array.isArray(request.user_ids) ||
    request.user_ids.length === 0 ||
    request.user_ids.some(id => typeof id !== "string" || id === "")
  ) {
    throw new ArchiveHandOverUnreadableError("names no members");
  }
  // MUTATION: read as a normal row — a retired device-admission row is sealed to every device
  //   of the account, its new device included, one key at a time.
  if ("key_id" in request || "device_ids" in request || "devices_listed_at" in request) {
    throw new ArchiveHandOverUnreadableError(
      "is of the retired device-admission shape (key_id, device_ids): refused, not read",
    );
  }
  const owed: ArchiveHandOverRequest = {
    user_ids: request.user_ids,
    ...(typeof request.group_id === "string" ? { group_id: request.group_id } : {}),
    ...(typeof request.minted_key_id === "string" ? { minted_key_id: request.minted_key_id } : {}),
    ...(request.admission ? { admission: request.admission } : {}),
  };
  if (!request.sealed) return { conversationId, request: owed, sealed: null };
  if (typeof payload.key_id !== "string" || !Array.isArray(payload.entries)) {
    throw new ArchiveHandOverUnreadableError("says sealed but carries no envelopes");
  }
  return {
    conversationId,
    request: owed,
    sealed: {
      conversation_id: conversationId,
      key_id: payload.key_id,
      entries: payload.entries as ArchiveHandOverWire["entries"],
    },
  };
}

/**
 * Where a member stands for a hand-over: in the verified chain's head, or —
 * when not — what the SERVER's membership, read with that chain, says.
 *
 * Absent from the head is two facts the chain alone cannot tell apart: a
 * member who left, and one being admitted (or re-admitted) right now whose
 * link this device's read of the chain has not caught up with yet.
 * Read as "left", that dropped a re-admitted member's key; read as "waiting", someone who left waited out every attempt.
 * The server's membership has already applied the admission this row waits
 * behind, so it tells them apart:
 *  - on the server (accepted or invited) → `link-pending`: the link is coming;
 *  - not on the server → `left`: owed nothing;
 *  - the server did not say → `membership-unknown`: wait, never guess.
 * Nothing is ever sealed to a non-member whichever it is: the sealing gate
 * refuses anyone not in the chain's head.
 */
export function handOverStanding(
  chain: { members: ReadonlyArray<{ userId: string }> },
  servedMembers: ReadonlyArray<{ userId: string; accepted: boolean; invited: boolean }> | null,
  userId: string,
): "member" | "link-pending" | "left" | "membership-unknown" {
  if (chain.members.some(m => m.userId === userId)) return "member";
  if (servedMembers === null) return "membership-unknown";
  return servedMembers.some(m => m.userId === userId && (m.accepted || m.invited))
    ? "link-pending"
    : "left";
}

/**
 * A member the head still lists whom the server reports gone — a departure
 * nobody signed yet, which may stay in the head for as long as every manager
 * is away. Owed no key: withholding on the server's word only does what the
 * server can do anyway (leave someone out).
 *
 * ONLY ON ONE ANSWER. The server's membership and the chain are written in one
 * commit (an admission and its link, a departure and its link), so a single
 * `group-state.fetch` answer never shows a newcomer in the head and out of the
 * rows. A membership read with an EARLIER head can: the device keeps its own
 * admission's link as head without fetching (`recordOwnAdmissionLink`), and the
 * served list from before would read the newcomer as gone. So the server's
 * "gone" counts only when it was served with the head being judged:
 *   - `left`: listed, and the membership served WITH this head says gone;
 *   - `recheck`: listed and served gone, but with another head — read again;
 *   - `member`: anything else.
 */
export function listedStanding(
  chain: { head: Uint8Array; members: ReadonlyArray<{ userId: string }> },
  served: {
    head: Uint8Array | null;
    members: ReadonlyArray<{ userId: string; accepted: boolean; invited: boolean }> | null;
  } | null,
  userId: string,
): "member" | "left" | "recheck" {
  if (!served?.members || !chain.members.some(m => m.userId === userId)) return "member";
  if (served.members.some(m => m.userId === userId && (m.accepted || m.invited))) return "member";
  const sameHead =
    served.head != null &&
    served.head.length === chain.head.length &&
    served.head.every((b, i) => b === chain.head[i]);
  // MUTATION: the server's "gone" taken from a list read with another head — a
  // newcomer whose admission the list predates loses the key.
  return sameHead ? "left" : "recheck";
}

/**
 * The row as stored once sealed: the wire, plus whom it was for — `request`
 * names the members the envelopes COVER, which is what the reconcile reads to
 * know the row already holds a want's device (`queuedHandOverCovers`).
 */
export function sealedArchiveHandOver(
  request: ArchiveHandOverRequest,
  wire: ArchiveHandOverWire,
): ArchiveHandOverPayload {
  return { ...wire, [HANDOVER_KEY]: { ...request, sealed: true } };
}

interface EnqueueArchiveHandOverDeps {
  outbox: { enqueue: (tx: Tx, op: OutboxOpInput) => Promise<{ outbox_id: string }> };
  /** The conversation's model, read in the caller's transaction. */
  cryptoModelOf: (conversationId: string, tx: Tx) => Promise<string | null>;
  /** The conversations of a group's rooms, read in the caller's transaction. */
  roomsOf: (groupId: string, tx: Tx) => Promise<string[]>;
}

/** The deps above, from the repositories every caller already holds. */
export function archiveHandOverDeps(repos: {
  outbox: EnqueueArchiveHandOverDeps["outbox"];
  conversationRepo: {
    findById: (conversationId: string, tx?: Tx) => Promise<{ crypto_model: string } | null>;
  };
  roomRepo: {
    listForGroup: (groupId: string, tx?: Tx) => Promise<{ conversation_id: string }[]>;
  };
}): EnqueueArchiveHandOverDeps {
  return {
    outbox: repos.outbox,
    cryptoModelOf: async (conversationId, tx) =>
      (await repos.conversationRepo.findById(conversationId, tx))?.crypto_model ?? null,
    roomsOf: async (groupId, tx) =>
      (await repos.roomRepo.listForGroup(groupId, tx)).map(room => room.conversation_id),
  };
}

/**
 * Queue the hand-over an ADMISSION owes, in the admission's transaction: to the
 * group and every room of it, because admission is to all of them. ONE row per
 * conversation, however many members the admission admitted.
 *
 * A conversation that is not an archive owes nothing — a private group's sender
 * keys travel with its senders' next messages — and nothing is queued.
 */
export async function enqueueArchiveHandOver(
  tx: Tx,
  input: {
    conversationId: string;
    userIds: readonly string[];
    /** The row of the action that admitted them; the hand-over waits for it. */
    parentOutboxId: string;
    /**
     * Epoch ms the admitting action began, when it is an admission someone
     * waits for (an approval, an add): the rows then carry their clock for
     * `archiveCrypto.admission_timing`. Absent for a group's creation, which
     * admits nobody.
     */
    startedMs?: number;
  },
  deps: EnqueueArchiveHandOverDeps,
): Promise<number> {
  if ((await deps.cryptoModelOf(input.conversationId, tx)) !== "archive") return 0;
  const rooms = await deps.roomsOf(input.conversationId, tx);
  return queueArchiveHandOverRows(
    tx,
    {
      conversations: [input.conversationId, ...rooms],
      userIds: input.userIds,
      parentOutboxId: input.parentOutboxId,
      groupId: input.conversationId,
      startedMs: input.startedMs,
    },
    deps.outbox,
  );
}

/**
 * A key a send minted, and who is owed it — what the crypto hands back with the
 * message (`GroupEncryptResult.archiveKeyMinted`).
 */
export interface ArchiveKeyMinted {
  /** The minted key, base64: what every row of its hand-over names. */
  keyId: string;
  /**
   * Every member of the chain's head the send was sealed against, this account
   * included (its other devices are owed it like anyone's). Who among them is
   * reachable, and which of their devices are live, is decided when each row is
   * SENT (`prepareArchiveHandOver`), the same rules as an admission's.
   */
  memberUserIds: readonly string[];
}

/**
 * Queue the hand-over a minted key owes, in the transaction of the send (or
 * edit) that minted it: ONE row, naming every member, behind the row of that
 * message (it was one row per member, each its own chain read, trust
 * check, sealing and RPC).
 *
 * COST, stated: a key is minted once per era (a removal, a revoked device or a
 * changed account key closes one), by the first member to write after it — never
 * per message — and its hand-over is O(members × live devices) sealings, the
 * same order as a private group's sender-key distribution. It is paid in
 * the background and nothing of it is on the send's path: the row is written
 * here and sealed when the outbox sends it, in calls of at most
 * `ARCHIVE_DISTRIBUTE_MAX_ENTRIES` envelopes (what does not fit, or cannot be
 * sealed yet, is a row of its own). No cap is invented: the group's size bounds
 * it.
 */
export async function queueMintedKeyHandOver(
  tx: Tx,
  minted: ArchiveKeyMinted,
  input: { conversationId: string; parentOutboxId: string },
  outbox: EnqueueArchiveHandOverDeps["outbox"],
): Promise<number> {
  return queueArchiveHandOverRows(
    tx,
    {
      conversations: [input.conversationId],
      userIds: minted.memberUserIds,
      parentOutboxId: input.parentOutboxId,
      mintedKeyId: minted.keyId,
    },
    outbox,
  );
}

/**
 * The rows themselves: one per conversation, naming every member it is owed to.
 *
 * Called for a key a SEND minted (`queueMintedKeyHandOver`), which is one
 * conversation's and known to be an archive's — the send just wrote an archive
 * message with it.
 */
export async function queueArchiveHandOverRows(
  tx: Tx,
  input: {
    conversations: readonly string[];
    userIds: readonly string[];
    /** The row of the action the hand-over belongs to; it waits for that row. */
    parentOutboxId: string;
    /** The group whose membership link admits them; absent for a minted key. */
    groupId?: string;
    /** The key a send minted; absent for an admission, which hands the newest held. */
    mintedKeyId?: string;
    /** When the admission began (epoch ms); absent where nobody is admitted. */
    startedMs?: number;
  },
  outbox: EnqueueArchiveHandOverDeps["outbox"],
): Promise<number> {
  const userIds = [...new Set(input.userIds.filter(Boolean))];
  if (userIds.length === 0 || input.conversations.length === 0) return 0;
  // Read once, before the rows are written: every row of one admission carries
  // the same clock, and the loop's awaits are not the admission's to count.
  const admission: ArchiveAdmissionClock | null =
    input.startedMs === undefined
      ? null
      : {
          started_ms: input.startedMs,
          queued_after_ms: Date.now() - input.startedMs,
          rows: input.conversations.length,
        };
  for (const target of input.conversations) {
    const payload: ArchiveHandOverPayload = {
      conversation_id: target,
      [HANDOVER_KEY]: {
        user_ids: userIds,
        ...(input.groupId ? { group_id: input.groupId } : {}),
        ...(input.mintedKeyId ? { minted_key_id: input.mintedKeyId } : {}),
        ...(admission ? { admission } : {}),
      },
    };
    await outbox.enqueue(tx, {
      op: ARCHIVE_HANDOVER_OP,
      // One per action and conversation: the same members admitted again later
      // are owed again (a new action has a new parent).
      idempotency_key: `handover:${target}:${input.parentOutboxId}`,
      conversation_id: target,
      parent_outbox_id: input.parentOutboxId,
      payload: payload as unknown as Record<string, unknown>,
    });
  }
  return input.conversations.length;
}

/**
 * The row a row leaves behind for the recipients it could not seal to yet: the
 * same conversation, parent, group and key, naming only them. Its key is
 * derived from the row it came from, so a retry of the same sealing queues it
 * once.
 */
export function remainderOfArchiveHandOver(
  row: { outbox_id: string; idempotency_key: string; parent_outbox_id: string | null },
  conversationId: string,
  remainder: ArchiveHandOverRequest,
): OutboxOpInput {
  const payload: ArchiveHandOverPayload = {
    conversation_id: conversationId,
    [HANDOVER_KEY]: remainder,
  };
  return {
    op: ARCHIVE_HANDOVER_OP,
    idempotency_key: `${row.idempotency_key}:rest:${row.outbox_id}`,
    conversation_id: conversationId,
    ...(row.parent_outbox_id ? { parent_outbox_id: row.parent_outbox_id } : {}),
    payload: payload as unknown as Record<string, unknown>,
  };
}

/** A hand-over row that is still to go, as the reconcile reads it. */
export interface QueuedHandOver {
  outboxId: string;
  conversationId: string;
  request: ArchiveHandOverRequest;
  /** The envelopes, once sealed. */
  sealed: ArchiveHandOverWire | null;
}

/**
 * Whether a queued hand-over row already carries a want's key to the device that
 * asked: the reconcile must not seal a second envelope for a pair the
 * outbox is about to send, one ratchet step spent to deliver one key twice.
 *
 * Judged from the row alone, and per fact the row has:
 *  - SEALED: the key it carries, and the devices its envelopes are for — a
 *    device the sealing did not reach (it joined the roster after) is not
 *    covered, and is answered like any later device;
 *  - NOT SEALED YET: the member it names, and the key it WILL hand —
 *    `minted_key_id` for a minted key, otherwise the newest one held
 *    (`admissionKeyId`, decided by the caller the way `prepareArchiveHandOver`
 *    decides it). Which devices is decided when it is sent; a want from a
 *    device that is not yet listed is answered once the row is gone.
 *
 * A want of a device of THIS account that its hand-over's package covers is judged apart
 * (`ownHandOverPending`, in the reconcile): the package is no row of this kind.
 */
export function queuedHandOverCovers(
  queued: readonly QueuedHandOver[],
  want: {
    conversationId: string;
    keyId: string;
    requesterUserId: string;
    requesterDeviceId: string;
  },
  admissionKeyId: string | null,
): boolean {
  return handOverCovering(queued, want, admissionKeyId) !== null;
}

/**
 * The queued row that carries a want's key to the device that asked, or null —
 * `queuedHandOverCovers`' judgement, naming the row. The reconcile needs the
 * row and not only the answer: a want it leaves to a row that is
 * waiting out its backoff (2 s … 30 min) or parked until the next boot leaves
 * the asker waiting that long, so the row it relies on is made due now.
 */
export function handOverCovering(
  queued: readonly QueuedHandOver[],
  want: {
    conversationId: string;
    keyId: string;
    requesterUserId: string;
    requesterDeviceId: string;
  },
  admissionKeyId: string | null,
): QueuedHandOver | null {
  const row = queued.find(row => {
    if (row.conversationId !== want.conversationId) return false;
    if (row.sealed) {
      return (
        row.sealed.key_id === want.keyId &&
        row.sealed.entries.some(e => e.recipient_device_id === want.requesterDeviceId)
      );
    }
    const keyId = row.request.minted_key_id ?? admissionKeyId;
    return keyId === want.keyId && row.request.user_ids.includes(want.requesterUserId);
  });
  return row ?? null;
}

/**
 * The outbox's queued hand-over rows of a conversation, as the reconcile reads
 * them. ONE ROW THAT CANNOT BE READ DOES NOT STOP THE OTHERS: a row
 * of a retired shape (per member, a device admission's per key), or one a bug wrote, threw out of this read,
 * and with it every want of the conversation went unanswered on every pass —
 * the rows that could be read included. Such a row is closed for good
 * (`HANDOVER_UNREADABLE`, terminal: it is never sent either) and said by name;
 * the rest are read. Anything else that fails here is not a row's shape and is
 * thrown.
 */
export async function readQueuedHandOvers(
  rows: readonly { outbox_id: string; payload: string }[],
  closeUnreadable: (outboxId: string, reason: string) => Promise<void>,
): Promise<QueuedHandOver[]> {
  const out: QueuedHandOver[] = [];
  for (const row of rows) {
    let payload: Record<string, unknown>;
    let read: ReturnType<typeof readArchiveHandOver>;
    try {
      try {
        payload = JSON.parse(row.payload) as Record<string, unknown>;
      } catch {
        throw new ArchiveHandOverUnreadableError("is not JSON");
      }
      read = readArchiveHandOver(payload);
    } catch (err) {
      if (!(err instanceof ArchiveHandOverUnreadableError)) throw err;
      await closeUnreadable(row.outbox_id, `${HANDOVER_UNREADABLE}: ${err.message}`);
      logger.error("archiveCrypto.queued_handover_unreadable", err, { outbox_id: row.outbox_id });
      continue;
    }
    out.push({ outboxId: row.outbox_id, ...read });
  }
  return out;
}

/** The `dm.control` type a part of the history keys travels as. */
export const ARCHIVE_KEYS_EVENT = "archive.keys";

/**
 * Queue the account's history keys for a device added to it, in the transaction that claims
 * that device's hand-over (`GroupLogDuties.handOverToNewSiblings`), after the root mail and
 * before the private groups' secrets: the seals to one device run in the order they were
 * queued, the root is what the person on the new phone watches first, and public groups'
 * history is on its screen locked until these land, where a private group holds no history on
 * a new phone.
 *
 * Every key held is read in this transaction, opened, cut into parts at the derived bound
 * (`cutArchiveKeyPackage`) and queued as one device-bound `dm.control` row per part, its bytes
 * under this device's own seal, as profile mail is. Keyed under the hand-over's own prefix
 * (`ownHandoverKeyPrefix`): the claim's compare-and-set makes the whole hand-over once, and a
 * hand-over put back on a refusal is a new package with a new id. Nothing held: nothing is
 * queued. History locked: the seal throws (`HistoryLockedError`), the transaction rolls back
 * and the hand-over waits for the unlock, as its root mail does.
 *
 * Returns how many parts were queued (0 included): the hand-over's count says it, so the new
 * device can tell "no keys" from "not yet".
 */
export async function queueArchiveKeyPackage(
  tx: Tx,
  input: { selfUserId: string; deviceId: string; prefix: string },
  deps: {
    outbox: EnqueueArchiveHandOverDeps["outbox"];
    /** Every archive key this device holds, by conversation then age, in the caller's tx. */
    heldKeys: (tx: Tx) => Promise<
      Array<{
        conversation_id: string;
        key_id: string;
        sealed_key: string;
        group_state_hash: string | null;
      }>
    >;
    /** A stored key's bytes (the wrap key's open). */
    openKeyBytes: (sealed: string) => Promise<Uint8Array>;
    /** This device's own seal: what the row holds until it is planned. */
    ownSeal: { seal: (bytes: Uint8Array) => Promise<string> };
    randomBytes: (n: number) => Uint8Array;
    newEventId: () => string;
  },
): Promise<number> {
  const held = await deps.heldKeys(tx);
  if (held.length === 0) {
    logger.info("archiveCrypto.package_queued", { parts: 0, keys: 0, conversations: 0 });
    return 0;
  }
  const conversations: PackagedConversation[] = [];
  let packed = 0;
  let unopenable = 0;
  for (const row of held) {
    let key: Uint8Array;
    try {
      key = await deps.openKeyBytes(row.sealed_key);
    } catch (err) {
      // History locked: the whole hand-over waits for the unlock (its transaction rolls back).
      if (err instanceof HistoryLockedError) throw err;
      // One stored key that does not open is left out by name (never the key itself): the
      // rest of the package, the root and the private groups still go, and the new device asks
      // for this one as for any key it does not hold.
      // MUTATION: thrown — one bad row rolls the whole hand-over back, for every device.
      unopenable++;
      logger.warn("archiveCrypto.package_key_unopenable", {
        conversationId: row.conversation_id,
        keyId: row.key_id.slice(0, 8),
        error: err instanceof Error ? err.name : String(err),
      });
      continue;
    }
    let conv = conversations[conversations.length - 1];
    if (!conv || conv.conversationId !== row.conversation_id) {
      conv = { conversationId: row.conversation_id, keys: [] };
      conversations.push(conv);
    }
    conv.keys.push({ keyId: row.key_id, key, groupStateHash: row.group_state_hash });
    packed++;
  }
  const parts = cutArchiveKeyPackage(conversations, deps.randomBytes(ARCHIVE_KEY_PACKAGE_ID_BYTES));
  for (const [i, part] of parts.entries()) {
    await deps.outbox.enqueue(tx, {
      op: "dm.control",
      idempotency_key: `${input.prefix}archive:${i}`,
      payload: {
        type: ARCHIVE_KEYS_EVENT,
        peer_user_id: input.selfUserId,
        to_device_id: input.deviceId,
        event_id: deps.newEventId(),
        own_copy: false,
        body: { self_sealed: await deps.ownSeal.seal(part) },
      },
    });
  }
  logger.info("archiveCrypto.package_queued", {
    parts: parts.length,
    keys: packed,
    unopenable,
    conversations: conversations.length,
  });
  return parts.length;
}
