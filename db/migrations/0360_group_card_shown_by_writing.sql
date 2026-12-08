-- @target: server
--
-- A HIDDEN MEMBER THAT SHOWED ITSELF IN A PUBLIC GROUP KEEPS ITS CARD ROW THERE.
--
-- A member hidden by Ghost Trail that wrote in a public group, or reacted there, is
-- drawn beside what it wrote to every member who reads it. Its card row tells them
-- nothing the history does not, and lets a newcomer draw its name with no device of
-- the member running. So a row may stand where the member is not hidden OR where it
-- showed itself: a message of its own, placed and not deleted, in the group or one
-- of its rooms, or a reaction of its own that is not removed, on such a message
-- (`oh.ShowedInSQL`, which group-card-publish and group-cards-fetch ask; the triggers
-- below spell the same rule).
--
-- The two triggers of 0341 that took a row down when the member became hidden now
-- keep the row of a member that showed itself. Two new triggers take the row down
-- when what showed the member ends while it is hidden: its last standing message
-- there deleted, its last standing reaction there removed, the message it reacted
-- to deleted, or the room that held them deleted. A row of a member that is not
-- hidden is never touched here.

DROP TRIGGER IF EXISTS group_card_keys_hidden;

-- Ghost Trail turned on: the account's row goes in every group except those it made
-- an exception for and those it showed itself in.
CREATE TRIGGER group_card_keys_hidden
AFTER UPDATE OF ghost_trail_enabled ON user_settings
WHEN NEW.ghost_trail_enabled = 1 AND OLD.ghost_trail_enabled = 0
BEGIN
  DELETE FROM group_card_keys
   WHERE user_id = NEW.user_id
     AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                      WHERE p.conversation_id = group_card_keys.conversation_id
                        AND p.user_id = group_card_keys.user_id
                        AND p.ghost_trail_exempt = 1)
     AND NOT EXISTS (SELECT 1 FROM messages sm
                      WHERE sm.sender_id = group_card_keys.user_id AND sm.deleted_at IS NULL
                        AND sm.server_seq IS NOT NULL
                        AND sm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sg.conversation_id FROM group_rooms sg
                               WHERE sg.parent_group_id = group_card_keys.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM message_reactions sr
                       JOIN messages srm ON srm.message_id = sr.message_id
                      WHERE sr.user_id = group_card_keys.user_id AND sr.removed = 0
                        AND srm.deleted_at IS NULL
                        AND srm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sh.conversation_id FROM group_rooms sh
                               WHERE sh.parent_group_id = group_card_keys.conversation_id)); END;

DROP TRIGGER IF EXISTS group_card_keys_exception_ended;

-- An exception for one group taken back while Ghost Trail is on: hidden there again,
-- and the row goes unless the member showed itself there. With Ghost Trail off the
-- exception decides nothing, and the row stays.
CREATE TRIGGER group_card_keys_exception_ended
AFTER UPDATE OF ghost_trail_exempt ON conversation_participants
WHEN OLD.ghost_trail_exempt = 1 AND NEW.ghost_trail_exempt = 0
 AND COALESCE((SELECT ghost_trail_enabled FROM user_settings WHERE user_id = NEW.user_id), 0) = 1
BEGIN
  DELETE FROM group_card_keys
   WHERE conversation_id = NEW.conversation_id AND user_id = NEW.user_id
     AND NOT EXISTS (SELECT 1 FROM messages sm
                      WHERE sm.sender_id = NEW.user_id AND sm.deleted_at IS NULL
                        AND sm.server_seq IS NOT NULL
                        AND sm.conversation_id IN (SELECT NEW.conversation_id UNION ALL
                              SELECT sg.conversation_id FROM group_rooms sg
                               WHERE sg.parent_group_id = NEW.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM message_reactions sr
                       JOIN messages srm ON srm.message_id = sr.message_id
                      WHERE sr.user_id = NEW.user_id AND sr.removed = 0
                        AND srm.deleted_at IS NULL
                        AND srm.conversation_id IN (SELECT NEW.conversation_id UNION ALL
                              SELECT sh.conversation_id FROM group_rooms sh
                               WHERE sh.parent_group_id = NEW.conversation_id)); END;

-- A message deleted (by its author, an admin or any other writer): its author, and
-- whoever reacted to it, may have lost the last thing that showed them in the group.
-- A row goes only for a member that is hidden there (Ghost Trail on, no exception)
-- and has nothing left standing.
CREATE TRIGGER group_card_keys_message_deleted
AFTER UPDATE OF deleted_at ON messages
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  DELETE FROM group_card_keys
   WHERE conversation_id = COALESCE((SELECT gr.parent_group_id FROM group_rooms gr
                                      WHERE gr.conversation_id = NEW.conversation_id),
                                    NEW.conversation_id)
     AND user_id IN (SELECT NEW.sender_id UNION ALL
                     SELECT rr.user_id FROM message_reactions rr
                      WHERE rr.message_id = NEW.message_id AND rr.removed = 0)
     AND COALESCE((SELECT gs.ghost_trail_enabled FROM user_settings gs
                    WHERE gs.user_id = group_card_keys.user_id), 0) = 1
     AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                      WHERE p.conversation_id = group_card_keys.conversation_id
                        AND p.user_id = group_card_keys.user_id
                        AND p.ghost_trail_exempt = 1 AND p.left_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM messages sm
                      WHERE sm.sender_id = group_card_keys.user_id AND sm.deleted_at IS NULL
                        AND sm.server_seq IS NOT NULL
                        AND sm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sg.conversation_id FROM group_rooms sg
                               WHERE sg.parent_group_id = group_card_keys.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM message_reactions sr
                       JOIN messages srm ON srm.message_id = sr.message_id
                      WHERE sr.user_id = group_card_keys.user_id AND sr.removed = 0
                        AND srm.deleted_at IS NULL
                        AND srm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sh.conversation_id FROM group_rooms sh
                               WHERE sh.parent_group_id = group_card_keys.conversation_id)); END;

