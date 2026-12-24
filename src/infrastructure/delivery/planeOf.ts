/**
 * What this device holds with another account, and so where — if anywhere —
 * that account may be asked or sent to.
 *
 * THREE ANSWERS, and every caller handles all three:
 *
 * - `delivery`: this account (an own copy, through an own door), a contact — a
 *   `contact` record in `active`, `requested_in` or `requested_out` — or a
 *   private group's CO-MEMBER (`co_member`: pair doors introduced
 *   by the admitting admin). Reached through a door and nowhere else. A contact
 *   who is also a co-member is `delivery` (the contact record wins).
 * - `account`: the device holds a participant row of that account in a
 *   conversation the SERVER hosts: a PUBLIC group (`crypto_model = 'archive'`)
 *   or one of its rooms; a member, an invitee, a requester, one who left —
 *   whatever row the server's sync gave this device. The server knows that pair
 *   already; naming it on the account plane tells it nothing. A PRIVATE group's
 *   participant rows are this device's own projection of a chain the server
 *   never saw: they relate nothing here, a co-member is `co_member`.
 *   Also `account`: the owner and admins of a public group this account has ASKED to join,
 *   while the request is unanswered (`ASKED_ADMIN_SQL`). The requester holds no participant
 *   row of theirs (it sees nothing of the group), but the server named them in its answer to
 *   the request and serves the pair each other's keys while it is pending.
 *   For a READ only, also `account`: the author of a message this device holds in a public
 *   group (`AUTHOR_SQL`), with no participant row of theirs held — one who left or was banned
 *   before this device was set up from the server's snapshot. Their roster, keys, profile and
 *   tier are read; no mail, grant, notice or `profile.want` goes to them on this ground.
 * - `none`: neither. Asked nothing and sent nothing, anywhere, until a relation
 *   appears. It is a third fact with its own name, never folded into `account`.
 *
 * WHY THREE. "Not a contact" was read as "the account
 * plane", so an account this device holds NO relation with — a stranger a
 * private lookup just found, a closed contact with no shared group — was named
 * to the server in `profile.fetch`, `users.reconcile`, `user.tiers`, key reads
 * and device mail: the server learned whom this account looks up, which is what
 * the sealed delivery design exists to hide. There is no two-valued `planeOf` any more: a caller that
 * could not say what it does for `none` was a caller that leaked.
 *
 * ONE DECIDER. Profile mail, session confirmations, retries, tiers, key reads
 * and the reconciles each ask this, once per account; none decides by itself.
 * Its reads (keys, roster, profile, tier) ask `readRelationOf`, the same
 * decider with one state read differently (`requested_out`, below), and the message-author
 * term added. A `profile.want` asks `wantRelationOf`: the read's answer without that term. A
 * second rule elsewhere would be a second answer to the same question.
 * `tests/specs/plane-of.test.ts` scans the pairwise senders for it, and
 * `tests/specs/account-plane-ops-guard.test.ts` holds every account-plane op
 * that can name another account to it.
 *
 * It reads the `contacts` projection (local migration 0207), which the record
 * projections keep in the transaction that writes the record.
 */

import type { Tx } from "@/infrastructure/db";
import { StackClosedError } from "@/infrastructure/infraLifetime";
import { NotWiredError } from "./interfaces";

export type Plane = "delivery" | "account";

/** What this device holds with another account: a plane to reach it on, or none. */
export type Relation = Plane | "none";

/** The contact states in which a DM relation exists. `closed` is none. */
const RELATED_STATES = ["active", "requested_in", "requested_out", "co_member"] as const;

/**
 * THE ACCOUNTS A PENDING JOIN REQUEST ASKED. A requester must show its card to the people who
 * decide on it, and to do that its device reads their rosters and device keys, seals a grant
 * to their devices, and verifies the device of theirs that asks for the card. None of that
 * can go through a participant row: a requester is given no row of the group it asks.
 *
 * What relates the two is the request itself: this account's own participant row, PENDING,
 * asked by itself and not left, in a conversation still held, together with the admin list
 * the server answered that request with (`profile_join_admins`, written by
 * `settleJoinRequestAdmins` and replaced by every later read of the list). The server proves
 * the same relation from its own rows before it serves a key or carries a mail, so naming
 * the pair on the account plane tells it nothing it did not say first.
 *
 * It ends with the request, with no step of its own: approved, the row is ACCEPTED and the
 * ordinary member relation applies; rejected, withdrawn, banned or the group gone, the row is
 * no longer a pending request and an admin list left behind relates nobody. An admin demoted
 * while the request waits leaves the list at its next read, and the server refuses it before
 * that. Nobody else in the group is related by any of this.
 *
 * Arguments: this account, then the other account.
 */
