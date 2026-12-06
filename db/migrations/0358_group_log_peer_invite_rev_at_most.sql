-- @target: local
--
-- A CO-MEMBER'S JOIN FLOOR THAT A DEVICE KNOWS ONLY AS A BOUND
-- (`privateJoinFloor`, src/data/repositories/groupJoinFloor.ts; laid by the applier's
-- anchor, src/infrastructure/grouplog/GroupLogApplier.ts).
--
-- A member's join floor is the rev of the entry that invited it (`invite_rev`), recorded
-- when a device applies that entry. A device that started reading the log at an entry
-- (an invitee, which anchors on the entry that invited it) never applies the invites
-- before or in that entry: a co-invitee of the same invitation had no floor on it at all,
-- so the bounded re-address owed it nothing, and the first message this device sent
-- before the co-invitee accepted was never sent to it.
--
-- `invite_rev_at_most` is the rev this device anchored at, laid for every account the
-- anchored head lists whose invite it did not apply: that account was invited at or
-- before it. What a floor is asked for reads it as a bound, never as the floor itself:
-- a message at or after it is above the floor (owed when the account accepted since),
-- and nothing below it is judged by it. NULL: no bound held.

ALTER TABLE group_log_peers ADD COLUMN invite_rev_at_most INTEGER;
