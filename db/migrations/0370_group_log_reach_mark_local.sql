-- @target: local
--
-- WHAT A GROUP'S LAST SETTLED LOOK AT ITS SLOTS AND BOXES FOUND.
--
-- Every start read every private group's slots and boxes (an index of each, the blobs that
-- moved): several public calls a group at each launch, for a pass that nearly always found
-- nothing new. The server now names, with each read, a change mark that moves with every write
-- on the log (an entry, a slot, a box). A start reads the log of every group as before, and
-- looks at its slots and boxes only when that mark moved since the last look that left nothing
-- to try again, or when this device owes a write.
--
-- `reach_mark`: the look's version and the mark its index answers named, written only after a
--   pass that settled everything it found; cleared by any pass that did not. NULL: look.
-- `reach_epoch`: raised whenever something on this device changes what a pass could read
--   (a new group secret, an applied entry); a pass started before the raise keeps no mark.

ALTER TABLE group_logs ADD COLUMN reach_mark TEXT;
ALTER TABLE group_logs ADD COLUMN reach_epoch INTEGER NOT NULL DEFAULT 0;
