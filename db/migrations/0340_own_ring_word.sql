-- @target: local
--
-- WHAT ANOTHER DEVICE OF THIS ACCOUNT DID WITH A RING (bug-1645, `call.ring-word`,
-- src/calling/ownRingWord.ts), kept beside the ids its siblings saw.
--
-- The word can land before this device writes the ring's row (a headless pull, a ring opened
-- late). Kept as an id alone, the late row was written as a seen MISSED call: a call answered on
-- the other phone stayed in the list as missed, one declined there as missed rather than
-- declined. With the word kept, the late row is what the account did: none for "answered", a
-- seen DECLINED for "declined". NULL is an id a sibling's `calls.seen` sent, as before. Purged
-- with its id (7 days).
ALTER TABLE calls_seen_elsewhere ADD COLUMN ring_word TEXT
    CHECK (ring_word IS NULL OR ring_word IN ('answered', 'declined'));
