-- @target: local
--
-- THE ACCOUNT RECORDS THIS DEVICE STILL OWES ITSELF A FETCH OF.
--
-- A `record.changed` event names a record and its version; the device fetches the record
-- and lays it. The intent was held in memory only, and the topic's cursor moved with the
-- event: a fetch that failed (the network, the screen turning off) or a kill before the
-- drain ended lost the change for good, and nothing asked again. A seen position laid
-- through such a record (`group-seen:<conversation>`) then stayed behind, and reactions
-- already seen on another device counted as unseen here.
--
-- `account_records_wanted` holds the intent instead: written in the transaction that applies
-- the event (so it commits with the cursor that passed it), removed only in the transaction
-- that lays the record at that version or above. A row left by a failure or a kill is
-- fetched at the next start or catch-up.
--
-- The delete of `account_records_listed` makes every device list its records whole once at
-- its next start: that repairs the intents already lost before this table existed. A record
-- already held at the server's version is skipped by the lay, so the listing costs only its
-- requests. It runs before any stack starts, so the rule "the row is never deleted while
-- the app runs" holds.

CREATE TABLE account_records_wanted (
  record_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL
);

DELETE FROM account_records_listed;
