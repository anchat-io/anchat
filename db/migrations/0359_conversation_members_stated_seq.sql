-- @target: local
--
-- THE SEQ AT WHICH THIS DEVICE LAST READ A GROUP'S WHOLE MEMBER LIST.
--
-- A snapshot that states a group's members completely (`participant_lists` of
-- `sync.backfill`) and the participants reconcile (`conversation.participants-snapshot`)
-- record the conversation seq their list was read at. A member the list did not name
-- had left by then, so an older event that would seat them (a replayed approval on the
-- admins' topic, an embedded copy of the group's creation) inserts no row for them:
-- the complete list at that seq did not contain them, and an older event cannot know
-- better. A join after it carries a higher seq and lands as before.
--
-- NULL: no complete list read on this device yet; nothing is refused.

ALTER TABLE conversations ADD COLUMN members_stated_seq INTEGER;
