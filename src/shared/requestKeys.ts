/**
 * The identity of a RECEIVED request.
 *
 * "Seen" is recorded by what a request is, not by when it arrived (migration
 * 0167, `requests_seen`): a clock can lie, and a count cannot tell a new request
 * from an old one answered meanwhile. One builder per kind, here, so the hook
 * that lists the requests and the table that remembers them cannot name the same
 * request two ways.
 *
 *   direct:<conversation_id>              a direct request (the conversation is
 *                                         the request: one per sender)
 *   invite:<conversation_id>:<mark>       a group invitation to me: the group AND
 *                                         which invitation (`InvitationMark`), so a
 *                                         second invitation to the same group is a
 *                                         new request
 *   join:<conversation_id>:<user_id>      a join request for a group I own, by
 *                                         the user who asked
 *
 * Sent requests have no key: they are not waiting for the user, so there is
 * nothing for them to have seen.
 */

export function directRequestKey(conversationId: string): string {
  return `direct:${conversationId}`;
}

/**
 * Which invitation to a group. The group alone named every invitation to it the same,
 * so a second one after an accept, a decline or a removal found its key already seen and
 * dismissed: no Chats row, no unread mark.
 *
 *  - `log` (a PRIVATE group): the rev of the log entry that invited this account. The follow of
 *    the invitation writes it in its own transaction (`GroupLogApplier.beginAsInvitee`, this
 *    account's `group_log_peers.invite_rev`), and a new invitation is a new entry, followed
 *    afresh (the old reading forgotten), so a new rev.
 *  - `row` (a PUBLIC group, `crypto_model = 'archive'`): the `server_seq` of this account's
 *    participant row. A public invitation is that row, written by the server's
 *    `participant-add`, which stamps it with the commit's seq on every invitation and every
 *    re-invitation (the row is upserted on (conversation, user); its `joined_at` is NOT moved on
 *    a re-invite, so it cannot tell two invitations apart). Nothing else moves the row's seq
 *    while it is a pending invitation (a role change and a read cursor are a member's); were
 *    one to, the cost is the same invitation drawn unseen once more, never one hidden.
 *  - `unknown`: the mark the invitation should carry is not on this device. Said apart (by name,
 *    and logged by the reader), never as some number.
 *
 * MUTATION: the mark left out of the key — a second invitation to a group is drawn as seen.
 */
export type InvitationMark =
  { kind: "log"; rev: number } | { kind: "row"; seq: number } | { kind: "unknown" };

/** The mark of an invitation row as `GROUP_INVITATIONS_SQL` reads it. */
export function invitationMarkOf(row: {
  crypto_model: string | null;
  invite_rev: number | null;
  row_seq: number | null;
}): InvitationMark {
  if (row.crypto_model === "archive") {
    return row.row_seq === null ? { kind: "unknown" } : { kind: "row", seq: row.row_seq };
  }
  return row.invite_rev === null ? { kind: "unknown" } : { kind: "log", rev: row.invite_rev };
}

export function inviteRequestKey(conversationId: string, mark: InvitationMark): string {
  const tail =
    mark.kind === "log" ? `r${mark.rev}` : mark.kind === "row" ? `s${mark.seq}` : "unknown";
  return `${inviteRequestKeyPrefix(conversationId)}${tail}`;
}

/**
 * What every key of an invitation to this group starts with: an invitation that is answered or
 * ends takes every key under it out of the seen and dismissed sets (`forgetEndedInvitationKeys`).
 * A key of the old shape (`invite:<conversation_id>`, from an earlier build) is not under it, and no
 * reader builds one any more: it matches nothing and falls out at the next replace.
 */
export function inviteRequestKeyPrefix(conversationId: string): string {
  return `invite:${conversationId}:`;
}

/**
 * Which join request. The group and the person alone named every
 * request by the same person to the same group the same: a row closed over one request hid the
 * next one after a reject or a withdrawal (`requests_dismissed` still held the key), and the Chats
 * row never came back. The request is its PENDING row, which the server writes afresh on every
 * ask, stamped with the commit's seq (`oh.OweJoinRequestEvent`; the admins' topic handler lays it
 * by that seq), and nothing moves while it is pending, so `server_seq` names the ask. Two asks in
 * one group are two commits, so the seq alone is unique within the group.
 *
 *  - `row`: the row's `server_seq` → `join:<conversation_id>:s<seq>`.
 *  - `unknown`: the row carries no seq on this device: named by the person as before
 *    (`join:<conversation_id>:<user_id>`), said apart, never as some number.
 *
 * MUTATION: the seq left out of the key — a second request by the same person stays hidden.
 */
export type JoinRequestMark = { kind: "row"; seq: number } | { kind: "unknown" };

export function joinRequestMarkOf(row: { row_seq?: number | null }): JoinRequestMark {
  return typeof row.row_seq === "number" ? { kind: "row", seq: row.row_seq } : { kind: "unknown" };
}

export function joinRequestKey(
  conversationId: string,
  requesterUserId: string,
  mark: JoinRequestMark,
): string {
  return mark.kind === "row"
    ? `join:${conversationId}:s${mark.seq}`
    : `join:${conversationId}:${requesterUserId}`;
}

/** The seq a join key names (`s<seq>`), or null for a key of the person (`unknown`, or older). */
export function joinKeySeq(tail: string): number | null {
  const m = /^s(\d+)$/.exec(tail);
  return m ? Number(m[1]) : null;
}
