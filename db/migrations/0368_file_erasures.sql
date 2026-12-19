-- @target: server
--
-- THE STORED FILES TO ERASE, IN ONE QUEUE.
--
-- A release (a "Free up space", a delete for everyone, a vanish, a claim past
-- its expiry) is recorded in its own commit, and from that commit the file is
-- the user's no longer: the quota drops, no fetch capability is minted for it,
-- every device is told. Erasing it from the storage network is a storage call
-- that takes seconds, so it is never made in that commit: the same commit
-- inserts the file's id here, and storage-erase deletes it, a file at a time in
-- each of a few lanes, and deletes the row once the storage network has
-- confirmed it. So a release can never be recorded without its erase owed.
--
-- A row holds only the stored file's id, whether it is a privacy delete
-- (`privacy` 1: the blocks evicted from every node at once), whether a "Free up
-- space" released it (`cleared` 1: the Storage card follows only those; a
-- delete for everyone or an expiry is not said there), and when it was queued —
-- no account, attachment, message or conversation. A file something
-- else still holds (another attachment row not released, a claim not
-- released) is not deleted: its row is dropped, and the holder's own release
-- queues it again.
--
-- A lane takes a row by setting `lease_token` and `lease_until` and counting
-- the attempt (`attempts`) in one statement: a lane killed in a call leaves the
-- row to the next lane once the lease is over, behind the rows not yet tried.
-- A failed delete waits `next_attempt_at`; no row is ever given up.

CREATE TABLE file_erasures (
  file_id         TEXT PRIMARY KEY,
  privacy         INTEGER NOT NULL DEFAULT 1 CHECK (privacy IN (0, 1)),
  cleared         INTEGER NOT NULL DEFAULT 0 CHECK (cleared IN (0, 1)),
  queued_min      INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_token     TEXT,
  lease_until     INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_file_erasures_due ON file_erasures (privacy DESC, attempts, queued_min);
