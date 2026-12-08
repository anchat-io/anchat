-- @target: server,local
--
-- WHO MAY POST IN A ROOM OF A PUBLIC GROUP.
--
-- 0: every accepted member posts (every room until now). 1: only the owner and
-- the admins of the room's group post; members still read, react and delete
-- their own messages. The room's own fact, set by `room.update`: the right it
-- gives is read from the group's roles at the moment of each write, so a
-- demoted admin stops posting at once and a promoted member starts.
--
-- A private group's room never holds 1: its rooms are the signed group state,
-- which carries no such field, and the device refuses the flag for one.

ALTER TABLE group_rooms ADD COLUMN posting_admins_only INTEGER NOT NULL DEFAULT 0 CHECK (posting_admins_only IN (0, 1));
