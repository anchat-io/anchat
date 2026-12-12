-- @target: local
--
-- WHICH VANISHED USERS' PURGE IS DONE.
--
-- `reconcilePurgedUsers` replayed `purgeUserLocally` for every tombstone at every network sync:
-- about 46 statements per vanished user, each its own transaction, holding the write lane while
-- the mailbox settled its page, and telling every list to re-read once per user, about one a
-- second, on a phone that had nothing left to erase.
--
-- `swept_version`: the version of the purge (`PURGE_SWEEP_VERSION`) that last completed for the
-- user. Set by the purge itself when it finished (the peer forgotten); left unset while the
-- purge only hid a peer whose contact is still open (its replay finishes it once the contact
-- closes). The replay runs only for the rows unset or below the current version, so a purge that
-- gains a statement is replayed once, everywhere.

ALTER TABLE purged_users ADD COLUMN swept_version INTEGER;