-- A reaction removed: its author may have lost the last thing that showed it in the
-- group of the message it reacted to. The same rule as above.
CREATE TRIGGER group_card_keys_reaction_removed
AFTER UPDATE OF removed ON message_reactions
WHEN NEW.removed = 1 AND OLD.removed = 0
BEGIN
  DELETE FROM group_card_keys
   WHERE user_id = NEW.user_id
     AND conversation_id = (SELECT COALESCE(gr.parent_group_id, m.conversation_id)
                              FROM messages m
                              LEFT JOIN group_rooms gr ON gr.conversation_id = m.conversation_id
                             WHERE m.message_id = NEW.message_id)
     AND COALESCE((SELECT gs.ghost_trail_enabled FROM user_settings gs
                    WHERE gs.user_id = NEW.user_id), 0) = 1
     AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                      WHERE p.conversation_id = group_card_keys.conversation_id
                        AND p.user_id = NEW.user_id
                        AND p.ghost_trail_exempt = 1 AND p.left_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM messages sm
                      WHERE sm.sender_id = NEW.user_id AND sm.deleted_at IS NULL
                        AND sm.server_seq IS NOT NULL
                        AND sm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sg.conversation_id FROM group_rooms sg
                               WHERE sg.parent_group_id = group_card_keys.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM message_reactions sr
                       JOIN messages srm ON srm.message_id = sr.message_id
                      WHERE sr.user_id = NEW.user_id AND sr.removed = 0
                        AND srm.deleted_at IS NULL
                        AND srm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sh.conversation_id FROM group_rooms sh
                               WHERE sh.parent_group_id = group_card_keys.conversation_id)); END;

-- A room deleted (room-delete removes its group_rooms row): its messages and
-- reactions no longer count for the group. A hidden member of the group that has
-- nothing left standing elsewhere there loses its row. Rooms are deleted rarely,
-- so the group's rows are each asked once.
CREATE TRIGGER group_card_keys_room_deleted
AFTER DELETE ON group_rooms
BEGIN
  DELETE FROM group_card_keys
   WHERE conversation_id = OLD.parent_group_id
     AND COALESCE((SELECT gs.ghost_trail_enabled FROM user_settings gs
                    WHERE gs.user_id = group_card_keys.user_id), 0) = 1
     AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                      WHERE p.conversation_id = group_card_keys.conversation_id
                        AND p.user_id = group_card_keys.user_id
                        AND p.ghost_trail_exempt = 1 AND p.left_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM messages sm
                      WHERE sm.sender_id = group_card_keys.user_id AND sm.deleted_at IS NULL
                        AND sm.server_seq IS NOT NULL
                        AND sm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sg.conversation_id FROM group_rooms sg
                               WHERE sg.parent_group_id = group_card_keys.conversation_id))
     AND NOT EXISTS (SELECT 1 FROM message_reactions sr
                       JOIN messages srm ON srm.message_id = sr.message_id
                      WHERE sr.user_id = group_card_keys.user_id AND sr.removed = 0
                        AND srm.deleted_at IS NULL
                        AND srm.conversation_id IN (SELECT group_card_keys.conversation_id UNION ALL
                              SELECT sh.conversation_id FROM group_rooms sh
                               WHERE sh.parent_group_id = group_card_keys.conversation_id)); END;

-- What the rule asks, per member: its standing messages by conversation, and its
-- standing reactions.
CREATE INDEX IF NOT EXISTS idx_messages_sender_standing
    ON messages (sender_id, conversation_id) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_reactions_user_standing
    ON message_reactions (user_id) WHERE removed = 0;