const ASKED_ADMIN_SQL = `SELECT 1 AS c
   FROM profile_join_admins j
   JOIN conversation_participants me
     ON me.conversation_id = j.conversation_id AND me.user_id = ?
   JOIN conversations c ON c.conversation_id = j.conversation_id
  WHERE j.admin_user_id = ?
    AND me.acceptance_status = 'PENDING' AND me.requested_by = me.user_id
    AND me.left_at IS NULL
    AND c.conversation_type != 'DIRECT' AND c.deleted_at IS NULL
  LIMIT 1`;

/**
 * THE AUTHOR OF A PUBLIC GROUP'S MESSAGE THIS DEVICE HOLDS. Opening such a message needs its
 * author's account key, read with their roster on the account plane. For a member who left, or
 * was banned, that read had nothing to go by on a device set up from the server's snapshot (a
 * device linked later, a reinstall, a restore, a newcomer): the snapshot serves only the rows of
 * members who are still in, and the events that once added the departed member are pruned from
 * the log after a week. The relation was `none`, nothing was asked, and every message they wrote
 * stayed a loading skeleton for good. A device that replayed those events keeps the departed
 * member's row, so only the devices set up later were stuck.
 *
 * A message filed under that author in a public group is the local evidence of exactly what the
 * server proves before it serves the key: the author is or was a member of a group this account
 * shares (`ever_member`, departed included), so that a group's later members open the history
 * its former members wrote. Naming the pair on the account plane tells the server nothing.
 *
 * READS ONLY: the roster and keys, the profile and the tier. No mail, grant, notice or
 * `profile.want` goes to a former member on this ground (`relationOf` and `wantRelationOf` leave
 * the term out): traffic to an account that left goes nowhere new. A want would be refused
 * anyway (the owner finds the asker outside its audience), and would only tell the former member
 * that this account asked. A server-written notice (`SYSTEM`, no ciphertext) is authored by
 * nobody and needs no key to show, so it relates no one. A private group's or a DM's messages
 * are this device's own, the server never saw them: they relate nothing here either.
 *
 * Argument: the other account. `idx_messages_sender` finds its messages.
 */
const AUTHOR_SQL = `SELECT 1 AS c
   FROM messages m
   JOIN conversations c ON c.conversation_id = m.conversation_id
  WHERE m.sender_id = ?
    AND NOT (m.content_type = 'SYSTEM' AND m.encryption_version = 0)
    AND c.crypto_model = 'archive'
    AND c.conversation_type != 'DIRECT' AND c.deleted_at IS NULL
  LIMIT 1`;

interface PlaneSource {
  selfUserId: string;
  /**
   * The database, for a caller outside any transaction: `get` reads on the read connection,
   * `getFresh` on the write connection, which shows everything committed
   * (`committedReadRelationOf`).
   */
  db: Pick<Tx, "get"> & { getFresh: Tx["get"]; getAllFresh: Tx["getAll"] };
  /**
   * The stack that bound the decider has begun closing (`InfraLifetime.closing`). From then on it
   * answers nobody: the stack's teardown closes its lifetime first and unbinds the decider only
   * later (with the delivery plane), and a job of the closing stack must end at its next question
   * instead of queuing work into the stack being torn down.
   */
  closing: () => boolean;
}

let source: PlaneSource | null = null;
/**
 * A stack bound the decider and has ended, and none has bound it since. Asked now, the asker is
 * work of the ended stack still running (its quiesce waits for its jobs beside the delivery
 * plane's stop, which unbinds this): `StackClosedError`, a stop. Never bound at all is
 * `NotWiredError`, a seam that was never built. Two facts, two names.
 */
let boundStackEnded = false;

/**
 * Bind `planeOf` to the stack that runs now; the returned function unbinds it
 * (the composition root calls it at teardown, so a closed stack is never read).
 */
