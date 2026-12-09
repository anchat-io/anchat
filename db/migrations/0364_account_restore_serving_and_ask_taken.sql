-- @target: local
--
-- WHEN A RESTORING DEVICE COULD FIRST BE ANSWERED, AND WHEN ANOTHER DEVICE TOOK ITS ASK UP.
--
-- The arrival screen's profile row names the other device to open once this device's ask for
-- the root has gone unanswered for a short grace. Two facts make that grace fair:
--
-- `account_restore.serving_ms`: when this device's own door pool first reached the server, the
-- fact another device of the account waits for before it can deliver anything here (its
-- hand-over checks that this device serves). No answer can arrive before it, so the grace is
-- counted from it, never from before.
-- `account_restore.ask_taken_ms`: when another device of the account said it took the ask up
-- (`handover.taken`, sealed to this device ahead of its hand-over). From then on the row is a
-- wait, never "open the other device".
--
-- Both written once, on an open restore, by their one writer each.

ALTER TABLE account_restore ADD COLUMN serving_ms INTEGER;
ALTER TABLE account_restore ADD COLUMN ask_taken_ms INTEGER;
