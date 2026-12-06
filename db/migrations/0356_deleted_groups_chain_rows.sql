-- @target: server
--
-- THE ROWS A DELETED PUBLIC GROUP LEFT BEHIND.
--
-- A public group's chain now records every member's role (`anchat-group-state-v5`):
-- who may add, remove or crown whom is judged by every member on the roles the state
-- before records, never on the server's rows. Role-less chains are not read by any
-- build that judges roles, and are not migrated: the few public groups that hold one
-- are deleted by their owner in the app and created again on the new build.
--
-- Deleting a group (`conversation.delete`) stamps the conversation and its rooms
-- deleted, ends every membership and owes every member `conversation.deleted`; every
-- device then erases the group's chain, keys and cards. It leaves the group's rows in
-- the tables below, which nothing serves any more (every read of them asks for a
-- current participant). They are removed here, so no role-less link stays in the
-- namespace. A deleted group's rooms are `conversations` rows stamped deleted in the
-- same commit, so the one condition covers them. `archive_want_wake` is keyed by
-- account, not by conversation, and is not touched.
--
-- GATE, run by hand on each namespace after this migration and before the minimum
-- build is raised. It must return 0. It counts two kinds of live group: one whose
-- chain has no roles (an older build created it after the server functions were
-- deployed, or its owner did not delete it), and one with no chain at all (nobody
-- can ever sign on it). One that is not the owner's is taken down (`pnpm takedown`)
-- and its slug released (`reserved-names`).
--
--   SELECT
--     (SELECT COUNT(*) FROM group_state_links l JOIN conversations c USING (conversation_id)
--       WHERE c.deleted_at IS NULL AND json_extract(l.link_blob, '$.members[0].role') IS NULL)
--   + (SELECT COUNT(*) FROM conversations c
--       WHERE c.conversation_type = 'GROUP' AND c.deleted_at IS NULL
--         AND NOT EXISTS (SELECT 1 FROM group_state_links l
--                          WHERE l.conversation_id = c.conversation_id AND l.seq = 0)) AS stale;

DELETE FROM group_state_links
 WHERE conversation_id IN (SELECT conversation_id FROM conversations WHERE deleted_at IS NOT NULL);

DELETE FROM archive_key_links
 WHERE conversation_id IN (SELECT conversation_id FROM conversations WHERE deleted_at IS NOT NULL);

DELETE FROM archive_key_shares
 WHERE conversation_id IN (SELECT conversation_id FROM conversations WHERE deleted_at IS NOT NULL);

DELETE FROM archive_key_wants
 WHERE conversation_id IN (SELECT conversation_id FROM conversations WHERE deleted_at IS NOT NULL);

DELETE FROM group_card_keys
 WHERE conversation_id IN (SELECT conversation_id FROM conversations WHERE deleted_at IS NOT NULL);