export function bindPlaneOf(bound: PlaneSource): () => void {
  source = bound;
  boundStackEnded = false;
  return () => {
    if (source !== bound) return;
    source = null;
    boundStackEnded = true;
  };
}

/**
 * What this device holds with `userId`, from its own rows alone. Inside a
 * transaction, pass its `tx`: the decision is then read through it, as every
 * read inside one must be.
 *
 * This is where traffic to the account GOES: a request, a grant nobody asked
 * for, a change notice, a session confirm, a retry. For where the account's
 * keys and profile are READ, ask `readRelationOf`.
 */
export async function relationOf(userId: string, tx?: Tx): Promise<Relation> {
  return decide(userId, tx, "send");
}

/**
 * Where `userId`'s keys, roster, profile and tier are READ: `relationOf`'s answer, except for a
 * contact this account asked and that has not answered (`requested_out`), and for the author of
 * a public group's message held here with no other relation (`AUTHOR_SQL`), read as `account`.
 * Where a `profile.want` goes is `wantRelationOf`.
 *
 * WHY A SECOND ANSWER. A `requested_out` contact holds only the door the
 * request went through (an intro or QR door, minted for handshakes alone): no door a read may
 * go through (`readableDoorFor`). Read as `delivery`, a public-group co-member we asked to be
 * friends with had every read fail on "no open door" until they answered: their name stayed
 * "Group member" for good, no `profile.want` reached them, and their roster was never read.
 * The server already holds a public group's pair, so for the reads such a contact answers as
 * the group would (`account`); with no shared public group it stays `delivery`, read through
 * a door once one is handed. Decided by the contact STATE, never by whether a door is held: a
 * read that finds no door must not fall to the account plane (`keysByRelation.ts`).
 *
 * What still goes by `relationOf` for such a contact: the request itself, its grant, every
 * grant nobody asked for and every notice. An unasked grant on the account plane would tell
 * the server that this account asked that one to be friends.
 */
export async function readRelationOf(userId: string, tx?: Tx): Promise<Relation> {
  return decide(userId, tx, "read");
}

/**
 * Where a `profile.want` to `userId` goes: `readRelationOf`'s answer without the message-author
 * term. A want asks for a key to READ a profile with, so it goes where that profile is read: a
 * requested co-member is asked on the account plane, as the group would. But it is SENT, so the
 * author term, which relates a former member for reads alone, does not count: an account this
 * device knows only from the messages it wrote is asked nothing (`none`). Its owner would refuse
 * the want (the asker is not in its audience); sent, it would only tell them who asked.
 */
export async function wantRelationOf(userId: string, tx?: Tx): Promise<Relation> {
  return decide(userId, tx, "want");
}

/**
 * `readRelationOf`, answered from everything this device has COMMITTED: read on the write
 * connection, in its turn, never on the read connection.
 *
 * WHY A THIRD WAY IN. The read connection lags the write connection: a commit is not always
 * visible to the read issued right after it, and while reads overlap on that connection it can
 * stay invisible for longer. Many askers are woken by the very commit that made the relation (a
 * join request's answer naming the admins, a contact stored, a membership applied), so a
 * lagging read answers `none` for an account that is related. For a sweep that is a missed
 * turn. For the reader of another account's KEYS it is a verdict: `none` is told to its callers
 * as "no relation, nothing asked" (`keysByRelation.ts`), which they settle and do not ask again
 * until something else moves. A requester's card then never left for the admins it had asked,
 * and the admin device that asked for it could not be verified, with the rows that relate the
 * two already on disk.
 *
 * So the reader whose `none` is final asks here. Never from inside a transaction (there, pass
 * the `tx` to `readRelationOf`): this takes a turn on the write connection and would wait for
 * the transaction that is waiting for it.
 */
export async function committedReadRelationOf(userId: string): Promise<Relation> {
  return decide(userId, undefined, "read", "committed");
}

