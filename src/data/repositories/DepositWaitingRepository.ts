/**
 * Deposits this device received and could not settle yet (local
 * migrations 0207, 0266).
 *
 * A waiting deposit is a fact of its own, never "not received". Two forms:
 *
 *   held      nothing was stepped and the deposit cannot be judged YET: its sender's roster is
 *             unknown or behind here (`sender-unknown`, with its own `why`: no roster,
 *             `sender-unverified` / `sender-unlisted`, `awaiting-session`, a roster ahead or a
 *             newer build before the open, a listed device's credential not held
 *             `sender-credential-pending`), a private group's sender chain key has not arrived
 *             (`group-key-pending`), or its sender's admission has not (`group-member-pending`).
 *             The deposit STAYS ON THE SERVER (selective acknowledgement): the ack of
 *             its window names it `held`, and the row keeps only its seq, its mailbox, the
 *             sender hint and the reason. When it is asked again its bytes are read back by seq
 *             (`mailbox.pull {seqs}`), so it opens exactly as it would have at first. When it
 *             ends (applied, dropped, blocked, purged, expired) its RELEASE is recorded in the
 *             same transaction (`mailbox_releases`) and sent with the next ack.
 *   opened    the ratchet or the chain stepped and the plaintext must be kept ("land what you
 *             opened"): the server's copy can never be opened again here, so this sealed copy is
 *             the only one. `roster-ahead`, `update-required`, `group-state-ahead`,
 *             `group-message-pending`, `sender-credential-pending`, `history-locked`,
 *             `contact-pending`, `dm-pending`.
 *
 * ASKED AGAIN FAIRLY (local migration 0267). The sender a held wait names is
 * the deposit's outer HINT, which nothing authenticates, so no order may trust it for priority. A
 * held wait is asked again from two lanes, each a bounded share of a pass's reads:
 *
 *   woken   an event that can change it (its sender's roster reviewed, a session, a key or a door
 *           of that sender landed, a group's head moved) set `woken_ms`; the woken rows are taken
 *           one sender at a time in turn (`wokenHeld`), so one sender's backlog never keeps
 *           another's waiting. A row woken again keeps its first `woken_ms`.
 *   sweep   every held row, least recently asked first (`sweepHeld`, `next_try_ms` = when it was
 *           last asked plus the round): a row a pass did not reach keeps its place ahead of every
 *           row that pass asked. An event lost with the process is answered here.
 *
 * Every ask counts (`tries`, every path). An opened row is local and asked when due
 * (`next_try_ms`). Dropped after the deposit retention (`deposit-waiting-expired`).
 */

import { DEPOSITS_WAITING } from "@/config/deliveryTiming";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

export type WaitingForm = "held" | "opened";
export type WaitingReason =
  | "sender-unknown"
  | "group-key-pending"
  | "roster-ahead"
  | "update-required"
  | "group-state-ahead"
  /** A group deposit from an invitee whose accept this device has not applied (local 0216). */
  | "group-member-pending"
  /** A group edit that overtook the message it edits: applied when that message lands (local 0221). */
  | "group-message-pending"
  /**
   * A pairwise message opened (its session stepped) from a device the sender's roster held lists,
   * with no credential of it here to judge its certificate by (local 0295): judged again when a
   * door read serves one or its handshake admits it.
   */
  | "sender-credential-pending"
  /**
   * An opened event whose answer needs this device's history while the device is locked
   * (local 0320): applied again at the unlock.
   */
  | "history-locked"
  /**
   * An opened contact-only event (`wallets`, `wallets.want`, `tier.changed`) from the party this
   * account ASKED, which overtook that party's accept (local 0336): applied
   * again when the relation stands active (`releaseContactWaits`) or at the round, and refused by name
   * there if the relation ended instead.
   */
  | "contact-pending"
  /**
   * An opened event of a direct conversation this device does not hold yet, from this account
   * or from an account with a relation here (local 0372): applied again in the wake of the
   * transaction that lays that conversation (`releaseDmWaits`), never by the clock; removed at
   * the retention.
   */
  | "dm-pending";

export interface DepositWaitingRow {
  wait_id: string;
  mailbox_seq: number;
  deposited_min: number;
  form: WaitingForm;
  /** The mailbox a held deposit lives in; null for an opened one. */
  mailbox_id: string | null;
  payload: string;
  sender_user_id: string;
  reason: WaitingReason;
  next_try_ms: number;
  created_ms: number;
  /** When an event that can change a held wait woke it, null since it was last asked (0267). */
  woken_ms: number | null;
  /** How many times the wait was asked (0267): every path counts. */
  tries: number;
  /**
   * How many times it was asked while CONNECTED with its sender an account this device has no
   * record of (0269): only these, with the wait's age, give it up as `unjudgeable`.
   */
  unknown_asks: number;
}

/** A row as filed: `woken_ms` null and `tries` 0 unless said; `unknown_asks` 0. */
export type DepositWaitingFiling = Omit<
  DepositWaitingRow,
  "woken_ms" | "tries" | "unknown_asks"
> & {
  woken_ms?: number | null;
  tries?: number;
};

/** The columns a row is read with (a lane's window column left out). */
const ROW_COLUMNS = `wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload, sender_user_id,
  reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks`;

/** The predicate of a wait for a session (`awaiting-session`), over a row's columns. */
const SESSION_WAIT_SQL = `reason = 'sender-unknown'
  AND COALESCE(json_extract(payload, '$.why'), '') = 'awaiting-session'`;

/**
 * The predicate of a wait for a listed device's credential, over a row's columns: a group deposit
 * held unopened (`sender-unknown`, `why` `sender-credential-pending`) or a pairwise one kept
 * opened (`sender-credential-pending`, local 0295).
 */
const CREDENTIAL_WAIT_SQL = `(reason = 'sender-credential-pending'
  OR (reason = 'sender-unknown'
      AND COALESCE(json_extract(payload, '$.why'), '') = 'sender-credential-pending'))`;

/**
 * What a session of the sender landing can change, over a row's columns: a wait for a session,
 * a wait for a listed device's credential (the handshake that made the session carried it), and
 * a wait filed with no roster or door of the sender judgeable (`no-roster`, `roster-unreadable`):
 * a recovered contact's group message woken by the proof's review a moment before its handshake
 * was admitted is filed again `no-roster`, and the session is what can judge it now.
 * MUTATION: the `no-roster` waits left out — that message waits out the ten-minute round.
 */
const SESSION_WAKES_SQL = `(${SESSION_WAIT_SQL} OR ${CREDENTIAL_WAIT_SQL}
  OR (reason = 'sender-unknown'
      AND COALESCE(json_extract(payload, '$.why'), '')
          IN ('no-roster', 'roster-unreadable', 'roster-stale')))`;

/**
 * The predicate of a wait for a PIN (`anchor-unpinned`), over a row's columns:
 * a roster handshake whose proof names an account this device never pinned, with no door of it
 * here. Nothing changes it but a pin (`wakePinnedWaits`) or a door (`makeDueFor`).
 */
const PIN_WAIT_SQL = `(form = 'held' AND reason = 'sender-unknown' AND json_valid(payload)
  AND COALESCE(json_extract(payload, '$.why'), '') = 'anchor-unpinned')`;

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/**
 * An event made the rows it can change due: a held row is WOKEN (its first wake kept, its place
 * in the sweep unchanged), an opened row due now. Args: now, now.
 */
const WAKE_SET = `woken_ms = CASE WHEN form = 'held' THEN COALESCE(woken_ms, ?) ELSE woken_ms END,
  next_try_ms = CASE WHEN form = 'held' THEN next_try_ms ELSE MIN(next_try_ms, ?) END`;
/** A row the wake changes: a held one not woken yet, an opened one not due. Args: now. */
const NOT_AWAKE = `((form = 'held' AND woken_ms IS NULL) OR (form = 'opened' AND next_try_ms > ?))`;

