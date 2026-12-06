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
import { OWN_ROSTER_RECORDED } from "@/data/crypto/v2/ownRosterDiff";
import { logger } from "@/infrastructure/logger";
import { GROWING_WAIT_STEPS_MS, OutboxWait, type OutboxOpInput } from "@/infrastructure/sync/types";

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
   * The key a DEVICE ADMISSION owes, named: a device approved into
   * this account (by code or by a QR link) is owed every key the approving
   * device holds, each by its own row, because the account's history spans
   * every era and the new device will meet them all. Never a minted key: a row
   * that names this is not a send's, so its parent's refusal takes no key back
   * (`minted_key_id` alone does that). A key no longer held when the row is
   * sent (its conversation erased here) is `key-gone`: moot, never swapped.
   */
  key_id?: string;
  /**
   * The only devices the row is sealed to: a device admission owes
   * the NEW device, not the account's other devices, which hold the key
   * already. Absent: every live device of each member. Always with
   * `devices_listed_at`.
   */
  device_ids?: string[];
  /**
   * The roster version of the link that lists `device_ids`. A roster
   * this device reads that is older and does not list them yet is behind: the row
   * waits (`roster-behind`). One at or past it that lists none of them says they
   * were removed since (`devices-removed`): owed nothing.
   */
  devices_listed_at?: number;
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
        /** A named key (`key_id`) this device no longer holds: its conversation was erased. */
        | "key-gone"
        /** Every device a row is limited to (`device_ids`) was removed from the account. */
        | "devices-removed"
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

/**
 * THE ACCOUNT'S OWN ROSTER RECORDED A NEW HEAD: what a device admission's rows wait for. They are freed when the link's row is SYNCED, and the own roster is re-read only
 * after that, so their first try usually finds the new device not listed yet (`roster-behind`).
 * A peer's roster moving releases those rows (`PEER_ROSTER_ADVANCED`); the account's own does
 * too, here, or they would sit out the wait's floor with nothing to free them.
 */
export function releaseHandOversOnOwnRoster(
  emitter: { on: (topic: string, fn: () => void) => () => void },
  flusher: { releaseOnNextPass: (match: { reason: readonly string[]; op: string }) => void },
): () => void {
  return emitter.on(OWN_ROSTER_RECORDED, () =>
    flusher.releaseOnNextPass({
      reason: HANDOVER_RELEASED_BY.rosterAdvanced,
      op: ARCHIVE_HANDOVER_OP,
    }),
  );
}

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
 * A hand-over row that cannot be read as one: written by a bug, or of
 * the retired per-member shape. Never sent, and never a reason to stop reading
 * the rows beside it.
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
 * such row is supposed to exist and one that does is not to be quietly sent.
 * Every refusal is an `ArchiveHandOverUnreadableError`, so a reader that must go
 * on past one row (`readQueuedHandOvers`) can tell it from any other failure.
 */
