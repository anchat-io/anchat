-- @target: local
--
-- THE ARCHIVE KEY LINKS THIS DEVICE KNOWS STAND ON THE SERVER
-- (`linkArchiveKeys`, `walkArchiveKeys` in
-- src/infrastructure/crypto/GroupMessageCryptoAdapter.ts).
--
-- A member of a public group that holds a newer archive key and an older one of the
-- same conversation leaves the older key on the server, sealed under the newer one,
-- so whoever holds the newest key reaches every key before it with nobody's phone
-- running. A link is one pair: `key_id` is the NEWER key it is sealed under,
-- `prev_key_id` the older key inside.
--
-- A row here is a pair this device has SEEN standing: it read a link for it from
-- the server and every check of it held, or it wrote one itself and the server took
-- it. A later pass asks the network only about pairs that are not here, so a pass
-- with nothing new costs one local read and no call.
--
-- It holds no key and no sealed bytes, and it is not a copy of the server's rows:
-- a pair missing here is asked about again, and a pair here that the server lost is
-- only a link this device does not file a second time (a reader then asks a member's
-- device for the key, as before links existed).
--
-- Erased with the conversation's keys. Kept when a membership ended and began again
-- before the erase ran: the keys are kept then too, and a link is the group's row,
-- which stays on the server when its writer leaves.

CREATE TABLE IF NOT EXISTS archive_key_links_out (
    conversation_id TEXT NOT NULL,
    key_id          TEXT NOT NULL,
    prev_key_id     TEXT NOT NULL,
    PRIMARY KEY (conversation_id, key_id, prev_key_id)
);