/**
 * A held wait judged again from its sender alone (`DepositPipeline.prejudge`): filed before the
 * sender's roster could be read (`no-roster`, `roster-rate-limited`, `roster-unreadable`, and
 * `roster-stale`: held keys not fresh, the door read left to the retry pass), and
 * neither an intro handshake (its sender is read through the reply door inside the deposit) nor a
 * roster handshake (it carries its roster: judged again with its bytes, its proof taken again).
 * Kept out of the read lanes.
 * MUTATION: a roster handshake prejudged — held for a dead door, it waits `no-roster` for good
 *   once the door is closed, its proof never read again.
 */
const PREJUDGED_SQL = `(form = 'held' AND reason = 'sender-unknown' AND json_valid(payload)
  AND COALESCE(json_extract(payload, '$.why'), '')
      IN ('no-roster', 'roster-rate-limited', 'roster-unreadable', 'roster-stale')
  AND COALESCE(json_extract(payload, '$.deposit_kind'), -1) NOT IN (5, 6))`;

/**
 * A prejudged wait the lane judges now: woken, or due. One arg, the time. The lane
 * (`prejudgeDue`) and a hold's sender read (`prejudgedOf`) read it from here alone.
 */
const PREJUDGE_DUE_SQL = `${PREJUDGED_SQL} AND (woken_ms IS NOT NULL OR next_try_ms <= ?)`;

/** The held waits of a group (a private group's key or admission), by the group the payload names. */
const GROUP_WAIT_SQL = `form = 'held' AND reason IN ('group-key-pending', 'group-member-pending')
  AND json_valid(payload) AND json_extract(payload, '$.group_id') = ?`;

/**
 * Why a held deposit ended: the release names it (never sent; said in the log and kept here).
 * `unjudgeable`: its sender is an account this device has no record of at all, asked while
 * connected again and again over a day (`DEPOSITS_WAITING.unknownSenderGiveUp*`). `group-left`:
 * the group whose key or admission it waited for was left or deleted here. `held-cap`: the
 * device's own bound on held waits (`DEPOSITS_WAITING.heldPerSender` / `heldTotal`) let go of it
 * (`keepHeldBound`: unknown hints first).
 */
export type ReleaseReason =
  | "settled"
  | "unopenable"
  | "blocked"
  | "purged"
  | "expired"
  | "unjudgeable"
  | "group-left"
  | "held-cap";

/** The page of positions a list of an ack carries at most (`oh.MailboxAckMaxListed`). */
export const ACK_MAX_LISTED = 128;

/** A held wait ends: deleted, and its release owed to the server, in `tx`. */
async function releaseRow(
  tx: Tx,
  row: { wait_id: string; mailbox_id: string | null; mailbox_seq: number },
  reason: ReleaseReason,
  nowMs: number,
): Promise<void> {
  if (row.mailbox_id === null) throw new Error("only a held deposit is released");
  await tx.execute(`DELETE FROM deposits_waiting WHERE wait_id = ?`, [row.wait_id]);
  await tx.execute(
    `INSERT INTO mailbox_releases (mailbox_id, seq, reason, created_ms) VALUES (?, ?, ?, ?)
     ON CONFLICT(mailbox_id, seq) DO NOTHING`,
    [row.mailbox_id, row.mailbox_seq, reason, nowMs],
  );
}

/**
 * Every held wait `where` selects (bound by `args`), released in `tx` as SET statements: the
 * releases recorded from the rows, then the rows deleted — two statements whatever the count, so
 * a block, a leave or the expiry of tens of thousands of waits holds the write lane for two
 * statements, never two per row. `where` must select held rows only and must not
 * read `mailbox_releases`. Answers how many waits ended.
 * MUTATION: one DELETE + INSERT per row — a flood's block or expiry holds the write lane past
 *   `LANE_TURN_BOUND_MS` and fails `LocalDbStalledError`, the release lost with it.
 */
async function releaseWhere(
  tx: Tx,
  where: string,
  args: readonly (string | number | null)[],
  reason: ReleaseReason,
  nowMs: number,
): Promise<number> {
  await tx.execute(
    `INSERT INTO mailbox_releases (mailbox_id, seq, reason, created_ms)
     SELECT mailbox_id, mailbox_seq, ?, ? FROM deposits_waiting WHERE form = 'held' AND (${where})
     ON CONFLICT(mailbox_id, seq) DO NOTHING`,
    [reason, nowMs, ...args],
  );
  const res = await tx.execute(
    `DELETE FROM deposits_waiting WHERE form = 'held' AND (${where})`,
    args,
  );
  return res.rowsAffected;
}

/**
 * A sender's held deposits, released in `tx`: this account blocked them (`scope` "unjudged": the
 * `sender-unknown` ones — a blocked sender's deposits are dropped once opened, and the ones
 * that wait to be judged are not kept on the server for a month on its behalf; a group's key or
 * admission wait is the group's), or their account was purged (`scope` "all": nothing from it
 * will open, its sender keys went with it). Answers how many; the caller says it.
 * MUTATION: only deleted here — the server keeps the blocked sender's deposits for their retention.
 */
export async function releaseHeldOf(
  tx: Tx,
  senderUserId: string,
  scope: "unjudged" | "all",
  reason: "blocked" | "purged",
  nowMs: number,
): Promise<number> {
  return releaseWhere(
    tx,
    `sender_user_id = ? AND (? = 'all' OR reason = 'sender-unknown')`,
    [senderUserId, scope],
    reason,
    nowMs,
  );
}

/**
 * The held waits for a private group's key or admission, released in `tx`: this account left the
 * group, was removed from it, or it was deleted (`armConversationWipe`). Nothing of it will be
 * opened here any more (the erase drops whatever would be), so the server is told now, not in a
 * month. Answers how many.
 * MUTATION: kept — a group left behind costs a read of every waiting deposit at each sweep, for a
 *   month.
 */
export async function releaseHeldOfGroup(tx: Tx, groupId: string, nowMs: number): Promise<number> {
  return releaseWhere(tx, GROUP_WAIT_SQL, [groupId], "group-left", nowMs);
}

/**
 * Whether this device holds ANY record of the account `col` names: a contact record
 * in any state (a co-member's included), a conversation that names it (left ones too), a private
 * group's peer row or a membership that lists it, a roster or an account identity ever read, a
 * profile row. ONE definition, read by `accountOnRecord` and by the bound on held waits.
 */
const onRecordSql = (col: string) => `(EXISTS (SELECT 1 FROM contacts WHERE peer_user_id = ${col})
    OR EXISTS (SELECT 1 FROM conversation_participants WHERE user_id = ${col})
    OR EXISTS (SELECT 1 FROM group_log_peers WHERE account_id = ${col})
    OR EXISTS (SELECT 1 FROM group_log_membership WHERE instr(members, '"' || ${col} || '"') > 0)
    OR EXISTS (SELECT 1 FROM peer_rosters WHERE peer_user_id = ${col})
    OR EXISTS (SELECT 1 FROM peer_account_identities WHERE peer_user_id = ${col})
    OR EXISTS (SELECT 1 FROM users WHERE user_id = ${col}))`;

/** The oldest `?` held waits under the hint `?`. Args: the hint, the count. */
const OLDEST_OF_HINT = `wait_id IN (SELECT wait_id FROM deposits_waiting
    WHERE form = 'held' AND sender_user_id = ?
    ORDER BY created_ms, mailbox_seq, wait_id LIMIT ?)`;

/**
 * The next hint to pay for the total: among the hints this device has NO record of, the one
 * holding the most, then the one waiting longest. The hints are ordered first and judged in that
 * order until one has no record (the ordered subquery is not flattened: `LIMIT -1`), so the
 * record is read for the few large hints ahead of it, never for every name of a flood.
 */
