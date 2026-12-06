-- @target: local
--
-- THE MISSED CALLS ANOTHER DEVICE OF THIS ACCOUNT SAW (device test 02/12, `calls.seen`,
-- src/calling/missedCallsSeen.ts).
--
-- A sibling's Calls tab sends the ids of the missed calls it just marked seen, and nothing
-- else of them. A ring this device records as MISSED AFTER those ids arrived (a ring it
-- learned of late) is written seen, with no notice, when its id is here. An id is kept
-- 7 days from its arrival (`received_at_ms`, this device's clock), then purged: a ring is
-- never recorded that late. Call history itself is not synced; this table holds ids only.
CREATE TABLE IF NOT EXISTS calls_seen_elsewhere (
    call_id        TEXT    PRIMARY KEY,
    received_at_ms INTEGER NOT NULL
);