async function decide(
  userId: string,
  tx: Tx | undefined,
  /**
   * `send`: where traffic goes. `read`: where keys, roster, profile and tier are read. `want`:
   * where a `profile.want` goes — read's answer, the message-author term left out.
   */
  use: "send" | "read" | "want",
  outsideTx: "read-connection" | "committed" = "read-connection",
): Promise<Relation> {
  // MUTATION: `NotWiredError` once unbound — the job of a torn-down stack that asks after the
  //   delivery plane stopped is an ERROR (`profile.distribution_failed`).
  if (!source)
    throw boundStackEnded ? new StackClosedError("planeOf") : new NotWiredError("planeOf");
  // MUTATION: not asked — a job of a closing stack queues its mail into the stack being torn down.
  if (source.closing()) throw new StackClosedError("planeOf");
  if (userId === source.selfUserId) return "delivery";
  // MUTATION: `committed` read on the read connection — a relation committed a moment ago is
  //   answered `none` to the reader of keys, which settles it as "nothing to ask".
  const db = source.db;
  const via: Pick<Tx, "get"> =
    tx ?? (outsideTx === "committed" ? { get: (sql, args) => db.getFresh(sql, args) } : db);
  const contact = await via.get<{ state: string }>(
    `SELECT state FROM contacts WHERE peer_user_id = ? AND state IN (?, ?, ?, ?)`,
    [userId, ...RELATED_STATES],
  );
  // A want asks for a key to read with: it goes where the read goes.
  // MUTATION: `use !== "send"` dropped — a requested co-member's profile and roster are read
  //   through a door it never handed us, and it shows "Group member" for good.
  // MUTATION: `use === "read"` in its place — a want to a requested co-member waits for a door
  //   the request never handed, and its profile stays unread.
  const asked = contact?.state === "requested_out" && use !== "send";
  if (contact && !asked) return "delivery";
  // A DIRECT conversation's rows are this device's own projection of a DM, and a
  // private group's are the projection of its chain: the server holds neither,
  // so neither is an account-plane relation. Only an archive conversation is.
  // MUTATION: `crypto_model = 'archive'` dropped — a co-member of a private group
  // is named to the server on the account plane, the pair the delivery plane hides.
  const hosted = await via.get<{ c: number }>(
    `SELECT 1 AS c
       FROM conversation_participants p
       JOIN conversations c ON c.conversation_id = p.conversation_id
      WHERE p.user_id = ? AND c.conversation_type != 'DIRECT'
        AND c.crypto_model = 'archive'
      LIMIT 1`,
    [userId],
  );
  if (hosted) return "account";
  // An owner or admin of a group this account asked to join, while the request is pending.
  // MUTATION: left out — the requester reads no roster of the people it asked, seals them no
  //   card and cannot verify the device of theirs that asks for it: they see no name and no
  //   picture on the request until they approve it.
  // MUTATION: the pending-request terms dropped — the admins of a request that was rejected,
  //   withdrawn or answered stay related through a list nobody pruned yet.
  const askedAdmin = await via.get<{ c: number }>(ASKED_ADMIN_SQL, [source.selfUserId, userId]);
  if (askedAdmin) return "account";
  // The author of a public group's message held here, for a read: its key opens what they wrote.
  // Last, so every path above answers as it did, and only an account with no other relation
  // reads the messages table. Never for `send` or `want`: nothing goes to a former member.
  // MUTATION: left out — a device set up from the snapshot never opens a message from a member
  //   who left or was banned before it: their roster is never asked for.
  // MUTATION: `use === "read"` dropped — mail, grants and notices go to a former member on the
  //   account plane.
  // MUTATION: `use !== "send"` in place of `use === "read"` — a `profile.want` goes to a former
  //   member as device mail; their device refuses it and learns that this account asked.
  // MUTATION: `crypto_model = 'archive'` dropped — a private group's author is named to the
  //   server, the pair a private group hides.
  if (use === "read" && (await via.get<{ c: number }>(AUTHOR_SQL, [userId]))) return "account";
  // A request with no shared public group: still a contact's, read through a door once one is
  // handed (none is held now, which the reader says as "no open door").
  return contact ? "delivery" : "none";
}

/** The decider's shape, for the callers that are handed it. */
export type RelationOf = typeof relationOf;

