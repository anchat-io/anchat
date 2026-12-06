-- @target: local
--
-- WHAT THIS DEVICE LAST SETTLED FOR ITS OWN CARD IN EACH PUBLIC GROUP
-- (`GroupCards`, src/infrastructure/profile/GroupCards.ts).
--
-- A member of a public group leaves its card key for the group on the server,
-- sealed under the group's archive key, so a newcomer reads every member's name
-- without anyone's phone running. Whether that row must be written again depends
-- on three things this device can read from its own tables: whether the account
-- shows itself in the group (Ghost Trail, and its exception for the group), the
-- epoch of its profile key, and the newest archive key it holds there.
--
-- This table holds those three as they stood when the device last settled the
-- group's row, whatever the outcome was (written, taken down, left as a sibling
-- device wrote it). The reconcile queues a write only when one of them moved, so
-- a pass that finds nothing new costs one read and no row, and an event that was
-- lost is caught by the next pass.
--
-- It is not a copy of the server's row: what stands there is read when a write is
-- sent. Erased with the conversation, so a group joined again is settled again.

CREATE TABLE IF NOT EXISTS group_cards_out (
    conversation_id TEXT    PRIMARY KEY,
    visible         INTEGER NOT NULL CHECK (visible IN (0, 1)),
    profile_epoch   INTEGER NOT NULL,
    newest_key_id   TEXT
);
