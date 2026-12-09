-- @target: local
--
-- HOW MANY PARTS OF THE HISTORY KEYS A HAND-OVER TO THIS DEVICE CARRIES, AND WHICH ARRIVED.
--
-- The arrival screen's last row ("Your groups") waits for the history keys an own device's
-- hand-over carries. The hand-over's count control says how many parts its key package has
-- (`handover.groups` `key_parts`, zero included): without it "no keys" and "not yet" are the
-- same silence.
--
-- `own_handover_in.key_parts_expected`: the parts the hand-over said (the larger of two
-- sources), NULL until a count said it.
-- `own_handover_in.key_parts_said`: 1 once a count said it; 0 when a count arrived without the
-- field (an approver on an earlier build: its hand-over carries no package, and the keys come
-- one share at a time as before); NULL until a count arrived.
--
-- `own_handover_key_parts`: one row per part applied, in the part's apply transaction. A
-- package is complete when it has `part_count` rows; two packages (the admitting device's and
-- the primary's) are two ids, and either one complete is enough.

ALTER TABLE own_handover_in ADD COLUMN key_parts_expected INTEGER;
ALTER TABLE own_handover_in ADD COLUMN key_parts_said INTEGER;

CREATE TABLE own_handover_key_parts (
  package_id TEXT    NOT NULL,
  part_index INTEGER NOT NULL,
  part_count INTEGER NOT NULL,
  PRIMARY KEY (package_id, part_index)
);