/**
 * `committedReadRelationOf` for many accounts in ONE statement on the write connection: what a
 * reader of a batch of profiles asks instead of up to four statements an id. The same terms in
 * the same order as `decide` with `use: "read"` (a related contact not asked by us is
 * `delivery`; a member of a group the server hosts, or an admin a pending join request of ours
 * asked, is `account`; the author of a public group's message held here is `account`; a contact
 * left is `delivery`; else `none`), each one the correlated form of its statement above, so the
 * two are judged by the same rows. This account is `delivery`, as `decide` answers.
 */
export async function committedReadRelationsOf(
  userIds: readonly string[],
): Promise<Map<string, Relation>> {
  if (!source)
    throw boundStackEnded ? new StackClosedError("planeOf") : new NotWiredError("planeOf");
  if (source.closing()) throw new StackClosedError("planeOf");
  const out = new Map<string, Relation>();
  const others = [...new Set(userIds)].filter(id => id !== source?.selfUserId);
  for (const id of userIds) if (id === source.selfUserId) out.set(id, "delivery");
  if (others.length === 0) return out;
  const held = RELATED_STATES.filter(st => st !== "requested_out");
  const rows = await source.db.getAllFresh<{ user_id: string; relation: Relation }>(
    readRelationsSql(others.length, held.length),
    [...others, ...held, source.selfUserId],
  );
  for (const r of rows) out.set(r.user_id, r.relation);
  return out;
}

/**
 * `decide`'s read terms, correlated over a list of `n` ids (`committedReadRelationsOf`), in a
 * CASE that stops at the first term that holds, as `decide` returns at it: a contact is never
 * looked up in the groups, the join admins or the messages it wrote (the last can be a long walk
 * on the write connection). `held`: how many contact states answer `delivery` at once (every
 * related state but `requested_out`, which is judged after the plane terms).
 */
function readRelationsSql(n: number, held: number): string {
  const ids = Array.from({ length: n }, () => "(?)").join(", ");
  const states = Array.from({ length: held }, () => "?").join(", ");
  return `WITH ids(id) AS (VALUES ${ids})
    SELECT ids.id AS user_id,
      CASE
        WHEN EXISTS (SELECT 1 FROM contacts k
                      WHERE k.peer_user_id = ids.id AND k.state IN (${states})) THEN 'delivery'
        WHEN EXISTS (SELECT 1
                       FROM conversation_participants p
                       JOIN conversations c ON c.conversation_id = p.conversation_id
                      WHERE p.user_id = ids.id AND c.conversation_type != 'DIRECT'
                        AND c.crypto_model = 'archive') THEN 'account'
        WHEN EXISTS (SELECT 1
                       FROM profile_join_admins j
                       JOIN conversation_participants me
                         ON me.conversation_id = j.conversation_id AND me.user_id = ?
                       JOIN conversations c ON c.conversation_id = j.conversation_id
                      WHERE j.admin_user_id = ids.id
                        AND me.acceptance_status = 'PENDING' AND me.requested_by = me.user_id
                        AND me.left_at IS NULL
                        AND c.conversation_type != 'DIRECT' AND c.deleted_at IS NULL) THEN 'account'
        WHEN EXISTS (SELECT 1
                       FROM messages m
                       JOIN conversations c ON c.conversation_id = m.conversation_id
                      WHERE m.sender_id = ids.id
                        AND NOT (m.content_type = 'SYSTEM' AND m.encryption_version = 0)
                        AND c.crypto_model = 'archive'
                        AND c.conversation_type != 'DIRECT' AND c.deleted_at IS NULL) THEN 'account'
        WHEN EXISTS (SELECT 1 FROM contacts k
                      WHERE k.peer_user_id = ids.id AND k.state = 'requested_out') THEN 'delivery'
        ELSE 'none'
      END AS relation
    FROM ids`;
}

/**
 * PROFILE MAIL ON THE ACCOUNT PLANE: in a conversation the server hosts (a public group or one
 * of its rooms, not deleted here), my row is current and accepted and theirs is current and
 * accepted; or I am a current owner or admin and theirs is an open join request. Arguments:
 * this account, then the other account.
 *
 * Profile keys are given to current accepted co-members alone (`profileAudience`), and between
 * a requester and the admins that decide on its request. Every other pair the server would
 * carry mail for is owed none: a member who left (its phone refuses a want; a holder that left
 * is rotated out, never granted again), an invitee (in nobody's audience until it accepts), a
 * request someone else sees (a plain member decides nothing).
 */
