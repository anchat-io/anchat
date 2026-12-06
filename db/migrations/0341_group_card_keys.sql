-- @target: server
--
-- A PUBLIC GROUP MEMBER'S CARD KEY, SEALED FOR THE GROUP (`group-card.publish`,
-- `group-cards.fetch`).
--
-- Whoever joins a public group must see every member's name and avatar at once. The
-- profile ciphertexts are served already; what a newcomer lacked was each member's card
-- key, which travelled only from that member's own device, when it next ran. Here each
-- member that is visible in a group keeps ONE row for it: its card key sealed under the
-- group's archive key and signed by its account, so a newcomer that was handed the
-- archive key opens it with nobody's device online.
--
-- The server cannot read a row (it holds no archive key) and cannot forge one (the
-- account's signature is inside the sealed bytes). It holds what it held before: who is
-- in the group, the id of an archive key, and the profile epoch `profiles` already
-- shows. `sealed` is one fixed size (568 base64 characters), so a row's length says
-- nothing. No clock and no device column: a row is not an activity record.
--
-- A MEMBER THAT IS NOT VISIBLE IN THE GROUP HAS NO ROW, and the triggers below hold
-- that in the same commit as whatever ended the visibility, whichever function wrote
-- it: a member that leaves, is removed or banned, a request that is no longer accepted,
-- a group that ends, an account that vanishes (each stamps the participant row), an
-- account that turns Ghost Trail on, and an exception for one group taken back while
-- Ghost Trail is on. A removal written tomorrow by a function that never heard of this
-- table is covered the same way.
CREATE TABLE IF NOT EXISTS group_card_keys (
    conversation_id TEXT    NOT NULL,   -- the group itself, never one of its rooms
    user_id         TEXT    NOT NULL,
    archive_key_id  TEXT    NOT NULL,   -- which archive key seals the row
    profile_epoch   INTEGER NOT NULL CHECK (profile_epoch >= 1),
    sealed          TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
);

-- Ghost Trail turned on deletes by account, across every group.
CREATE INDEX IF NOT EXISTS idx_group_card_keys_user ON group_card_keys (user_id);

-- The row stopped being a current, accepted member's: it left, was removed, or its
-- acceptance moved off ACCEPTED.
CREATE TRIGGER IF NOT EXISTS group_card_keys_member_gone
AFTER UPDATE OF left_at, acceptance_status ON conversation_participants
WHEN NEW.left_at IS NOT NULL OR COALESCE(NEW.acceptance_status, 'ACCEPTED') != 'ACCEPTED'
BEGIN
  DELETE FROM group_card_keys WHERE conversation_id = NEW.conversation_id AND user_id = NEW.user_id; END;

CREATE TRIGGER IF NOT EXISTS group_card_keys_member_deleted
AFTER DELETE ON conversation_participants
BEGIN
  DELETE FROM group_card_keys WHERE conversation_id = OLD.conversation_id AND user_id = OLD.user_id; END;

-- Ghost Trail turned on: the account's row goes in every group except those it made an
-- exception for. A settings row is always created with the flag off and then updated,
-- so the update is the only way the flag turns on.
CREATE TRIGGER IF NOT EXISTS group_card_keys_hidden
AFTER UPDATE OF ghost_trail_enabled ON user_settings
WHEN NEW.ghost_trail_enabled = 1 AND OLD.ghost_trail_enabled = 0
BEGIN
  DELETE FROM group_card_keys
   WHERE user_id = NEW.user_id
     AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                      WHERE p.conversation_id = group_card_keys.conversation_id
                        AND p.user_id = group_card_keys.user_id
                        AND p.ghost_trail_exempt = 1); END;

-- An exception for one group taken back while Ghost Trail is on: hidden there again.
-- With Ghost Trail off the exception decides nothing, and the row stays.
CREATE TRIGGER IF NOT EXISTS group_card_keys_exception_ended
AFTER UPDATE OF ghost_trail_exempt ON conversation_participants
WHEN OLD.ghost_trail_exempt = 1 AND NEW.ghost_trail_exempt = 0
 AND COALESCE((SELECT ghost_trail_enabled FROM user_settings WHERE user_id = NEW.user_id), 0) = 1
BEGIN
  DELETE FROM group_card_keys WHERE conversation_id = NEW.conversation_id AND user_id = NEW.user_id; END;
