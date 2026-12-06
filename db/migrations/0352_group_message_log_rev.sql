-- @target: local
--
-- THE LOG POSITION A PRIVATE GROUP'S MESSAGE WAS FIRST SEALED AT
-- (`followUpReach`, src/infrastructure/grouplog/glogBindings.ts; the edit planner,
-- src/core/use-cases/groups/grpPlanners.ts).
--
-- An edit carries the whole new text. It used to go to every member ACCEPTED at
-- the head when the edit was sealed, so a member invited after the original read
-- an edit of a message it was never sent. An edit now goes only to the members
-- who could have been sent the original, and that is judged on the log rev the
-- original was sealed at. Until now that rev lived only beside the sender's own
-- chain key (`group_message_keys`, pruned after 30 days); the row itself did not
-- know it, and a copy that arrived from another device of the account kept nothing.
--
-- `log_rev` is written once, with the row: by the send's plan, and by the arrival
-- of the message (`group.message.new`, a co-member's or this account's copy from
-- another device). An edit never moves it. NULL: this device cannot prove where
-- the message was sealed, and the message is not editable here.
--
-- The backfill takes this device's first seal of each message it sent itself. It
-- is taken only from a message never edited, and only from a key of the version
-- the row holds: an edit's key carries the head at the edit, later than the
-- original's, and a message sent from another device and edited here holds only
-- edit keys. Taking one of those would reach members invited after the original.
-- Such a message stays NULL (not editable here), which ends with its 24-hour
-- edit window. Only rows this device sealed a group key for are touched: every
-- other row (a DM, a public group's, a message received) is left as it is.

ALTER TABLE messages ADD COLUMN log_rev INTEGER;

UPDATE messages
   SET log_rev = (
     SELECT k.log_rev FROM group_message_keys k
      WHERE k.message_id = messages.message_id
        AND k.version_id = messages.version_id
        AND k.log_rev IS NOT NULL
      ORDER BY k.created_at, k.epoch
      LIMIT 1)
 WHERE log_rev IS NULL
   AND is_edited = 0
   AND version_id IS NOT NULL
   AND message_id IN (SELECT message_id FROM group_message_keys WHERE log_rev IS NOT NULL);
