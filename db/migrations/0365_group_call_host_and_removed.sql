-- @target: server
--
-- WHO MAY REMOVE SOMEONE FROM A GROUP CALL, AND WHO WAS.
--
-- group_calls.host_seat_id: the seat of the person who placed the 1:1 call the
-- group call grew from, named by the create among the seats it draws. Only the
-- device bound to that seat, joined, may remove a joined seat
-- (`group-call.remove`). NULL for a call created without one: nobody may remove
-- in it.
--
-- group_call_seats.removed: 1 for a seat the host removed. The seat is gone
-- with left_reason LEFT (a reason every client already reads) and this flag
-- beside it: the removed device reads why its part ended, and the seat, gone
-- and not SILENT, can never be joined again.
--
-- Two columns with their defaults: every call already held reads as one with no
-- host and nobody removed.

ALTER TABLE group_calls ADD COLUMN host_seat_id TEXT;
ALTER TABLE group_call_seats ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1));
