-- @target: local
--
-- ONE ADMIN-KEY ROTATION FOR EVERY PRIVATE GROUP THIS ACCOUNT OWNS
-- (`GroupLogRuntime.rotationIfOwed`, src/infrastructure/grouplog/GroupLogRuntime.ts).
--
-- Before this build an admin who left a group, or whose device was revoked, kept
-- the group's admin signing key until an unrelated removal or demotion rotated it.
-- A device cannot tell which of its groups are in that state: the role at an old
-- leave lies in history it may have pruned or never read. So the owner's device
-- rotates the key of each group it owns, once.
--
-- `owner_rotation_from` is the tail of every log live at this update: the log as it
-- stood when this build arrived. The daily pass reads it once per log: when this
-- account is the head's owner it marks the log owed a rotation AT THAT REV
-- (`admin_stale_rev`, migration 0353), and whatever the role it then clears it.
-- Asked of the head, not of the owner root a device holds: every admin holds one
-- for its offer to take the group.
--
-- Bounded: a rotation is owed only while the admin chain's last link is at or below
-- that rev (`adminRotationOwed`), so the first rotation that lands after the update
-- (this device's, another owner device's, any admin's) means nothing is owed on any
-- device, and a second owner device that passes after it marks nothing it would act
-- on. A log created after this update has no past to close and starts NULL.

ALTER TABLE group_logs ADD COLUMN owner_rotation_from INTEGER;

UPDATE group_logs SET owner_rotation_from = tail_rev WHERE state = 'live' AND tail_rev IS NOT NULL;