const PROFILE_MAIL_CARRIED_SQL = `SELECT 1 AS c
   FROM conversation_participants me
   JOIN conversation_participants them ON them.conversation_id = me.conversation_id
   JOIN conversations c ON c.conversation_id = me.conversation_id
  WHERE me.user_id = ? AND them.user_id = ?
    AND c.conversation_type != 'DIRECT' AND c.crypto_model = 'archive' AND c.deleted_at IS NULL
    AND me.left_at IS NULL AND them.left_at IS NULL
    AND (me.acceptance_status IS NULL OR me.acceptance_status = 'ACCEPTED')
    AND ((them.acceptance_status IS NULL OR them.acceptance_status = 'ACCEPTED')
         OR (me.role IN ('OWNER', 'ADMIN')
             AND them.acceptance_status = 'PENDING' AND them.requested_by = them.user_id))
  LIMIT 1`;

/**
 * Whether profile mail to `userId` on the ACCOUNT plane is still owed: the rule above, or a
 * pending join request of this account that asked them (`ASKED_ADMIN_SQL`). Asked by profile
 * mail alone, once `relationOf` / `wantRelationOf` has said `account`: at its enqueue, before a
 * want reads the owner's devices, and again when its row is taken to be sent.
 *
 * NEVER inside `decide`. `relationOf` is also asked by the public-group key hand-over, where a
 * wrong `none` leaves a member unable to read the group, by retry requests and by session
 * confirms: none of them is profile mail, and none of them may change with this. The server's
 * refusal stays the backstop for the moment the phone is ahead of the server or behind it.
 *
 * Read through `tx` when given; otherwise on the write connection, from everything committed: the
 * row taken to be sent is judged on the commit that ended the relation, never on a lagging read.
 */
export async function profileMailCarried(userId: string, tx?: Tx): Promise<boolean> {
  if (!source)
    throw boundStackEnded ? new StackClosedError("planeOf") : new NotWiredError("planeOf");
  if (source.closing()) throw new StackClosedError("planeOf");
  if (userId === source.selfUserId) return true;
  const db = source.db;
  const via: Pick<Tx, "get"> = tx ?? { get: (sql, args) => db.getFresh(sql, args) };
  // MUTATION: my-row term dropped — mail goes to the members of a group this account left.
  // MUTATION: the admin term dropped — an admin's want to a requester is never queued.
  if (await via.get<{ c: number }>(PROFILE_MAIL_CARRIED_SQL, [source.selfUserId, userId])) {
    return true;
  }
  return (await via.get<{ c: number }>(ASKED_ADMIN_SQL, [source.selfUserId, userId])) !== null;
}

/** The asker's shape, for the callers that are handed it. */
export type ProfileMailCarried = (userId: string, tx?: Tx) => Promise<boolean>;

/**
 * `decide`'s rule as one SQL predicate over a column holding a user id: true when `readRelationOf`
 * answers anything but "none" for that id (a related contact, or a member of an archive
 * conversation). For a reader that picks related ids out of many rows in one query instead of
 * asking the decider id by id. Kept beside `decide` so the two cannot drift.
 *
 * Two relations of `decide` are left out on purpose. The admins a pending join request asked
 * (`ASKED_ADMIN_SQL`): that relation exists so the requester can SHOW itself; it is given
 * nothing of an admin's profile until it is let in, so a sweep that picks profiles to ask for
 * has nothing to ask about them. And the author of a message held in a public group with no
 * participant row of theirs held (`AUTHOR_SQL`): that relation exists so what they wrote can be
 * OPENED; a former member is not asked for a profile by the sweep (nor sent a want), and shows
 * as a group member.
 */
export function relatedUserSql(userIdColumn: string): string {
  const states = RELATED_STATES.map(s => `'${s}'`).join(", ");
  return `(EXISTS (SELECT 1 FROM contacts k
                    WHERE k.peer_user_id = ${userIdColumn} AND k.state IN (${states}))
           OR EXISTS (SELECT 1 FROM conversation_participants p
                        JOIN conversations c ON c.conversation_id = p.conversation_id
                       WHERE p.user_id = ${userIdColumn} AND c.conversation_type != 'DIRECT'
                         AND c.crypto_model = 'archive'))`;
}
