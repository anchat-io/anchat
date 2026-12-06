-- @target: server
--
-- A MEMBER'S PUBLISHED READ CURSOR, BESIDE THE OWN ONE (`receipt.cursor.update`).
--
-- One stored cursor served two audiences: the member's own devices (unread counts,
-- the badge sync) and the other members ("Seen by", double ticks). Which audience
-- could see it was decided when it was READ, by the member's flag at that moment, so
-- turning Ghost Trail off, or granting an exception, handed peers a position read
-- while hidden, with no new read.
--
-- The decision is now made when the cursor is WRITTEN. `last_read_message_id` /
-- `last_read_seq` are the own cursor: always advanced, served on the member's own row
-- only. The two columns below are the published cursor: advanced in the same commit
-- only where the member is not hidden in the conversation, and the one peers are
-- served. An older `receipt-cursor-update` still deployed during the rollout writes
-- only the own columns, so nothing it writes can reach a peer.
ALTER TABLE conversation_participants ADD COLUMN published_read_message_id TEXT;
ALTER TABLE conversation_participants ADD COLUMN published_read_seq INTEGER;