const NEXT_UNKNOWN_HINT = `SELECT h.hint_id AS id FROM (
    SELECT sender_user_id AS hint_id, COUNT(*) AS n, MIN(created_ms) AS first_ms
      FROM deposits_waiting WHERE form = 'held'
     GROUP BY sender_user_id ORDER BY n DESC, first_ms, hint_id LIMIT -1) h
  WHERE NOT ${onRecordSql("h.hint_id")} LIMIT 1`;

/**
 * The device's own bound on held waits, kept in the
 * filing's transaction, each release by name (`mailbox.held_cap_released`, release `held-cap`).
 * Answers how many were released.
 *
 *  - Past `DEPOSITS_WAITING.heldPerSender` under `senderUserId`: that hint's OLDEST waits.
 *  - Past `heldTotal` in all: first the waits of hints this device has NO RECORD of (the class
 *    nothing here can judge, `accountOnRecord`), the hint holding the most first, its oldest
 *    first — a flood under one unknown name pays for itself, one under many unknown names lets
 *    go of its own oldest. Only when no such wait is left, i.e. every held wait (the new one
 *    included) names an account on record, the oldest of the hint holding the most. So a known
 *    sender's wait is NEVER released to make room for an unknown hint: at a total reached by
 *    known senders only, a new unknown filing is released at once (`insert` answers `capped`),
 *    and its window's ack deletes it.
 * MUTATION: no bound — a contact's held deposits (under its own name or a borrowed one) pile up to
 *   the server's bound, and every sender to this device is refused MAILBOX_FULL.
 * MUTATION: past the total, the hint holding the most whatever its record — a flood under many
 *   unknown names (one wait each) makes a contact with two waits the largest, and lets go of
 *   them one filing at a time.
 */
async function keepHeldBound(tx: Tx, senderUserId: string, nowMs: number): Promise<number> {
  let released = 0;
  const ofHint = await tx.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM deposits_waiting WHERE form = 'held' AND sender_user_id = ?`,
    [senderUserId],
  );
  const overHint = (ofHint?.n ?? 0) - DEPOSITS_WAITING.heldPerSender;
  if (overHint > 0) {
    const n = await releaseWhere(tx, OLDEST_OF_HINT, [senderUserId, overHint], "held-cap", nowMs);
    logger.warn("mailbox.held_cap_released", { why: "sender", count: n });
    released += n;
  }
  const all = await tx.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM deposits_waiting WHERE form = 'held'`,
  );
  let overTotal = (all?.n ?? 0) - DEPOSITS_WAITING.heldTotal;
  while (overTotal > 0) {
    const unknown = await tx.get<{ id: string }>(NEXT_UNKNOWN_HINT);
    if (!unknown) break;
    const n = await releaseWhere(tx, OLDEST_OF_HINT, [unknown.id, overTotal], "held-cap", nowMs);
    if (n === 0) break;
    logger.warn("mailbox.held_cap_released", { why: "total-unknown", count: n });
    released += n;
    overTotal -= n;
  }
  if (overTotal > 0) {
    // Every held wait names an account on record: the hint holding the most pays.
    const most = await tx.get<{ sender_user_id: string }>(
      `SELECT sender_user_id FROM deposits_waiting WHERE form = 'held'
        GROUP BY sender_user_id ORDER BY COUNT(*) DESC, MIN(created_ms) LIMIT 1`,
    );
    if (most) {
      const n = await releaseWhere(
        tx,
        OLDEST_OF_HINT,
        [most.sender_user_id, overTotal],
        "held-cap",
        nowMs,
      );
      logger.warn("mailbox.held_cap_released", { why: "total", count: n });
      released += n;
    }
  }
  return released;
}

/**
 * Told after the commit of a transaction that made kept events due — a peer's `contact-pending`
 * events, or the `dm-pending` messages of a conversation just laid: the parked lane applies them
 * at once (`wireDelivery`), never behind the retry pass's held reads.
 */
export const CONTACT_WAITS_DUE = "contact_waits_due";

/**
 * The relation with `senderUserId` stands active IN `tx` (this device applied its accept, or the
 * contact record laid it active, a sibling's accept included): its contact-only events that
 * overtook the accept (`contact-pending`) are due in that transaction, so a lane that dies after
 * the commit leaves them due for the next pass, and `CONTACT_WAITS_DUE` asks the parked lane
 * after the commit. Idempotent: rows already due are not counted again. Answers how many.
 * MUTATION: not made due — the early `wallets` waits out the ten-minute round.
 */
export async function releaseContactWaits(
  tx: Tx,
  senderUserId: string,
  nowMs: number,
): Promise<number> {
  const res = await tx.execute(
    `UPDATE deposits_waiting SET next_try_ms = ?
      WHERE form = 'opened' AND reason = 'contact-pending' AND sender_user_id = ?
        AND next_try_ms > ?`,
    [nowMs, senderUserId, nowMs],
  );
  if (res.rowsAffected > 0) {
    logger.info("contact_waits.due", { count: res.rowsAffected });
    tx.emit(CONTACT_WAITS_DUE);
  }
  return res.rowsAffected;
}

/**
 * The direct conversation `conversationId` was laid IN `tx`: what arrived for it before it was
 * (`dm-pending`) is due in that transaction, so a lane that dies after the commit leaves it due
 * for the next pass, and `CONTACT_WAITS_DUE` asks the parked lane after the commit. They are
 * applied in mailbox order, so an edit or a reaction comes after its message. Answers how many.
 * MUTATION: not made due — the messages kept for the chat wait out the retention and are lost.
 */
export async function releaseDmWaits(
  tx: Tx,
  conversationId: string,
  nowMs: number,
): Promise<number> {
  const res = await tx.execute(
    `UPDATE deposits_waiting SET next_try_ms = ?
      WHERE form = 'opened' AND reason = 'dm-pending'
        AND json_extract(payload, '$.dm_conversation') = ?
        AND next_try_ms > ?`,
    [nowMs, conversationId, nowMs],
  );
  if (res.rowsAffected > 0) {
    logger.info("dm_waits.due", { count: res.rowsAffected });
    tx.emit(CONTACT_WAITS_DUE);
  }
  return res.rowsAffected;
}

/**
 * The relation of `conversationId` ended (the chat erased, a refused request closed) IN `tx`: what
 * was kept for it (`dm-pending`) can never be applied and goes now, by name, not at the retention.
 * Answers the mailbox positions dropped.
 * MUTATION: left — a refused requester's messages stay on the device, sealed, for 30 days.
 */
export async function dropDmWaits(tx: Tx, conversationId: string): Promise<number[]> {
  const rows = await tx.getAll<{ wait_id: string; mailbox_seq: number }>(
    `SELECT wait_id, mailbox_seq FROM deposits_waiting
      WHERE form = 'opened' AND reason = 'dm-pending'
        AND json_extract(payload, '$.dm_conversation') = ?`,
    [conversationId],
  );
  for (const row of rows) {
    await tx.execute(`DELETE FROM deposits_waiting WHERE wait_id = ?`, [row.wait_id]);
  }
  if (rows.length > 0) {
    logger.info("dm_waits.dropped", { count: rows.length, why: "relation-ended" });
  }
  return rows.map(r => r.mailbox_seq);
}

/**
 * Whether an event of `conversationId` earlier in the mailbox than `mailboxSeq` is still kept
 * (`dm-pending`): a later edit or delete of a message that has not been applied yet must run
 * behind it, never be dropped for missing it.
 */
export async function dmKeptAhead(
  tx: Tx,
  conversationId: string,
  mailboxSeq: number,
): Promise<boolean> {
  const row = await tx.get<{ n: number }>(
    `SELECT 1 AS n FROM deposits_waiting
      WHERE form = 'opened' AND reason = 'dm-pending'
        AND json_extract(payload, '$.dm_conversation') = ? AND mailbox_seq < ?
      LIMIT 1`,
    [conversationId, mailboxSeq],
  );
  return row !== null;
}

