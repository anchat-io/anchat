-- @target: local
--
-- WHAT A NEW DEVICE KEEPS FROM THE HISTORY KEYS AN OWN DEVICE HANDED IT IN ONE PACKAGE.
--
-- `archive_key_era_claims`: the era (group state hash) the sending device held for a key, as
-- that device's word. The key itself is stored at once, readable and never writable
-- (`archive_keys.group_state_hash` NULL); the claim waits here until this device's own chain
-- vouches for it (`reconcileArchive`): vouched, the era is written onto the key and the claim
-- goes; not vouched after the chain's one refresh, the claim goes and the key stays readable
-- only; a chain not verified yet keeps it. Dropping the claim instead would make this device
-- mint a key in every group at its first send.
--
-- `archive_open_owed`: a conversation the package carried keys for, owed one reconcile (its
-- rows reopened) since. Written in the package's apply transaction, deleted by the reconcile
-- once its reopen step ran, whether or not rows stay shut. Read again at every start, so a
-- kill between the package and the reconciles loses nothing; the arrival waits on it.
--
-- Both are a conversation's: an erased conversation's rows go with it, and nothing is written
-- for one (`isConversationClosed`).

CREATE TABLE archive_key_era_claims (
  conversation_id    TEXT NOT NULL,
  key_id             TEXT NOT NULL,
  group_state_hash   TEXT NOT NULL,
  claimed_by_user_id TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  PRIMARY KEY (conversation_id, key_id)
);

CREATE TABLE archive_open_owed (
  conversation_id TEXT PRIMARY KEY,
  created_at      TEXT NOT NULL
);
