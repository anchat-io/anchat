-- @target: server
--
-- THE PUBLISHED CURSOR STARTS WHERE PEERS COULD ALREADY READ IT.
--
-- A member's cursor is copied into the published columns (0346) only where both the
-- rule that served it until now and the one that serves it from here show it to a
-- peer. The old rule hid the cursor of an account with `read_receipts_enabled = 0`; the
-- new one hides it while `ghost_trail_enabled = 1`. Either is lifted by the participant
-- row of the conversation's group (a room asks for its group) carrying
-- `ghost_trail_exempt`. An account hidden by EITHER flag publishes nothing here: one
-- whose two flags disagree is published only by its next read, made under the one
-- flag that is left. Nothing is published that peers were not already shown: a room
-- under its group's exception was told live by every advance there (the live path
-- asked for the group), and only the cold read missed it.
--
-- Before applying it to a namespace with accounts, count the accounts whose two flags
-- disagree (they change behaviour: an account with Ghost Trail off and receipts off
-- starts publishing on its next read, one with Ghost Trail on and receipts on stops):
--
--   SELECT ghost_trail_enabled, read_receipts_enabled, COUNT(*) FROM user_settings
--    GROUP BY 1, 2;
--
-- The rows (0, 0) and (1, 1) are those accounts.
UPDATE conversation_participants
   SET published_read_message_id = last_read_message_id,
       published_read_seq = last_read_seq
 WHERE last_read_message_id IS NOT NULL
   AND NOT (
     (COALESCE((SELECT s.read_receipts_enabled FROM user_settings s
                 WHERE s.user_id = conversation_participants.user_id), 1) = 0
      OR COALESCE((SELECT s.ghost_trail_enabled FROM user_settings s
                    WHERE s.user_id = conversation_participants.user_id), 0) = 1)
     AND NOT EXISTS (SELECT 1 FROM conversation_participants gx
                      WHERE gx.user_id = conversation_participants.user_id
                        AND gx.ghost_trail_exempt = 1
                        AND gx.left_at IS NULL
                        AND gx.conversation_id = COALESCE(
                          (SELECT gr.parent_group_id FROM group_rooms gr
                            WHERE gr.conversation_id = conversation_participants.conversation_id),
                          conversation_participants.conversation_id)));
