-- @target: local
--
-- WHERE THIS DATABASE'S INITIAL SNAPSHOT STANDS.
--
-- The marks of the initial snapshot run (finished; where an interrupted run resumes and what
-- its pages reported; the members converged once) were kept in the app's settings store,
-- keyed by user id. A sign-out sweeps that store and keeps the account's database, so the
-- marks went while the data they describe stayed: every sign-in downloaded the whole account
-- again. They are now rows of the database they describe, written in the transactions that
-- write what they say, and they live exactly as long as it does.
--
-- One row (`id = 1`): the database is the account, so no user id.
-- `done_ms`: when the initial snapshot of this database finished and its cursors were seeded;
--   NULL until then. A gap run never writes it.
-- `resume_cursor`: the next page an interrupted initial run asks for; NULL when none is owed.
-- `resume_tips`: what the pages applied so far reported (the JSON of their folded tips),
--   written with the cursor, never without it.
-- `members_stated`: the group members this device holds were converged once against lists
--   the server stated complete.
--
-- The carry: a database whose snapshot already finished holds that fact as
-- `account_restore.snapshot_ms`, written only after a run drained every page and seeded its
-- cursors. It is read here, from the same file, and nothing else is carried: a resume point
-- kept outside the database cannot be proven to describe it, and the members mark is asked
-- again once.

CREATE TABLE snapshot_marks (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  done_ms        INTEGER,
  resume_cursor  INTEGER CHECK (resume_cursor IS NULL OR resume_cursor > 0),
  resume_tips    TEXT,
  members_stated INTEGER NOT NULL DEFAULT 0 CHECK (members_stated IN (0, 1)),
  CHECK ((resume_cursor IS NULL) = (resume_tips IS NULL)),
  CHECK (done_ms IS NULL OR resume_cursor IS NULL)
);

INSERT INTO snapshot_marks (id, done_ms)
SELECT 1, snapshot_ms FROM account_restore
 WHERE snapshot_ms IS NOT NULL
 ORDER BY snapshot_ms DESC LIMIT 1;
