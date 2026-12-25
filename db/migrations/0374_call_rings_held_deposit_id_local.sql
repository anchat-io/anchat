-- @target: local
--
-- THE DEPOSIT ID OF A RING KEPT FOR THE APP.
--
-- A headless pull keeps a call handshake that may still be a live ring here, unopened
-- (`call_rings_held`). A ring the person declined on the notification is found among the kept
-- ones by its deposit's id, the sender's random 32-hex key that `mailbox.pull` states for every
-- deposit and that the ring's own seal names: exactly, and before anything is opened.
-- NULL: kept by a build that did not read the id; such a ring is never taken for a declined one.

ALTER TABLE call_rings_held ADD COLUMN deposit_id TEXT
  CHECK (deposit_id IS NULL OR length(deposit_id) = 32);