/**
 * Before a `dm-pending` event is kept, in `tx`: a sender already at `cap` kept events loses its
 * OLDEST, so one readable sender never fills the device. Answers the mailbox positions dropped,
 * for their names in the log.
 * MUTATION: no bound — a co-member naming made-up conversations keeps everything for 30 days.
 */
export async function makeRoomForDmPending(
  tx: Tx,
  senderUserId: string,
  cap: number,
): Promise<number[]> {
  const over = await tx.getAll<{ wait_id: string; mailbox_seq: number }>(
    `SELECT wait_id, mailbox_seq FROM deposits_waiting
      WHERE form = 'opened' AND reason = 'dm-pending' AND sender_user_id = ?
      ORDER BY mailbox_seq DESC LIMIT -1 OFFSET ?`,
    [senderUserId, Math.max(0, cap - 1)],
  );
  for (const row of over) {
    await tx.execute(`DELETE FROM deposits_waiting WHERE wait_id = ?`, [row.wait_id]);
  }
  return over.map(row => row.mailbox_seq);
}

/**
 * The slot a `contact-pending` event fills: ONE kept event per sender and event type. A
 * party this account asked and that never accepts could otherwise fill the device with
 * kept events, each acked off the server (its door's bound refills), each sealed, stored and
 * applied again every round for the retention. One is enough because these events are state, not
 * a stream: `wallets` is the sender's whole current answer and is ordered by its `version` (the
 * applier keeps only the highest, `applyWallets`), so the highest version is the one to keep;
 * `wallets.want` and `tier.changed` carry nothing an earlier copy says that a later one does not
 * (an ask, a "read my tier again"), so the later deposit (higher mailbox seq) is kept.
 */
export interface ContactSlot {
  type: string;
  /** The event's own order (`wallets`), or null: then the mailbox position orders. */
  version: number | null;
}

/** Whether `a` is newer than `b` (`ContactSlot`): by version when both carry one, else by seq. */
function slotNewer(
  a: { version: number | null; seq: number },
  b: { version: number | null; seq: number },
): boolean {
  if (a.version !== null && b.version !== null && a.version !== b.version) {
    return a.version > b.version;
  }
  return a.seq > b.seq;
}

/**
 * Before a `contact-pending` event is kept, in `tx`: an older kept event of the same slot is
 * deleted (an opened row: nothing is owed to the server), and when a NEWER one is kept already the
 * caller keeps nothing (`superseded`). Answers `keep` or `superseded`.
 * MUTATION: every event kept — a burst of one sender's announcements is a row each, re-sealed every
 *   round for the retention.
 * MUTATION: the newest by arrival only — an older `wallets` answer that arrives last replaces the
 *   newer one, and the friend's old addresses are stored.
 */
export async function takeContactSlot(
  tx: Tx,
  senderUserId: string,
  slot: ContactSlot,
  mailboxSeq: number,
): Promise<"keep" | "superseded"> {
  const held = await tx.getAll<{ wait_id: string; mailbox_seq: number; version: number | null }>(
    `SELECT wait_id, mailbox_seq, json_extract(payload, '$.contact_slot.version') AS version
       FROM deposits_waiting
      WHERE form = 'opened' AND reason = 'contact-pending' AND sender_user_id = ?
        AND json_extract(payload, '$.contact_slot.type') = ?`,
    [senderUserId, slot.type],
  );
  const mine = { version: slot.version, seq: mailboxSeq };
  if (held.some(h => !slotNewer(mine, { version: h.version, seq: h.mailbox_seq }))) {
    return "superseded";
  }
  for (const h of held) {
    await tx.execute(`DELETE FROM deposits_waiting WHERE wait_id = ?`, [h.wait_id]);
  }
  return "keep";
}

