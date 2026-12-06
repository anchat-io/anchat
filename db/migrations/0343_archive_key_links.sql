-- @target: server
--
-- A PUBLIC GROUP'S OLDER ARCHIVE KEYS, EACH SEALED UNDER A NEWER ONE
-- (`archivekey.link`, `archivekey.links`).
--
-- A public group's archive key is replaced when a member is removed, so the removed
-- member reads nothing written after. The keys before it stay needed: they open the
-- history. A member admitted later is handed the newest key, and until now could get
-- an older one only from another member's device, when that device next ran. Here a
-- member that holds a newer key and an older key of one conversation leaves a LINK:
-- the older key sealed under the newer one. Whoever holds the newest key walks back,
-- link by link, to every key before it with nobody online. A removed member holds
-- only older keys, and no link is sealed under a key it holds.
--
-- The server cannot open a link (it holds no archive key) and cannot forge one: the
-- reader checks the key inside against `prev_key_id`, which is its hash, and a
-- signature inside the sealed bytes. `sealed` is one fixed size (652 base64
-- characters), so a row's length says nothing. No clock and no device column: a row
-- is not an activity record.
--
-- EACH MEMBER FILES ITS OWN ROW FOR A PAIR OF KEYS (`user_id` is part of what makes a
-- row one row), so nobody can take a pair with a row that does not open: another
-- member's row for the same pair stands beside it, and a reader tries each.
--
-- A LINK IS THE GROUP'S, LIKE A MESSAGE: it stays when its writer leaves the group or
-- is removed, and when the group ends it is left like the rest of the group's key
-- rows. What it must not do is keep naming an account that is gone.
--
-- `seq` IS THE ORDER THE ROWS WERE FILED IN, and what a reader pages by: "the links
-- after the last one I was served". It is declared, never the table's hidden row
-- number, which a compaction of the database may renumber. It says which row came
-- first and nothing about when. A new row always takes a number above every row that
-- stands, so a reader's place is never behind a row it has not seen — which holds
-- because the highest row is never deleted (the trigger below).
CREATE TABLE IF NOT EXISTS archive_key_links (
    seq             INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL,   -- a group, or one of its rooms
    key_id          TEXT NOT NULL,   -- the NEWER key: the one the row is sealed under
    prev_key_id     TEXT NOT NULL,   -- the older key inside
    user_id         TEXT NOT NULL,   -- the member that filed it; '' once that account is gone
    sealed          TEXT NOT NULL,
    UNIQUE (conversation_id, key_id, prev_key_id, user_id),
    CHECK (key_id != prev_key_id)
);

-- One account's rows, in one conversation (how many it holds there) and across all of
-- them (the trigger below).
CREATE INDEX IF NOT EXISTS idx_archive_key_links_user ON archive_key_links (user_id, conversation_id);

-- The account's last device credential is deleted: the account is gone, or holds no
-- device any more. Its links stay and stop naming it.
--
-- Two gone writers of one pair would be two rows under the empty writer, and one row
-- is all a reader needs from writers nobody can ask again. The one filed LATER stays,
-- whichever account went first: the first statement drops this account's row where a
-- later nameless row stands already, the second renames the rest and replaces an
-- earlier nameless row. So the row deleted is always the earlier of two, the highest
-- `seq` in the table is never deleted, and no number is ever given out twice.
-- (The second statement starts on the first one's last line: the tools that split
-- this file take a `;` at the end of a line for the end of the whole statement.)
CREATE TRIGGER IF NOT EXISTS archive_key_links_writer_gone
AFTER DELETE ON device_credentials
WHEN NOT EXISTS (SELECT 1 FROM device_credentials WHERE user_id = OLD.user_id)
BEGIN
  DELETE FROM archive_key_links
   WHERE user_id = OLD.user_id
     AND EXISTS (SELECT 1 FROM archive_key_links later
                  WHERE later.conversation_id = archive_key_links.conversation_id
                    AND later.key_id = archive_key_links.key_id
                    AND later.prev_key_id = archive_key_links.prev_key_id
                    AND later.user_id = ''
                    AND later.seq > archive_key_links.seq); UPDATE OR REPLACE archive_key_links
     SET user_id = '' WHERE user_id = OLD.user_id; END;
