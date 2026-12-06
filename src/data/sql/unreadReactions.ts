/**
 * How many reactions on MY messages I have not seen yet, for one conversation.
 *
 * One definition, used by every surface that shows the badge: the chat list, and
 * the room strip inside a group. It was written twice before this existed, and
 * the second copy was missing two of the corrections below — which is the
 * whole argument for it being here.
 *
 * ── THE THINGS THAT ARE EASY TO LEAVE OUT ───────────────────────────────────
 *
 * `m_r.deleted_at IS NULL`. A deleted message never renders — every read path
 * filters it — so a reaction on one is a badge that CANNOT BE CLEARED: you open
 * the conversation, there is nothing to see, and the in-chat indicator does not
 * appear to be tapped.
 *
 * `REPLACE(r_u.created_at, ' ', 'T')`. The column is stored space-separated by
 * some writers and T-separated by others, while the seen cursor always uses T.
 * A space sorts BELOW T at that position, so an unnormalised compare puts such a
 * row on the wrong side of the cursor for the rest of the day and the badge
 * never appears at all.
 *
 * `r_u.removed = 0`. A removed reaction keeps its row, as a tombstone at the
 * removal's seq; counted, it is a badge for a reaction nobody has.
 *
 * ── BINDING ─────────────────────────────────────────────────────────────────
 *
 * Three placeholders, in this order, all the current user's id:
 *   1. `cp_r.user_id`   — whose seen-cursor to read
 *   2. `m_r.sender_id`  — reactions on MY messages
 *   3. `r_u.user_id`    — left by somebody else
 *
 * @param conversationColumn the SQL expression naming the conversation to count
 *   for, as it is spelled in the OUTER query — `c.conversation_id` in the chat
 *   list, `gr.conversation_id` in the room strip.
 */
export function unreadReactionCountSql(conversationColumn: string): string {
  return `COALESCE((
              SELECT COUNT(*)
              FROM message_reactions r_u
              INNER JOIN messages m_r ON m_r.message_id = r_u.message_id
              LEFT JOIN conversation_participants cp_r
                ON cp_r.conversation_id = m_r.conversation_id AND cp_r.user_id = ?
              WHERE m_r.conversation_id = ${conversationColumn}
                AND m_r.sender_id = ?
                AND r_u.user_id != ?
                AND r_u.removed = 0
                AND m_r.deleted_at IS NULL
                AND (cp_r.last_seen_reaction_at IS NULL
                     OR REPLACE(r_u.created_at, ' ', 'T') > cp_r.last_seen_reaction_at)
            ), 0)`;
}