/** Whether this account blocked `userId` (the block's projection, `user_blocks`). */
async function blockedHere(tx: Tx, userId: string): Promise<boolean> {
  return (
    (await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM user_blocks WHERE blocked_user_id = ? LIMIT 1`,
      [userId],
    )) !== null
  );
}

/**
 * What a filing became: filed, the wait already standing for that deposit, its sender blocked, or
 * released at once by the device's bound (`capped`: an unknown hint at a total held by known
 * senders, `keepHeldBound`).
 */
export type Filed = "filed" | "standing" | "blocked" | "capped";

export class DepositWaitingRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Filed in `tx`. A held deposit filed again (a retry that still cannot judge it) takes back the
   * release its retry recorded first: it stays on the server.
   *
   * ONE HELD WAIT PER DEPOSIT (local 0267): a page read again after the app was
   * killed between its commits and the cursor's files the same seq again; the wait that stands is
   * kept (`standing`), so one settling never leaves a twin to read the deposit "gone".
   *
   * A BLOCKED SENDER'S UNJUDGED DEPOSIT IS NOT HELD: one already on its way when
   * the block landed, or a retry that ran on a row the block had just released, would otherwise
   * be held for the retention on the blocked sender's behalf. Nothing is filed (`blocked`): at its
   * first filing its window's ack deletes it, at a retry the release its retry recorded stands.
   * A NEW held wait is filed within the device's bound on held waits (`keepHeldBound`): past it,
   * waits are released by name in the same transaction (unknown hints first); a filing released
   * at once by it answers `capped`.
   * MUTATION: the release kept on a re-file — the next ack deletes a deposit this device still
   *   waits on.
   * MUTATION: a second held wait filed for a seq — one settles and releases it, the other reads it
   *   "gone", the contract break's error.
   */
  async insert(tx: Tx, row: DepositWaitingFiling): Promise<Filed> {
    if (row.form === "held") {
      if (row.mailbox_id === null) throw new Error("a held deposit names its mailbox");
      if (row.reason === "sender-unknown" && (await blockedHere(tx, row.sender_user_id))) {
        return "blocked";
      }
      await tx.execute(`DELETE FROM mailbox_releases WHERE mailbox_id = ? AND seq = ?`, [
        row.mailbox_id,
        row.mailbox_seq,
      ]);
    }
    const res = await tx.execute(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
          payload, sender_user_id, reason, next_try_ms, created_ms, woken_ms, tries)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mailbox_id, mailbox_seq) WHERE form = 'held' DO NOTHING`,
      [
        row.wait_id,
        row.mailbox_seq,
        row.deposited_min,
        row.form,
        row.mailbox_id,
        row.payload,
        row.sender_user_id,
        row.reason,
        row.next_try_ms,
        row.created_ms,
        row.woken_ms ?? null,
        row.tries ?? 0,
      ],
    );
    if (res.rowsAffected !== 1) return "standing";
    if (row.form === "held") {
      await keepHeldBound(tx, row.sender_user_id, Date.now());
      if (!(await this.stands(tx, row.wait_id))) return "capped";
    }
    return "filed";
  }

  /** The row `waitId` still stands, read in `tx` (a retry's snapshot may be stale). */
  async stands(tx: Tx, waitId: string): Promise<boolean> {
    return (
      (await tx.get<{ one: number }>(`SELECT 1 AS one FROM deposits_waiting WHERE wait_id = ?`, [
        waitId,
      ])) !== null
    );
  }

  /**
   * A deposit from `senderUserId` is held unopened as `sender-unknown`: this device holds no door
   * or roster of the sender to read it by. The door pass looks up such a contact first.
   */
  async heldUnknownFrom(senderUserId: string): Promise<boolean> {
    const rows = await this.db.getAllFresh<{ one: number }>(
      `SELECT 1 AS one FROM deposits_waiting
        WHERE sender_user_id = ? AND reason = 'sender-unknown' LIMIT 1`,
      [senderUserId],
    );
    return rows.length > 0;
  }

  /** The opened rows due at `nowMs`, longest due first, at most `limit` (they are local). */
  async dueOpened(nowMs: number, limit: number): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting WHERE form = 'opened' AND next_try_ms <= ?
        ORDER BY next_try_ms, mailbox_seq LIMIT ?`,
      [nowMs, limit],
    );
  }

  /**
   * The parked opened rows due at `nowMs` (`group-state-ahead`, `group-message-pending`,
   * `contact-pending`, `dm-pending`), longest due first, at most `limit`: the parked lane's
   * (`DepositPipeline.applyParked`).
   */
  async dueParked(nowMs: number, limit: number): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting
        WHERE form = 'opened'
          AND reason IN ('group-state-ahead', 'group-message-pending', 'contact-pending',
                         'dm-pending')
          AND next_try_ms <= ?
        ORDER BY next_try_ms, mailbox_seq LIMIT ?`,
      [nowMs, limit],
    );
  }

  /**
   * The woken held rows, at most `limit`, the senders taken IN TURN: each sender's first, then
   * each one's second, … — within a sender its waits for a session after the rest (a handshake
   * before the messages that ride the session it creates), then the LEAST ASKED first (`tries`,
   * every ask counts), then by position; among senders, the longest woken first. A sender with a
   * thousand woken rows takes one place a turn, as one with one does (the hint is
   * unauthenticated, so the turn is fair to every name). Within a name the least asked lead: rows
   * filed under a BORROWED name, asked and waited again, sink behind that name's rows not asked
   * yet, so a flood filed first cannot keep the real sender's rows behind it for ever.
   * MUTATION: by `woken_ms` alone — one review of a contact with a thousand waits keeps every
   *   other sender's woken rows behind them for days.
   * MUTATION: by position within a sender — M rows filed under a contact's name ahead of its real
   *   ones are read first at every wake, M/64 passes before the real ones.
   */
  async wokenHeld(limit: number): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      // The outer list is written out, not ${ROW_COLUMNS}: the outer query orders by the inner
      // one's columns, and db-lint prepares it with every interpolation as a bound value.
      `SELECT wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload, sender_user_id,
              reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks FROM (
         SELECT wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload, sender_user_id,
                reason, next_try_ms, created_ms, woken_ms, tries, unknown_asks, ROW_NUMBER() OVER (
                  PARTITION BY sender_user_id
                  ORDER BY (${SESSION_WAIT_SQL}), tries, mailbox_seq) AS turn
           FROM deposits_waiting
          WHERE form = 'held' AND woken_ms IS NOT NULL AND NOT ${PREJUDGED_SQL})
        ORDER BY turn, woken_ms, mailbox_seq LIMIT ?`,
      [limit],
    );
  }

  /**
   * How many held rows are woken (their sender became readable, `woken_ms`) and wait for the
   * retry pass's read lanes: the held half of the mailbox's catch-up (`mailboxCatchUp.ts`). The
   * prejudge lane's rows are not counted: they need no read and cost a pass nothing.
   */
  async wokenHeldCount(): Promise<number> {
    const rows = await this.db.getAllFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM deposits_waiting
        WHERE form = 'held' AND woken_ms IS NOT NULL AND NOT ${PREJUDGED_SQL}`,
      [],
    );
    if (rows.length !== 1) throw new Error("wokenHeldCount: COUNT answered no row");
    return rows[0].n;
  }

  /**
   * The held rows the round has reached (`next_try_ms <= nowMs`) and no event woke, least
   * recently asked first, at most `limit`: a row a pass did not reach keeps its place ahead of
   * every row that pass asked, so every held row is asked within a bounded number of passes.
   * MUTATION: by position (or by tries) — the rows at the head, asked and never judged, take every
   *   pass and the rest wait out the retention.
   */
  async sweepHeld(nowMs: number, limit: number): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting
        WHERE form = 'held' AND woken_ms IS NULL AND next_try_ms <= ? AND NOT ${PREJUDGED_SQL}
        ORDER BY next_try_ms, mailbox_seq LIMIT ?`,
      [nowMs, limit],
    );
  }

  /**
   * The held waits judged from their sender alone (`PREJUDGED_SQL`) that are woken or due, the
   * woken first (longest woken), then least recently asked, at most `limit`: their own lane, which
   * costs no read, so a flood naming accounts nobody knows never takes a read or a place from the
   * waits that need one.
   * MUTATION: in the read lanes — a flood of random hints takes the sweep, and every legitimate
   *   held deposit waits behind it.
   */
  async prejudgeDue(nowMs: number, limit: number): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting
        WHERE ${PREJUDGE_DUE_SQL}
        ORDER BY (woken_ms IS NULL), COALESCE(woken_ms, next_try_ms), mailbox_seq LIMIT ?`,
      [nowMs, limit],
    );
  }

  /**
   * One sender's waits of the prejudge lane that the lane would judge NOW (`PREJUDGE_DUE_SQL`:
   * woken, or due at `nowMs`), in mailbox order, at most `limit`: what a read of that sender's
   * roster started at the hold settles when it lands. A row in its backoff is
   * not one of them; the rest stay due, and the next pass judges them.
   */
  async prejudgedOf(
    senderUserId: string,
    nowMs: number,
    limit: number,
  ): Promise<DepositWaitingRow[]> {
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting
        WHERE ${PREJUDGE_DUE_SQL} AND sender_user_id = ?
        ORDER BY mailbox_seq LIMIT ?`,
      [nowMs, senderUserId, limit],
    );
  }

  /**
   * A wait judged from its sender alone whose sender CAN be judged now (a roster or a door of that
   * account is here): it leaves that lane for the read lanes (`why` `sender-known`) and is woken,
   * so it is read in its sender's turn.
   */
  async senderKnown(waitId: string, nowMs: number): Promise<void> {
    await this.db.execute(
      `UPDATE deposits_waiting
          SET payload = json_set(payload, '$.why', 'sender-known'),
              woken_ms = COALESCE(woken_ms, ?)
        WHERE wait_id = ?`,
      [nowMs, waitId],
    );
  }

  /**
   * Held rows of `mailboxId` that are neither due nor woken, least recently asked first, at most
   * `limit`, none of `exclude`: what fills a read by seqs to its batch, so a read never names one
   * sender's deposits alone. They are asked like any other — but a wait for a pin,
   * which no read can change, is never one of them.
   * MUTATION: pin waits taken — a held handshake of an unpinned account is read back and its
   *   proof refused again at every pass that reads anything (seq 17).
   */
  async coverHeld(
    mailboxId: string,
    exclude: readonly string[],
    nowMs: number,
    limit: number,
  ): Promise<DepositWaitingRow[]> {
    if (limit <= 0) return [];
    return this.db.getAllFresh<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting
        WHERE form = 'held' AND mailbox_id = ? AND woken_ms IS NULL AND next_try_ms > ?
          AND NOT ${PREJUDGED_SQL} AND NOT ${PIN_WAIT_SQL}
          AND wait_id NOT IN (SELECT value FROM json_each(?))
        ORDER BY next_try_ms, mailbox_seq LIMIT ?`,
      [mailboxId, nowMs, JSON.stringify(exclude), limit],
    );
  }

  /**
   * The waits for a pin whose sender this device has pinned now (`peer_account_identities`, an
   * account on the vanish tombstone apart, as `PeerTrustRepository`'s `NOT_PURGED`) are woken.
   * Read as a fact at every retry pass, not told by an event: a pin lands by many roads (a door
   * read, a group's roster read, a refresh) and one whose wake died with the process is still
   * answered. Answers how many were woken.
   * MUTATION: the purge filter dropped — a vanished account's kept pin wakes its waits, which
   *   are refused unpinned again, at every pass.
   */
  async wakePinnedWaits(nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE ${PIN_WAIT_SQL} AND ${NOT_AWAKE}
          AND sender_user_id IN (
            SELECT i.peer_user_id FROM peer_account_identities i
             WHERE NOT EXISTS (SELECT 1 FROM purged_users p WHERE p.user_id = i.peer_user_id))`,
      [nowMs, nowMs, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * The waits filed with no door or roster of their sender to judge it by (`no-roster`,
   * `roster-unreadable`) whose sender's contact record, laid here since the wait was last asked,
   * holds an open door from that sender, are woken. Read as a fact at every retry pass, the
   * first of a process included, beside the event (`DOORS_CHANGED` from the record's lay): a
   * wake that died with the process is still answered at once, not at the ten-minute sweep.
   * "Since last asked": a held wait of these is asked again a round later (`next_try_ms` is its
   * last ask plus `retryEveryMs`), and the record's `set_at` says when it was written; a wait
   * asked after the record and still not judgeable is left to its round, so a door that does not
   * answer costs no read every pass. Answers how many were woken.
   * MUTATION: no "since last asked" — a contact whose door does not answer is read every pass.
   * MUTATION: closed doors counted — a contact whose doors all closed wakes its waits again.
   */
  async wakeContactDoorWaits(nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE form = 'held' AND reason = 'sender-unknown' AND json_valid(payload)
          AND COALESCE(json_extract(payload, '$.why'), '') IN ('no-roster', 'roster-unreadable')
          AND ${NOT_AWAKE}
          AND EXISTS (
            SELECT 1 FROM account_records_local r
              JOIN json_each(CASE WHEN json_valid(r.body) THEN r.body ELSE '{}' END,
                             '$.doors_from_peer') d
             WHERE r.kind = 'contact' AND r.key = deposits_waiting.sender_user_id
               AND r.deleted = 0
               AND r.set_at / 1024 >= deposits_waiting.next_try_ms - ?
               AND d.type = 'object'
               AND json_extract(d.value, '$.closed_at') IS NULL
               AND json_extract(d.value, '$.expires_min') > ?)`,
      [nowMs, nowMs, nowMs, DEPOSITS_WAITING.retryEveryMs, Math.floor(nowMs / 60_000)],
    );
    return res.rowsAffected;
  }

  /**
   * The held waits standing now and how long until the next of them is asked (0: one is woken;
   * null: none stands), for the retry pass's line: a pass that read nothing says what it left.
   * One read over the held rows (`idx_deposits_waiting_held`).
   */
  async heldStanding(nowMs: number): Promise<{ standing: number; nextDueInMs: number | null }> {
    const rows = await this.db.getAllFresh<{ n: number; due: number | null }>(
      `SELECT COUNT(*) AS n,
              MIN(CASE WHEN woken_ms IS NOT NULL THEN 0 ELSE next_try_ms END) AS due
         FROM deposits_waiting WHERE form = 'held'`,
      [],
    );
    if (rows.length !== 1) throw new Error("heldStanding: COUNT answered no row");
    const { n, due } = rows[0];
    return { standing: n, nextDueInMs: n === 0 || due === null ? null : Math.max(0, due - nowMs) };
  }

  /** A sender's roster, doors or key changed: its rows are woken (held) or due (opened). */
  async makeDueFor(senderUserId: string, nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET} WHERE sender_user_id = ? AND ${NOT_AWAKE}`,
      [nowMs, nowMs, senderUserId, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * The door a page's door-form roster proof named was read off the page: the sender's
   * deposits held for THAT door (`proof-door-unread`, `proof_door` the tag of its token) are woken, and the retry pass judges them by the
   * remembered answer. Answers how many were woken.
   */
  async wakeProofDoorWaits(
    senderUserId: string,
    proofDoorTag: string,
    nowMs: number,
  ): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND form = 'held' AND reason = 'sender-unknown'
          AND json_valid(payload)
          AND COALESCE(json_extract(payload, '$.why'), '') = 'proof-door-unread'
          AND json_extract(payload, '$.proof_door') = ?
          AND ${NOT_AWAKE}`,
      [nowMs, nowMs, senderUserId, proofDoorTag, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * A sender's doors changed (`DOORS_CHANGED`): what a door read can answer is due now — the
   * sender-unknown family (a held deposit whose sender could not be judged, an opened one kept
   * for a roster ahead or for a listed device's credential). Never a key wait: a door brings no
   * key (every door change re-read every key wait of the sender, up to
   * seven times a row). Answers how many it woke.
   * MUTATION: every row of the sender (`makeDueFor`) — a group's key waits re-read on every door.
   */
  async makeSenderWaitsDueFor(senderUserId: string, nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND ${NOT_AWAKE}
          AND reason IN ('sender-unknown', 'roster-ahead', 'sender-credential-pending')`,
      [nowMs, nowMs, senderUserId, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * A key of ONE chain landed (`SENDER_KEY_LANDED`). Woken (held) or made
   * due: the rows of this sender ACCOUNT whose reason is `group-key-pending` and whose payload names
   * this `group_id`, and either names this `sender_device_id` AND this `epoch`, or names no
   * `sender_device_id` at all (filed before the chain was recorded: nothing says it is not this
   * one's). A row naming another device, or this device with another epoch (or none), is left.
   * Answers how many it woke.
   * MUTATION: by sender alone (`makeDueFor`) — a key for G1 re-reads every G2 message still
   *   waiting for its own, each read a try.
   */
  async makeKeyWaitsDueForChain(
    chain: { groupId: string; senderUserId: string; senderDeviceId: string; epoch: number },
    nowMs: number,
  ): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND reason = 'group-key-pending' AND ${NOT_AWAKE}
          AND json_valid(payload) AND json_extract(payload, '$.group_id') = ?
          AND (json_extract(payload, '$.sender_device_id') IS NULL
               OR (json_extract(payload, '$.sender_device_id') = ?
                   AND json_extract(payload, '$.epoch') = ?))`,
      [nowMs, nowMs, chain.senderUserId, nowMs, chain.groupId, chain.senderDeviceId, chain.epoch],
    );
    return res.rowsAffected;
  }

  /**
   * A sender's key landed IN `tx`: its deposits waiting for a key (`group-key-pending`) are due
   * (woken) in that transaction, so the retry pass that applied the key takes them in its held
   * lanes (`DepositPipeline.retryWaiting` asks the opened rows first), never a pass a listener
   * starts after the commit.
   */
  async makeKeyWaitsDue(tx: Tx, senderUserId: string, nowMs: number): Promise<void> {
    await tx.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND reason = 'group-key-pending' AND ${NOT_AWAKE}`,
      [nowMs, nowMs, senderUserId, nowMs],
    );
  }

  /**
   * How many sender keys `senderUserId` has parked here with no state of their group read yet
   * (`no_state_key`), the slot `except` names left out: the cap is judged
   * before that slot's old key is replaced.
   */
  async countNoStateKeyParks(
    tx: Tx,
    senderUserId: string,
    except: { conversationId: string; senderDeviceId: string; epoch: number },
  ): Promise<number> {
    const row = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM deposits_waiting
        WHERE form = 'opened' AND reason = 'group-state-ahead' AND sender_user_id = ?
          AND json_extract(payload, '$.no_state_key') IS NOT NULL
          AND NOT (json_extract(payload, '$.no_state_key.conversation_id') = ?
                   AND json_extract(payload, '$.no_state_key.sender_device_id') = ?
                   AND json_extract(payload, '$.no_state_key.epoch') IS ?)`,
      [senderUserId, except.conversationId, except.senderDeviceId, except.epoch],
    );
    return row?.n ?? 0;
  }

  /**
   * The key of one epoch one sender device parked for one conversation with no state read (at
   * most one per epoch is kept: a resend of that key): removed in `tx`, replaced by the copy the
   * caller parks. A key of another epoch is another key and keeps its own park. An opened row:
   * nothing is owed to the server (its window's ack took the server's copy).
   */
  async dropNoStateKeyPark(
    tx: Tx,
    conversationId: string,
    sender: { userId: string; deviceId: string },
    epoch: number,
  ): Promise<void> {
    await tx.execute(
      `DELETE FROM deposits_waiting
        WHERE form = 'opened' AND reason = 'group-state-ahead' AND sender_user_id = ?
          AND json_extract(payload, '$.no_state_key.conversation_id') = ?
          AND json_extract(payload, '$.no_state_key.sender_device_id') = ?
          AND json_extract(payload, '$.no_state_key.epoch') IS ?`,
      [sender.userId, conversationId, sender.deviceId, epoch],
    );
  }

  /**
   * The lowest message number among the held waits for one sender device's chain of one epoch
   * (`group-key-pending`, filed with the chain they wait for), read in `tx`; null when none says.
   * What a `group.key-want` asks to be handed from (Part B).
   */
  async lowestKeyWait(
    tx: Tx,
    wait: { groupId: string; senderUserId: string; senderDeviceId: string; epoch: number },
  ): Promise<number | null> {
    const row = await tx.get<{ n: number | null }>(
      `SELECT MIN(json_extract(payload, '$.message_number')) AS n FROM deposits_waiting
        WHERE reason = 'group-key-pending' AND sender_user_id = ?
          AND json_extract(payload, '$.group_id') = ?
          AND json_extract(payload, '$.sender_device_id') = ?
          AND json_extract(payload, '$.epoch') = ?`,
      [wait.senderUserId, wait.groupId, wait.senderDeviceId, wait.epoch],
    );
    return row?.n ?? null;
  }

  /**
   * The message numbers of the held waits on one sender device's chain of one epoch, lowest
   * first, at most `limit`, read in `tx`: what a `group.key-want` names (B7.1).
   */
  async keyWaitNumbers(
    tx: Tx,
    wait: { groupId: string; senderUserId: string; senderDeviceId: string; epoch: number },
    limit: number,
  ): Promise<number[]> {
    const rows = await tx.getAll<{ n: number }>(
      `SELECT DISTINCT json_extract(payload, '$.message_number') AS n FROM deposits_waiting
        WHERE reason = 'group-key-pending' AND sender_user_id = ?
          AND json_extract(payload, '$.group_id') = ?
          AND json_extract(payload, '$.sender_device_id') = ?
          AND json_extract(payload, '$.epoch') = ?
          AND json_extract(payload, '$.message_number') IS NOT NULL
        ORDER BY n LIMIT ?`,
      [wait.senderUserId, wait.groupId, wait.senderDeviceId, wait.epoch, limit],
    );
    return rows.map(r => r.n);
  }

  /**
   * The waiting numbers of one chain a new want may name, lowest first, at most `limit`, read in
   * `tx`: those no want of this device named, or named at or before `askedBeforeMs` and not
   * answered (`group_key_want_numbers`, local 0299). A number answered without its key is never
   * named again: its next open refuses it by name. Filtered here, before the limit, so 200
   * numbers already asked never hide the 201st that was not.
   */
  async unaskedKeyWaitNumbers(
    tx: Tx,
    wait: { groupId: string; senderUserId: string; senderDeviceId: string; epoch: number },
    askedBeforeMs: number,
    limit: number,
  ): Promise<number[]> {
    const rows = await tx.getAll<{ n: number }>(
      `SELECT DISTINCT json_extract(d.payload, '$.message_number') AS n FROM deposits_waiting d
        WHERE d.reason = 'group-key-pending' AND d.sender_user_id = ?
          AND json_extract(d.payload, '$.group_id') = ?
          AND json_extract(d.payload, '$.sender_device_id') = ?
          AND json_extract(d.payload, '$.epoch') = ?
          AND json_extract(d.payload, '$.message_number') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM group_key_want_numbers k
             WHERE k.conversation_id = ? AND k.sender_user_id = ? AND k.sender_device_id = ?
               AND k.epoch = ? AND k.message_number = json_extract(d.payload, '$.message_number')
               AND (k.answered_ms IS NOT NULL OR k.asked_ms > ?))
        ORDER BY n LIMIT ?`,
      [
        wait.senderUserId,
        wait.groupId,
        wait.senderDeviceId,
        wait.epoch,
        wait.groupId,
        wait.senderUserId,
        wait.senderDeviceId,
        wait.epoch,
        askedBeforeMs,
        limit,
      ],
    );
    return rows.map(r => r.n);
  }

  /**
   * A sender's roster was reviewed and this device now holds version `rosterVersion` of it: the
   * rows the review CAN change are due now — a deposit whose device was judged by an
   * older roster (or by none), a sender that had no roster or door held, the messages waiting
   * for the session its handshake creates (taken in mailbox order behind it), an opened
   * deposit kept for a roster ahead, and a deposit kept for a listed device's credential (a
   * review reads the door that serves it). A device judged unlisted by this very version is not
   * asked again: only a newer roster can list it. A key, a membership or a message the group
   * owes is not the review's to answer.
   */
  async makeDueAfterReview(
    senderUserId: string,
    rosterVersion: number,
    nowMs: number,
  ): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND ${NOT_AWAKE}
          AND (reason IN ('roster-ahead', 'sender-credential-pending')
               OR (reason = 'sender-unknown'
                   AND (json_extract(payload, '$.why') IS NULL
                        OR json_extract(payload, '$.why') NOT IN ('sender-unverified', 'sender-unlisted')
                        OR COALESCE(json_extract(payload, '$.roster_version'), -1) < ?)))`,
      [nowMs, nowMs, senderUserId, nowMs, rosterVersion],
    );
    return res.rowsAffected;
  }

  /**
   * A session with one of the sender's devices landed: what waited for one (`awaiting-session`)
   * is due now, what waited for a listed device's credential — the handshake that made the
   * session carried it, admitted against a carried roster (`ServedKeysCache.admit`) — and what
   * was filed with no roster of the sender judgeable (`SESSION_WAKES_SQL`). Nothing else: a
   * session lists no device and reads no roster.
   * MUTATION: the credential waits left out — after a full recovery the new phone's group
   *   message that came ahead of its handshake waits out the ten-minute round.
   */
  async makeSessionWaitsDue(senderUserId: string, nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE sender_user_id = ? AND ${NOT_AWAKE} AND ${SESSION_WAKES_SQL}`,
      [nowMs, nowMs, senderUserId, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * Every wait for a session, and for a listed device's credential, is woken once per process: a
   * session that landed (its handshake admitting a credential) in a process that ended before its
   * wake ran is answered at once, not when the sweep reaches the wait.
   * MUTATION: the credential waits left out — they wait out the sweep after every restart.
   */
  async makeAllSessionWaitsDue(nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET}
        WHERE ${NOT_AWAKE} AND (${SESSION_WAIT_SQL} OR ${CREDENTIAL_WAIT_SQL})`,
      [nowMs, nowMs, nowMs],
    );
    return res.rowsAffected;
  }

  /** Every row waiting for a reason is woken or due (a link moved a group's head). */
  async makeDueForReason(reason: WaitingReason, nowMs: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposits_waiting SET ${WAKE_SET} WHERE reason = ? AND ${NOT_AWAKE}`,
      [nowMs, nowMs, reason, nowMs],
    );
    return res.rowsAffected;
  }

  /**
   * Asked and still waiting, the same row (no open ran, or the read failed): counted, put back to
   * the round at `nextTryMs`, and its wake spent; `why` names what it waits for now, when that
   * changed (a sender read as known and then not). Answers the tries now.
   * MUTATION: not counted — a wait asked a hundred times reads as never asked, and the sender
   *   nothing authenticates is never judged.
   */
  async tried(
    waitId: string,
    nextTryMs: number,
    why?: string,
    unknownAsk = false,
  ): Promise<{ tries: number; unknownAsks: number }> {
    await this.db.execute(
      `UPDATE deposits_waiting SET tries = tries + 1, next_try_ms = ?, woken_ms = NULL,
          unknown_asks = unknown_asks + ?,
          payload = CASE WHEN ? IS NULL THEN payload ELSE json_set(payload, '$.why', ?) END
        WHERE wait_id = ?`,
      [nextTryMs, unknownAsk ? 1 : 0, why ?? null, why ?? null, waitId],
    );
    const row = await this.db.getAllFresh<{ tries: number; unknown_asks: number }>(
      `SELECT tries, unknown_asks FROM deposits_waiting WHERE wait_id = ?`,
      [waitId],
    );
    return { tries: row[0]?.tries ?? 0, unknownAsks: row[0]?.unknown_asks ?? 0 };
  }

  /**
   * Whether this device holds ANY record of `userId`: a contact record in any state
   * (a co-member's included), a conversation that names it (left ones too), a private group's
   * peer row or a membership that lists it, a roster or an account identity ever read, a profile
   * row. Only an account with none of these is one nothing here could ever judge: every road that
   * could (a door, a roster, a group reaching the sender) starts from one of them.
   * MUTATION: "no fresh keys and no open door" — a known contact without an open door, or a
   *   co-member whose group has not reached it yet, is given up after a day and its messages
   *   deleted on the server.
   */
  async accountOnRecord(userId: string): Promise<boolean> {
    const row = await this.db.getAllFresh<{ known: number }>(
      `SELECT ${onRecordSql("u.id")} AS known FROM (SELECT ? AS id) u`,
      [userId],
    );
    return (row[0]?.known ?? 0) === 1;
  }

  /** An opened row that failed to apply: asked again at `nextTryMs`. */
  async reschedule(waitId: string, nextTryMs: number): Promise<void> {
    await this.db.execute(`UPDATE deposits_waiting SET next_try_ms = ? WHERE wait_id = ?`, [
      nextTryMs,
      waitId,
    ]);
  }

  /**
   * Gone in `tx` with nothing owed to the server: an opened row settled (its server copy went
   * with its window's ack), or a held row whose deposit the server no longer holds (pruned, or
   * its mailbox replaced).
   */
  async remove(tx: Tx, waitId: string): Promise<void> {
    await tx.execute(`DELETE FROM deposits_waiting WHERE wait_id = ?`, [waitId]);
  }

  /** A held deposit ended (settled, unopenable, …), in `tx`: its release is owed to the server. */
  async release(
    tx: Tx,
    row: DepositWaitingRow,
    reason: ReleaseReason,
    nowMs: number,
  ): Promise<void> {
    if (row.form !== "held") throw new Error("only a held deposit is released");
    await releaseRow(tx, row, reason, nowMs);
  }

  /**
   * The rows past the retention, in `tx`: removed, and a held one released (the server would
   * prune it anyway; the release says it now). Answered so each is said by name.
   */
  async expire(tx: Tx, olderThanMs: number, nowMs: number): Promise<DepositWaitingRow[]> {
    const rows = await tx.getAll<DepositWaitingRow>(
      `SELECT ${ROW_COLUMNS} FROM deposits_waiting WHERE created_ms < ?`,
      [olderThanMs],
    );
    if (rows.length === 0) return rows;
    // Set statements: the held ones released, then every row gone.
    await releaseWhere(tx, `created_ms < ?`, [olderThanMs], "expired", nowMs);
    await tx.execute(`DELETE FROM deposits_waiting WHERE created_ms < ?`, [olderThanMs]);
    return rows;
  }

  // ── The acknowledgement ─────────────────────────────────────────

  /**
   * The held seqs of `mailboxId` in the window (after, through], ascending, at most `limit`: what
   * the ack of that window names `held`. Read fresh: the page's own waits committed just before.
   */
  async heldInWindow(
    mailboxId: string,
    after: number,
    through: number,
    limit: number,
  ): Promise<number[]> {
    const rows = await this.db.getAllFresh<{ mailbox_seq: number }>(
      `SELECT DISTINCT mailbox_seq FROM deposits_waiting
        WHERE form = 'held' AND mailbox_id = ? AND mailbox_seq > ? AND mailbox_seq <= ?
        ORDER BY mailbox_seq LIMIT ?`,
      [mailboxId, after, through, limit],
    );
    return rows.map(r => r.mailbox_seq);
  }

  /**
   * The signed prekeys the held HANDSHAKES name (`SignedPrekeyKeeper`'s purge proof): a held
   * handshake opens later only under the pair it names, and its bytes are on the server, so the
   * name is read at its filing (`payload.spk`, `DepositPipelineDeps.handshakeSignedPrekey`).
   * `unknown` counts the held handshakes that carry no name (filed by a build that did not read
   * one): they may name any pair, and the purge keeps every pair while one stands. A filed
   * `spk: null` is a handshake this device's keys cannot open: it never opens, and names none.
   * MUTATION: not counted — a retired pair a held handshake needs is purged before the handshake
   *   is judged, and the contact's first message never opens.
   */
  async heldSignedPrekeys(handshakeKinds: readonly number[]): Promise<{
    names: ReadonlySet<string>;
    unknown: number;
  }> {
    const rows = await this.db.getAllFresh<{ spk: string | null; named: number }>(
      `SELECT json_extract(payload, '$.spk') AS spk,
              (json_type(payload, '$.spk') IS NOT NULL) AS named
         FROM deposits_waiting
        WHERE form = 'held' AND json_valid(payload)
          AND json_extract(payload, '$.deposit_kind') IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(handshakeKinds)],
    );
    const names = new Set<string>();
    let unknown = 0;
    for (const r of rows) {
      if (!r.named) unknown++;
      else if (typeof r.spk === "string") names.add(r.spk);
    }
    return { names, unknown };
  }

  /**
   * The signed prekey a held handshake names (`DepositPipeline.nameHeldHandshake`), written after
   * the filing's commit, and only onto a wait that names none yet: until then it counts as naming
   * any pair (`heldSignedPrekeys`'s `unknown`).
   */
  async nameSignedPrekey(mailboxId: string, seq: number, spk: string | null): Promise<void> {
    await this.db.execute(
      `UPDATE deposits_waiting SET payload = json_set(payload, '$.spk', ?)
        WHERE form = 'held' AND mailbox_id = ? AND mailbox_seq = ? AND json_valid(payload)
          AND json_type(payload, '$.spk') IS NULL`,
      [spk, mailboxId, seq],
    );
  }

  /** The releases owed to `mailboxId` at or below `through`, ascending, at most `limit`. */
  async releasesOwed(mailboxId: string, through: number, limit: number): Promise<number[]> {
    const rows = await this.db.getAllFresh<{ seq: number }>(
      `SELECT seq FROM mailbox_releases WHERE mailbox_id = ? AND seq <= ? ORDER BY seq LIMIT ?`,
      [mailboxId, through, limit],
    );
    return rows.map(r => r.seq);
  }

  /**
   * How many releases are owed to `mailboxId` at or below `through`, and since when (the oldest's
   * `created_ms`, null when none): what decides a releases-only ack (`MailboxPuller`).
   */
  async releasesDue(
    mailboxId: string,
    through: number,
  ): Promise<{ count: number; oldestMs: number | null }> {
    const rows = await this.db.getAllFresh<{ n: number; oldest: number | null }>(
      `SELECT COUNT(*) AS n, MIN(created_ms) AS oldest FROM mailbox_releases
        WHERE mailbox_id = ? AND seq <= ?`,
      [mailboxId, through],
    );
    return { count: rows[0]?.n ?? 0, oldestMs: rows[0]?.oldest ?? null };
  }

  /** The server answered an ack that carried these releases: they are no longer owed. */
  async releasesSent(tx: Tx, mailboxId: string, seqs: readonly number[]): Promise<void> {
    if (seqs.length === 0) return;
    await tx.execute(
      `DELETE FROM mailbox_releases
        WHERE mailbox_id = ? AND seq IN (SELECT value FROM json_each(?))`,
      [mailboxId, JSON.stringify(seqs)],
    );
  }
}
