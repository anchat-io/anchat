-- @target: local
--
-- A DIRECT MESSAGE THAT ARRIVES BEFORE ITS CHAT IS KEPT.
--
-- An opened event of a direct conversation this device does not hold yet was dropped and
-- acknowledged, though the conversation could still be laid here by another road (a
-- sibling's accept, the contact record, a request judged after its tier was known): the
-- event's session had already stepped, so the dropped copy was the only one. It is now kept,
-- sealed under this device's own key like every opened wait, as `dm-pending`, and applied in
-- the transaction's wake that lays the conversation.
--
-- The reason list is a CHECK, so the table is rebuilt: every row and every index kept.

CREATE TABLE deposits_waiting_next (
    wait_id        TEXT PRIMARY KEY,
    mailbox_seq    INTEGER NOT NULL,
    deposited_min  INTEGER NOT NULL,
    form           TEXT NOT NULL CHECK (form IN ('held','opened')),
    -- The mailbox a held deposit lives in; NULL for an opened one (nothing of it is on the server).
    mailbox_id     TEXT,
    payload        TEXT NOT NULL,
    sender_user_id TEXT NOT NULL,
    reason         TEXT NOT NULL
                     CHECK (reason IN ('sender-unknown','group-key-pending','roster-ahead',
                                       'update-required','group-state-ahead',
                                       'group-member-pending','group-message-pending',
                                       'sender-credential-pending','history-locked',
                                       'contact-pending','dm-pending')),
    next_try_ms    INTEGER NOT NULL,
    created_ms     INTEGER NOT NULL,
    woken_ms       INTEGER,
    tries          INTEGER NOT NULL DEFAULT 0,
    unknown_asks   INTEGER NOT NULL DEFAULT 0,
    CHECK ((form = 'held') =
           (reason IN ('sender-unknown','group-key-pending','group-member-pending'))),
    CHECK ((form = 'held') = (mailbox_id IS NOT NULL))
);

INSERT INTO deposits_waiting_next
  (wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload, sender_user_id, reason,
   next_try_ms, created_ms, woken_ms, tries, unknown_asks)
SELECT wait_id, mailbox_seq, deposited_min, form, mailbox_id, payload, sender_user_id, reason,
       next_try_ms, created_ms, woken_ms, tries, unknown_asks
  FROM deposits_waiting;

DROP TABLE deposits_waiting;

ALTER TABLE deposits_waiting_next RENAME TO deposits_waiting;

CREATE INDEX idx_deposits_waiting_due ON deposits_waiting (next_try_ms);

CREATE UNIQUE INDEX idx_deposits_waiting_held ON deposits_waiting (mailbox_id, mailbox_seq)
  WHERE form = 'held';

CREATE INDEX idx_deposits_waiting_sender ON deposits_waiting (sender_user_id);

CREATE INDEX idx_deposits_waiting_woken ON deposits_waiting (woken_ms)
  WHERE woken_ms IS NOT NULL;
