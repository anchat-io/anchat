-- @target: server
--
-- THE PUBLIC GROUPS AN ACCOUNT OWNS, COUNTED IN A CREATION'S COMMIT.
--
-- conversation-create-group holds the creator's live public groups to its plan's
-- limit (oh.PublicGroupsOwnedLimit) in the creation's own commit, counting the
-- conversations it created. This partial index serves that count; it adds no
-- column and changes no row.

CREATE INDEX IF NOT EXISTS idx_conversations_public_groups_owned
  ON conversations(created_by)
  WHERE conversation_type = 'GROUP' AND is_public = 1 AND deleted_at IS NULL;