export function readArchiveHandOver(payload: Record<string, unknown>): {
  conversationId: string;
  request: ArchiveHandOverRequest;
  sealed: ArchiveHandOverWire | null;
} {
  const request = payload[HANDOVER_KEY] as
    (Partial<ArchiveHandOverRequest> & { sealed?: true; user_id?: unknown }) | undefined;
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
  if (
    request.device_ids !== undefined &&
    (!Array.isArray(request.device_ids) ||
      request.device_ids.length === 0 ||
      request.device_ids.some(id => typeof id !== "string" || id === ""))
  ) {
    throw new ArchiveHandOverUnreadableError("limits itself to no devices");
  }
  if ((request.device_ids === undefined) !== (request.devices_listed_at === undefined)) {
    throw new ArchiveHandOverUnreadableError("limits its devices without the version listing them");
  }
  if (
    request.devices_listed_at !== undefined &&
    (typeof request.devices_listed_at !== "number" ||
      !Number.isInteger(request.devices_listed_at) ||
      request.devices_listed_at < 1)
  ) {
    throw new ArchiveHandOverUnreadableError("names no roster version for its devices");
  }
  if (typeof request.key_id === "string" && typeof request.minted_key_id === "string") {
    throw new ArchiveHandOverUnreadableError("names a minted key and an admission's key at once");
  }
  const owed: ArchiveHandOverRequest = {
    user_ids: request.user_ids,
    ...(typeof request.group_id === "string" ? { group_id: request.group_id } : {}),
    ...(typeof request.minted_key_id === "string" ? { minted_key_id: request.minted_key_id } : {}),
    ...(typeof request.key_id === "string" ? { key_id: request.key_id } : {}),
    ...(request.device_ids && request.devices_listed_at !== undefined
      ? { device_ids: request.device_ids, devices_listed_at: request.devices_listed_at }
      : {}),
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

/**
 * Which of a member's devices a row may be sealed to, judged against
 * the member's roster as this device reads it:
 *  - `all`: the row names no devices — every live device of the member;
 *  - `only`: the devices the row names that the roster lists;
 *  - `not-listed-yet`: none listed, and the roster is older than the link that
 *    lists them — it is behind, the row waits;
 *  - `removed`: none listed by a roster at or past that link — removed since,
 *    owed nothing. Never a wait for ever on a device that is gone.
 */
export function archiveHandOverDeviceLimit(
  request: Pick<ArchiveHandOverRequest, "device_ids" | "devices_listed_at">,
  roster: { rosterVersion: number; devices: ReadonlyArray<{ deviceId: string }> } | null,
):
  | { kind: "all" }
  | { kind: "only"; deviceIds: ReadonlySet<string> }
  | { kind: "not-listed-yet" }
  | { kind: "removed" } {
  if (!request.device_ids) return { kind: "all" };
  const named = new Set(request.device_ids);
  const listed = new Set(
    (roster?.devices ?? []).map(d => d.deviceId).filter(deviceId => named.has(deviceId)),
  );
  if (listed.size > 0) return { kind: "only", deviceIds: listed };
  if (
    roster &&
    request.devices_listed_at !== undefined &&
    roster.rosterVersion >= request.devices_listed_at
  ) {
    return { kind: "removed" };
  }
  return { kind: "not-listed-yet" };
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
 * Queue the hand-over a DEVICE ADMISSION owes, in the transaction of
 * the roster link that adds the device, as children of that link's row: one row
 * per archive key this device holds, sealed to the new device alone.
 *
 * WHY. A device approved into the account (by code, or by a QR link, which ends
 * in the same approval) is admitted into every public group the account is in;
 * the rule for a member's admission ("an admission asks for every room's key")
 * holds for a device's too. Without it the new device's only way to a key was its
 * own want, answered only when a holder's app happened to be in front.
 *
 * EVERY KEY, NOT THE NEWEST. A member admitted to a group reads from its join
 * floor, under the newest era; a device of an existing member reads the account's
 * whole history there, under every era it spans. Each key held is one row: the
 * server takes one key per `archivekey.distribute`, and a key is sealed once to
 * one device, so the cost is one sealing per key — what the device's wants would
 * have cost, paid once by the device that was certainly online (it approved).
 *
 * THE PARENT IS THE LINK. The device is sealed to only once a roster lists it,
 * which is after its link landed: the rows wait for it (`parent_outbox_id`), and a
 * link refused for good closes them with it. A link that lost a race is rebuilt as
 * a NEW row (`runRosterIntent`), which queues its own hand-over the same way.
 */
export async function queueDeviceAdmissionHandOver(
  tx: Tx,
  input: {
    /** This account: the member the keys are owed to. */
    userId: string;
    /** The device the link adds. */
    deviceId: string;
    /** The version of the roster link that adds it. */
    rosterVersion: number;
    /** The roster link's row. */
    parentOutboxId: string;
  },
  deps: {
    outbox: EnqueueArchiveHandOverDeps["outbox"];
    /** Every archive key this device holds, read in the caller's transaction. */
    heldArchiveKeys: (tx: Tx) => Promise<{ conversation_id: string; key_id: string }[]>;
  },
): Promise<number> {
  const held = await deps.heldArchiveKeys(tx);
  for (const key of held) {
    const payload: ArchiveHandOverPayload = {
      conversation_id: key.conversation_id,
      [HANDOVER_KEY]: {
        user_ids: [input.userId],
        key_id: key.key_id,
        device_ids: [input.deviceId],
        devices_listed_at: input.rosterVersion,
      },
    };
    await deps.outbox.enqueue(tx, {
      op: ARCHIVE_HANDOVER_OP,
      // One per link, conversation and key: a later link adding the same device
      // again is a new admission and owes again.
      idempotency_key: `handover:${key.conversation_id}:${key.key_id}:${input.parentOutboxId}`,
      conversation_id: key.conversation_id,
      parent_outbox_id: input.parentOutboxId,
      payload: payload as unknown as Record<string, unknown>,
    });
  }
  if (held.length > 0) {
    logger.info("archiveCrypto.device_admission_queued", {
      rows: held.length,
      conversations: new Set(held.map(k => k.conversation_id)).size,
    });
  }
  return held.length;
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
    const keyId = row.request.minted_key_id ?? row.request.key_id ?? admissionKeyId;
    return (
      keyId === want.keyId &&
      row.request.user_ids.includes(want.requesterUserId) &&
      (!row.request.device_ids || row.request.device_ids.includes(want.requesterDeviceId))
    );
  });
  return row ?? null;
}

/**
 * The outbox's queued hand-over rows of a conversation, as the reconcile reads
 * them. ONE ROW THAT CANNOT BE READ DOES NOT STOP THE OTHERS: a row
 * of the retired per-member shape, or one a bug wrote, threw out of this read,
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
