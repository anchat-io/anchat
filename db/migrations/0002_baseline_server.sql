-- @target: server
--
-- THE SERVER SCHEMA, WHOLE (before the production
-- namespace, every migration after the 22/10 baselines squashed into new ones,
-- as commit 497beb69 did on 22/10).
--
-- Generated from the end state of migrations 0002-0337 (db/schema.server.sql
-- as of commit 3aa5a4f2, the replay scripts/db-schema-snapshot.mjs runs, on top
-- of the gateway's own tables) and proven equal to it: replaying the old files
-- and running this one give the same sqlite_master, object for object (type,
-- name, tbl_name, sql). tests/specs/baseline-equals-chain.test.ts freezes that
-- result (tests/fixtures/baseline-chain-0337.json, computed from the old chain).
--
-- CREATE statements only, so the runner may apply it in several transactions,
-- each statement with IF NOT EXISTS (serverless/migrate/migrator.go,
-- migrationChunks). The chain's two seeds are therefore not here: the rows
-- every namespace must hold (app_min_builds, trial_offer) are
-- 0338_seed_namespace_config.sql. Every other data statement of the chain was
-- a table-rebuild copy, a backfill of rows a fresh namespace cannot hold yet,
-- or a purge of state from before a change, and is dropped: one line per file
-- in db/migrations/README.md ("The 30/11 squash: data statements").
--
-- Server-only. A namespace that applied the old chain (the development namespace) has
-- versions 2 and 123-337 recorded and the runner applies by set difference,
-- so it skips this file; db-migrate-preflight accepts it, the name of 0002
-- being unchanged. A namespace that stopped short of 0337 is refused by name
-- (NAMESPACE_BEHIND_BASELINE, serverless/migrate/migrator.go).
--
-- Edit nothing here. A schema change is a NEW migration after this one.

CREATE TABLE abuse_reports (
    report_id               TEXT PRIMARY KEY,
    target_kind             TEXT NOT NULL CHECK (target_kind IN ('user', 'group')),
    target_conversation_id  TEXT,
    sealed_file_id          TEXT NOT NULL UNIQUE,
    sealed_bytes            INTEGER NOT NULL,
    reporter_commit         TEXT NOT NULL CHECK (length(reporter_commit) = 64),
    created_at              INTEGER NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
    closed_at               INTEGER,
    action_note             TEXT,
    replied                 INTEGER NOT NULL DEFAULT 0 CHECK (replied IN (0, 1)),
    reminded_at             INTEGER,
    CHECK ((target_kind = 'group') = (target_conversation_id IS NOT NULL)),
    CHECK ((status = 'open') = (closed_at IS NULL))
);

CREATE TABLE account_identities (
    user_id             TEXT    PRIMARY KEY,
    -- Ed25519, base64. Derived on a domain-separated path from the account
    -- seed (§4.1/F10) so it shares no material or signing oracle with the
    -- on-chain wallet key.
    account_public_key  TEXT    NOT NULL,
    succession_version  INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT    NOT NULL,
    updated_at          TEXT    NOT NULL
);

CREATE TABLE account_records (
    user_id     TEXT    NOT NULL,
    record_id   TEXT    NOT NULL,     -- 32 lowercase hex: an HMAC, never a readable key
    version     INTEGER NOT NULL,     -- 1 at creation, +1 per accepted put
    blob        TEXT    NOT NULL,     -- standard base64 of the sealed record
    updated_min INTEGER NOT NULL,
    PRIMARY KEY (user_id, record_id)
);

CREATE TABLE account_suspension_actions (
    action_id    TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('suspend', 'lift')),
    reason       TEXT,
    until        INTEGER,
    report_id    TEXT,
    note         TEXT NOT NULL,
    created_at   INTEGER NOT NULL
);

CREATE TABLE account_suspensions (
    user_id       TEXT PRIMARY KEY,
    reason        TEXT NOT NULL CHECK (reason IN ('spam', 'impersonation', 'asks_for_words', 'scam', 'harassment', 'illegal', 'other')),
    note          TEXT NOT NULL,
    report_id     TEXT,
    suspended_at  INTEGER NOT NULL,
    until         INTEGER,
    lifted_at     INTEGER,
    lift_note     TEXT,
    notice_id     TEXT NOT NULL,
    seq           INTEGER NOT NULL
);

CREATE TABLE app_min_builds (
    platform   TEXT PRIMARY KEY CHECK (platform IN ('ios', 'android')),
    min_build  INTEGER NOT NULL CHECK (min_build >= 0),
    updated_at TEXT NOT NULL
);

CREATE TABLE archive_key_shares (
    conversation_id     TEXT    NOT NULL,
    -- The sender's own identifier for this envelope. Opaque to the server, and
    -- what makes two envelopes to one device two rows instead of one.
    share_id            TEXT    NOT NULL,
    -- Base64 SHA-256 of the key material. The recipient verifies the bytes it
    -- opens hash to this, so a share filed under the wrong id is caught there
    -- rather than trusted — the v1 re-binding bug, closed.
    key_id              TEXT    NOT NULL,
    -- The roster device id (§4.2), never user_devices: a key is wrapped into
    -- one device's pairwise session, and two devices of one member hold
    -- different ciphertext.
    recipient_device_id TEXT    NOT NULL,
    sender_user_id      TEXT    NOT NULL,
    sealed_share        TEXT    NOT NULL,
    created_at          INTEGER NOT NULL, sender_device_id TEXT,
    PRIMARY KEY (conversation_id, recipient_device_id, share_id)
);

CREATE TABLE archive_key_wants (
    conversation_id     TEXT    NOT NULL,
    key_id              TEXT    NOT NULL,
    requester_device_id TEXT    NOT NULL,
    requester_user_id   TEXT    NOT NULL,
    created_at          INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, key_id, requester_device_id)
);

CREATE TABLE archive_want_wake (
    user_id   TEXT    NOT NULL PRIMARY KEY,
    -- When the commit that woke it ran (ms, the function's clock).
    woken_at  INTEGER NOT NULL
);

CREATE TABLE attachment_claims (
    attachment_id    TEXT NOT NULL PRIMARY KEY,
    message_id       TEXT NOT NULL,
    conversation_id  TEXT NOT NULL
);

CREATE TABLE attachment_files (
    file_id           TEXT NOT NULL PRIMARY KEY,
    attachment_id TEXT NOT NULL,
    message_id    TEXT NOT NULL,
    -- 'file' or 'thumbnail'
    role          TEXT NOT NULL CHECK (role IN ('file', 'thumbnail'))
);

CREATE TABLE attachment_reservations (
  attachment_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  sealed_bytes INTEGER NOT NULL CHECK (sealed_bytes > 0),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE avatar_files (
    cid   TEXT NOT NULL,
    owner TEXT NOT NULL, size_bytes INTEGER, charged_to TEXT,
    PRIMARY KEY (cid, owner)
);

CREATE TABLE commit_marks (
    key   TEXT NOT NULL,   -- the write's record key
    name  TEXT NOT NULL,   -- the set within the write
    ref   TEXT NOT NULL,   -- the conversation id
    topic TEXT NOT NULL,   -- 'conversation/' || ref
    PRIMARY KEY (key, name, ref)
);

CREATE TABLE conversation_participants (
    participant_id          TEXT PRIMARY KEY,
    conversation_id         TEXT NOT NULL,
    user_id                 TEXT NOT NULL,
    role                    TEXT NOT NULL DEFAULT 'MEMBER',
    acceptance_status       TEXT DEFAULT 'ACCEPTED',
    joined_at               TEXT NOT NULL,
    left_at                 TEXT,
    invited_by              TEXT,
    requested_by            TEXT,
    last_read_at            TEXT,
    last_read_message_id    TEXT,
    last_seen_reaction_at   TEXT,
    last_seen_mention_at    TEXT,
    notifications_enabled   INTEGER NOT NULL DEFAULT 1,
    server_seq              INTEGER, ghost_trail_exempt INTEGER NOT NULL DEFAULT 0, join_seq INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER, ever_member INTEGER NOT NULL DEFAULT 0,
    UNIQUE (conversation_id, user_id)
);

CREATE TABLE conversation_privacy_decisions (
    conversation_id TEXT    NOT NULL,
    user_id         TEXT    NOT NULL,
    flag            TEXT    NOT NULL
                            CHECK (flag IN ('ghost_trail_exempt', 'voice_mask_exempt', 'wallet_cloak_exempt')),
    granted         INTEGER NOT NULL CHECK (granted IN (0, 1)),
    device_id       TEXT    NOT NULL,  -- the AnChat device that decided
    server_seq      INTEGER NOT NULL,  -- the decision's event on user/<uid>/feed
    PRIMARY KEY (conversation_id, user_id, flag)
);

CREATE TABLE conversation_privacy_exceptions (
  conversation_id    TEXT NOT NULL,
  user_id            TEXT NOT NULL,
  ghost_trail_exempt INTEGER NOT NULL DEFAULT 0,
  voice_mask_exempt  INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL,
  server_seq         INTEGER, wallet_cloak_exempt INTEGER NOT NULL DEFAULT 0, member_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE conversations (
    conversation_id               TEXT PRIMARY KEY,
    conversation_type             TEXT NOT NULL,
    name                          TEXT,
    description                   TEXT,
    avatar_url                    TEXT,
    avatar_encryption_key         TEXT,
    public_avatar_cid             TEXT,
    public_description            TEXT,
    created_by                    TEXT NOT NULL,
    max_participants              INTEGER,
    created_at                    TEXT NOT NULL,
    updated_at                    TEXT NOT NULL,
    last_message_at               TEXT,
    deleted_at                    TEXT,
    encryption_version            INTEGER NOT NULL DEFAULT 1,
    settings                      TEXT,
    is_public                     INTEGER NOT NULL DEFAULT 0,
    slug                          TEXT,
    join_allowed_tiers            TEXT NOT NULL DEFAULT '',
    screenshot_block_enabled INTEGER NOT NULL DEFAULT 0,
    status                        TEXT DEFAULT 'ACTIVE',
    last_seq                      INTEGER NOT NULL DEFAULT 0,
    client_status                 TEXT NOT NULL DEFAULT 'SYNCED',
    client_unread_count           INTEGER NOT NULL DEFAULT 0,
    server_seq                    INTEGER
, member_list_hidden INTEGER NOT NULL DEFAULT 0, background_id TEXT, crypto_model TEXT NOT NULL DEFAULT 'sender-keys');

CREATE TABLE crypto_quotes (
    quote_id           TEXT    PRIMARY KEY,           -- UUIDv4, minted by the quote function
    user_id            TEXT    NOT NULL,
    payer_address      TEXT    NOT NULL,              -- the account's Solana identity at quote time
    recipient          TEXT    NOT NULL,              -- the receiving address at quote time (CRYPTO_TREASURY_WALLET)
    tier               TEXT    NOT NULL CHECK (tier IN ('PREMIUM', 'VIP')),
    period             TEXT    NOT NULL CHECK (period IN ('1mo', '6mo', '1yr')),
    currency           TEXT    NOT NULL CHECK (currency IN ('USDC', 'SOL', 'ANCHAT')),
    mint               TEXT    NOT NULL,              -- the SPL mint, or 'SOL' for the chain's coin
    amount_base_units  TEXT    NOT NULL,              -- exactly what must arrive (decimal string)
    usd_price          INTEGER NOT NULL,              -- the plan's list price, whole dollars
    token_usd_price    TEXT,                          -- the live price used (SOL, ANCHAT); NULL for USDC
    created_at         INTEGER NOT NULL,
    valid_until        INTEGER NOT NULL,              -- created_at + 10 min: the last moment a payment may be made
    status             TEXT    NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PAID', 'REFUSED')),
    tx_signature       TEXT,
    refusal            TEXT,
    settled_at         INTEGER
);

CREATE TABLE deposits (
    mailbox_id    TEXT    NOT NULL,
    seq           INTEGER NOT NULL,
    deposit_id    TEXT    NOT NULL,              -- 32 lowercase hex, the sender's per-deposit key
    blob          TEXT    NOT NULL,              -- standard base64 of the deposit
    size_class    INTEGER NOT NULL,              -- k
    deposited_min INTEGER NOT NULL, door_kind TEXT NOT NULL DEFAULT 'contact'
    CHECK (door_kind IN ('contact', 'intro', 'qr')), refund TEXT,
    PRIMARY KEY (mailbox_id, seq)
);

CREATE TABLE device_credentials (
    user_id      TEXT NOT NULL,
    device_id    TEXT NOT NULL,
    ed25519_pub  TEXT NOT NULL,  -- signing
    x25519_pub   TEXT NOT NULL,  -- Diffie-Hellman
    mlkem_pub    TEXT NOT NULL,  -- ML-KEM-768 encapsulation, 1184 bytes raw
    account_sig  TEXT NOT NULL,  -- I_acct over the canonical credential (§4.1)
    created_at   TEXT NOT NULL,
    expires_at   TEXT NOT NULL, device_name TEXT, registered_at_ms INTEGER NOT NULL DEFAULT 0, suite INTEGER NOT NULL DEFAULT 0, delivery_x25519_pub TEXT NOT NULL DEFAULT '', delivery_mlkem_pub  TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE device_join_request_log (
    user_id          TEXT    NOT NULL,
    device_id        TEXT    NOT NULL,
    requested_at_ms  INTEGER NOT NULL,
    PRIMARY KEY (user_id, requested_at_ms, device_id)
);

CREATE TABLE "device_join_requests" (
    user_id        TEXT    NOT NULL,
    device_id      TEXT    NOT NULL,
    credential     TEXT    NOT NULL,  -- base64 encodeCredential wire bytes (with account_sig)
    request_sig    TEXT    NOT NULL,  -- I_dev over anchat-join-request-v3
    platform       TEXT    NOT NULL,
    display_name   TEXT    NOT NULL,
    commit_value   TEXT    NOT NULL,  -- base64, 32 bytes
    nonce_a        TEXT,              -- base64, 32 bytes; NULL until challenged
    nonce_d        TEXT,              -- base64, 32 bytes; NULL until revealed
    status         TEXT    NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'withdrawn')),
    created_at     TEXT    NOT NULL,
    expires_at_ms  INTEGER NOT NULL,
    answered_at    TEXT,
    session_subject TEXT NOT NULL DEFAULT '',
    session_device_id TEXT NOT NULL DEFAULT '',
    session_device_pending INTEGER NOT NULL DEFAULT 0 CHECK (session_device_pending IN (0, 1)),
    binding_sig TEXT NOT NULL DEFAULT '',
    session_key_sig TEXT NOT NULL DEFAULT '',
    session_key_jwk TEXT NOT NULL DEFAULT '', delivery_x25519_pub TEXT NOT NULL DEFAULT '', delivery_mlkem_pub  TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE device_mail (
    mail_id              TEXT PRIMARY KEY,
    recipient_user_id    TEXT NOT NULL,
    recipient_device_id  TEXT NOT NULL,
    sender_user_id       TEXT NOT NULL,
    sender_device_id     TEXT NOT NULL,
    kind                 TEXT NOT NULL,
    envelope             TEXT NOT NULL,
    created_at           INTEGER NOT NULL
);

CREATE TABLE device_rosters (
    user_id         TEXT    NOT NULL,
    roster_version  INTEGER NOT NULL,
    roster_blob     TEXT    NOT NULL,  -- canonical serialization, opaque here
    account_sig     TEXT    NOT NULL,  -- I_acct over the canonical roster (§4.1)
    created_at      TEXT    NOT NULL, cosig TEXT,
    PRIMARY KEY (user_id, roster_version)
);

CREATE TABLE device_session_bindings (
    user_id           TEXT NOT NULL,
    device_id         TEXT NOT NULL,  -- AnChat device (key-set) id
    session_device_id TEXT NOT NULL,  -- the gateway's `did`: the session's hardware key
    bound_at          TEXT NOT NULL,
    session_ended_at  TEXT, binding_sig TEXT NOT NULL DEFAULT '', session_key_sig TEXT NOT NULL DEFAULT '', session_key_jwk TEXT NOT NULL DEFAULT '',           -- the gateway revoked it, for a removed device
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE directory_records (
    user_id     TEXT    NOT NULL,
    form        TEXT    NOT NULL CHECK (form IN ('username', 'code')),
    blob        TEXT    NOT NULL,              -- standard base64 of 2048 bytes
    updated_min INTEGER NOT NULL, tag TEXT, door_min INTEGER,
    PRIMARY KEY (user_id, form)
);

CREATE TABLE event_seq (
    topic    TEXT PRIMARY KEY,
    next_seq INTEGER NOT NULL DEFAULT 0
, pruned_through INTEGER NOT NULL DEFAULT 0);

CREATE TABLE events (
    topic            TEXT NOT NULL,
    seq              INTEGER NOT NULL,
    type             TEXT NOT NULL,
    data             TEXT,
    server_timestamp INTEGER NOT NULL,
    PRIMARY KEY (topic, seq)
);

CREATE TABLE fanout_owed (
    -- The change: the record key of its client write (idempotency_log.key),
    -- or the key a change with no record of its own names (the groups of a
    -- vanish).
    change_key  TEXT    NOT NULL,
    -- The parts of one change — the groups of a vanish, each committed on its
    -- own — each owe a copy to the same topic. '' for a change of one part.
    part        TEXT    NOT NULL,
    topic       TEXT    NOT NULL,
    -- event: a copy staged by the commit that owes it, appended there to the
    -- events of the topic and left as its wake — no event row outlives its
    -- commit. wake: a wake for an event the own commit of the change appended
    -- to the topic, at the seq of the topic when sent. publish: the data
    -- published to the topic as is (a push trigger). A wake and a publish go
    -- once at most. job: work outside the database the change owes (an unpin
    -- on the storage network), run until it succeeds, safe to repeat:
    -- event_type names it (oramahost/jobs.go).
    kind        TEXT    NOT NULL CHECK (kind IN ('event', 'wake', 'publish', 'job')),
    event_type  TEXT    NOT NULL,
    -- The copy exactly as appended (one carrying the home seq of the change
    -- has it already); '' once it is a wake. The ids of the wake.
    data        TEXT    NOT NULL,
    ids         TEXT    NOT NULL,
    armed_at    INTEGER NOT NULL,
    -- How often the sweep failed to send for the change, and the time before which
    -- it does not try again: backed off, so a change that keeps failing (a
    -- storage outage, an unpin refused) never holds the others back.
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (change_key, part, topic)
);

CREATE TABLE file_claims (
    file_id           TEXT    PRIMARY KEY,
    user_id       TEXT    NOT NULL,   -- the uploader
    attachment_id TEXT    NOT NULL UNIQUE,
    size_bytes    INTEGER NOT NULL,
    claimed_min   INTEGER NOT NULL,
    expires_min   INTEGER NOT NULL,   -- the uploader's tier retention from the claim
    released_min  INTEGER             -- NULL until the uploader releases it
);

CREATE TABLE gift_codes (
    code_hash        TEXT PRIMARY KEY,
    tier             TEXT NOT NULL CHECK (tier IN ('PREMIUM', 'VIP')),
    period           TEXT NOT NULL CHECK (period IN ('1mo', '6mo', '1yr')),
    max_redemptions  INTEGER NOT NULL CHECK (max_redemptions >= 1),
    redeemed_count   INTEGER NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0),
    expires_at       INTEGER NOT NULL,
    revoked_at       INTEGER,
    note             TEXT,
    created_at       INTEGER NOT NULL
);

CREATE TABLE gift_redemptions (
    code_hash    TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    redeemed_at  INTEGER NOT NULL,
    PRIMARY KEY (code_hash, user_id)
);

CREATE TABLE group_bans (
    conversation_id TEXT    NOT NULL,
    user_id         TEXT    NOT NULL,
    banned_by       TEXT    NOT NULL,
    banned_at       INTEGER NOT NULL,
    server_seq      INTEGER,
    PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE "group_blocks" (
    user_id         TEXT    NOT NULL,
    conversation_id TEXT    NOT NULL,
    blocked_at      TEXT    NOT NULL,
    server_seq      INTEGER NOT NULL,
    name            TEXT,
    PRIMARY KEY (user_id, conversation_id)
);

CREATE TABLE group_call_seats (
    call_id     TEXT NOT NULL,
    seat_id     TEXT NOT NULL,                -- 32 hex, random
    secret_hash TEXT NOT NULL,                -- 64 hex: SHA-256 of the 32-byte seat secret
    bound_cap   TEXT,                         -- the joining socket's cap id; NULL while ringing
    join_seq    INTEGER NOT NULL DEFAULT 0,
    state       TEXT NOT NULL CHECK (state IN ('ringing', 'joined', 'gone')),
    left_reason TEXT CHECK (left_reason IN ('LEFT', 'DECLINED', 'MISSED', 'SILENT', 'ENDED')),
    invited_s   INTEGER NOT NULL,
    last_beat_s INTEGER,
    PRIMARY KEY (call_id, seat_id)
);

CREATE TABLE group_calls (
    call_id    TEXT PRIMARY KEY,              -- 32 hex, random, drawn by the adder
    origin_tag TEXT NOT NULL UNIQUE,          -- 64 hex
    media      TEXT NOT NULL CHECK (media IN ('AUDIO', 'VIDEO')),
    started_s  INTEGER NOT NULL,
    ended_s    INTEGER,
    end_reason TEXT CHECK (end_reason IN ('EMPTY', 'UNANSWERED', 'SWEPT')),
    version    INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE group_index (
  index_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  blob TEXT NOT NULL,
  mark TEXT NOT NULL,
  at_day INTEGER NOT NULL,
  PRIMARY KEY (index_id, entry_id)
);

CREATE TABLE group_index_pins (
  index_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  index_sign_pub TEXT NOT NULL,
  created_day INTEGER NOT NULL
);

CREATE TABLE group_index_puts (
  user_id TEXT NOT NULL,
  day INTEGER NOT NULL,
  puts INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE group_log_boxes (
  log_id TEXT NOT NULL,
  set_gen INTEGER NOT NULL,
  box_id TEXT NOT NULL,
  blob TEXT NOT NULL,
  size INTEGER NOT NULL,
  at_day INTEGER NOT NULL,
  PRIMARY KEY (log_id, box_id)
);

CREATE TABLE "group_log_counters" (
  log_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('owner_min', 'owner_day', 'root_day', 'admin_day', 'full_day', 'owner_bytes_day')),
  period INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (log_id, kind, period)
);

CREATE TABLE group_log_entries (
  log_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  clear TEXT NOT NULL,
  sealed TEXT,
  removal_sealed TEXT,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  sealed_hash TEXT NOT NULL,
  removal_hash TEXT NOT NULL,
  token_pub TEXT,
  sig_token TEXT,
  receipt TEXT NOT NULL,
  size INTEGER NOT NULL,
  clear_size INTEGER NOT NULL,
  has_removal INTEGER NOT NULL,
  is_rekey INTEGER NOT NULL,
  is_root INTEGER NOT NULL,
  is_keychain INTEGER NOT NULL,
  whole INTEGER NOT NULL DEFAULT 1,
  at_day INTEGER NOT NULL, is_owner_change INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (log_id, rev)
);

CREATE TABLE group_log_issued (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  key_day INTEGER NOT NULL,
  label TEXT NOT NULL CHECK (label IN ('write', 'read')),
  tokens INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, key_day, label)
);

CREATE TABLE group_log_replay (
  sig_hash TEXT PRIMARY KEY,
  at_min INTEGER NOT NULL,
  mark TEXT NOT NULL
);

CREATE TABLE group_log_slots (
  log_id TEXT NOT NULL,
  token_pub TEXT NOT NULL,
  set_gen INTEGER NOT NULL,
  blob TEXT NOT NULL,
  put_count INTEGER NOT NULL,
  blob_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  at_day INTEGER NOT NULL,
  PRIMARY KEY (log_id, token_pub)
);

CREATE TABLE group_log_slots_prev (
  log_id TEXT NOT NULL,
  token_pub TEXT NOT NULL,
  set_gen INTEGER NOT NULL,
  blob TEXT NOT NULL,
  put_count INTEGER NOT NULL,
  blob_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  at_day INTEGER NOT NULL,
  PRIMARY KEY (log_id, token_pub)
);

CREATE TABLE group_log_spent (
  token_hash TEXT PRIMARY KEY,
  day INTEGER NOT NULL
);

CREATE TABLE group_log_tokens (
  log_id TEXT NOT NULL,
  token_pub TEXT NOT NULL,
  set_gen INTEGER NOT NULL,
  PRIMARY KEY (log_id, token_pub)
);

CREATE TABLE group_logs (
  log_id TEXT PRIMARY KEY,
  genesis_clear TEXT NOT NULL,
  genesis_hash TEXT NOT NULL,
  owner_pub TEXT NOT NULL,
  owner_gen INTEGER NOT NULL,
  admin_pub TEXT NOT NULL,
  admin_gen INTEGER NOT NULL,
  tail_rev INTEGER NOT NULL,
  tail_hash TEXT NOT NULL,
  set_gen INTEGER NOT NULL,
  oldest_rev INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'live' CHECK (state IN ('live', 'deleted', 'moved')),
  final_day INTEGER,
  commit_mark TEXT NOT NULL,
  last_seen_day INTEGER NOT NULL,
  created_day INTEGER NOT NULL
);

CREATE TABLE group_rooms (
    room_id          TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL UNIQUE,
    parent_group_id  TEXT NOT NULL,
    name             TEXT NOT NULL,
    description      TEXT,
    emoji            TEXT,
    is_default       INTEGER NOT NULL DEFAULT 0,
    sort_order       INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    client_status    TEXT NOT NULL DEFAULT 'SYNCED',
    server_seq       INTEGER
);

CREATE TABLE group_state_links (
    conversation_id  TEXT    NOT NULL,
    seq              INTEGER NOT NULL,
    link_blob        TEXT    NOT NULL,
    -- Whose `I_acct` signed this link. A verifier needs to know which account
    -- key to check against, and it must be a member of the state the link
    -- records (enforced by the client, which is the only party that can see
    -- the membership).
    author_user_id   TEXT    NOT NULL,
    author_sig       TEXT    NOT NULL,
    created_at       TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, seq)
);

CREATE TABLE group_takedowns (
    takedown_id      TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL,
    slug             TEXT,
    reason           TEXT NOT NULL CHECK (reason IN ('terms', 'illegal', 'spam', 'impersonation', 'other')),
    member_count     INTEGER NOT NULL,
    created_at       INTEGER NOT NULL
);

CREATE TABLE held_names (
    name        TEXT PRIMARY KEY,
    reason      TEXT NOT NULL CHECK (reason IN ('takedown', 'operator')),
    note        TEXT,
    created_at  INTEGER NOT NULL
);

CREATE TABLE held_patterns (
    pattern     TEXT PRIMARY KEY CHECK (length(pattern) BETWEEN 3 AND 20 AND pattern NOT GLOB '*[^a-z0-9]*'),
    note        TEXT,
    created_at  INTEGER NOT NULL
);

CREATE TABLE idempotency_log (
    -- `<op>:<hex sha256 of the length-prefixed caller and request key>`
    -- (oramahost/clientwrite.go): no request key spells the key of another.
    key            TEXT    PRIMARY KEY,
    op             TEXT    NOT NULL,
    request_digest TEXT    NOT NULL,
    applied        INTEGER NOT NULL CHECK (applied IN (0, 1)),
    server_seq     INTEGER,
    answer         TEXT    NOT NULL,
    created_at     INTEGER NOT NULL
);

CREATE TABLE "intro_issued" (
    user_id   TEXT    NOT NULL,
    device_id TEXT    NOT NULL,                  -- the AnChat device that took them
    day       INTEGER NOT NULL,                  -- UTC day number (unix_min / 1440)
    purpose   TEXT    NOT NULL CHECK (purpose IN ('intro', 'lookup', 'link', 'verify')),
    tokens    INTEGER NOT NULL,
    PRIMARY KEY (user_id, device_id, day, purpose)
);

CREATE TABLE intro_keys (
    key_epoch     INTEGER PRIMARY KEY,           -- YYYYMM
    public_key    TEXT    NOT NULL,              -- base64, 32 bytes
    published_min INTEGER NOT NULL
);

CREATE TABLE intro_spent (
    token_hash      TEXT    PRIMARY KEY,         -- hex SHA-256 of the token input
    key_epoch       INTEGER NOT NULL,
    door_id         TEXT    NOT NULL,            -- the intro door (one recipient account)
    uses            INTEGER NOT NULL,
    first_spent_min INTEGER NOT NULL
);

CREATE TABLE link_rendezvous (
    rv_id         TEXT    PRIMARY KEY,           -- hex, 16 bytes
    auth_hash     TEXT    NOT NULL,              -- hex SHA-256(relay_auth)
    token_hash    TEXT    NOT NULL UNIQUE,       -- the link token's spend record
    key_epoch     INTEGER NOT NULL,              -- YYYYMM of that token
    expires_at_ms INTEGER NOT NULL,
    gets          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE link_slots (
    rv_id     TEXT    NOT NULL,
    slot      INTEGER NOT NULL CHECK (slot BETWEEN 1 AND 5),
    blob      TEXT    NOT NULL,                  -- base64 of 4096 bytes, or '' once erased
    blob_hash TEXT    NOT NULL,                  -- hex SHA-256 of the 4096 bytes, kept on erasure
    PRIMARY KEY (rv_id, slot)
);

CREATE TABLE lookup_spent (
    token_hash    TEXT    PRIMARY KEY,         -- hex SHA-256 of the token input
    key_epoch     INTEGER NOT NULL,            -- YYYYMM
    evaluated_min INTEGER NOT NULL,
    finds         INTEGER NOT NULL             -- 0 or 1
);

CREATE TABLE mailbox_door_stored (
    mailbox_id TEXT    NOT NULL,
    door_tag   TEXT    NOT NULL,
    stored     INTEGER NOT NULL,
    classes    INTEGER NOT NULL,
    PRIMARY KEY (mailbox_id, door_tag)
);

CREATE TABLE "mailbox_doors" (
    door_id          TEXT    PRIMARY KEY,        -- 32 lowercase hex, random; the capability's resource "d1.<door_id>"
    user_id          TEXT    NOT NULL,           -- the RECIPIENT account that issued it
    kind             TEXT    NOT NULL CHECK (kind IN ('contact', 'intro', 'qr')),
    issued_by_device TEXT    NOT NULL,
    cap_id           TEXT    NOT NULL UNIQUE,    -- Orama's 32-hex capability id
    issued_min       INTEGER NOT NULL,
    expires_min      INTEGER NOT NULL,
    revoked_min      INTEGER,                    -- NULL while open
    shows_presence   INTEGER NOT NULL DEFAULT 1 CHECK (shows_presence IN (0, 1)),
    vanished         INTEGER NOT NULL DEFAULT 0 CHECK (vanished IN (0, 1))
, rings     INTEGER NOT NULL DEFAULT 0 CHECK (rings IN (0, 1)));

CREATE TABLE mailbox_rings (
    mailbox_id TEXT    NOT NULL,
    seq        INTEGER NOT NULL,
    rung_min   INTEGER NOT NULL,  -- the minute the push was claimed (unix ms / 60 000)
    PRIMARY KEY (mailbox_id, seq)
);

CREATE TABLE mailbox_seq (
    mailbox_id   TEXT    PRIMARY KEY,
    next_seq     INTEGER NOT NULL DEFAULT 1,
    pruned_below INTEGER NOT NULL DEFAULT 1      -- every seq below it that was not acked was pruned
, pushed_seq INTEGER NOT NULL DEFAULT 0, audible_push_min INTEGER, relay_hour INTEGER NOT NULL DEFAULT 0, relay_count INTEGER NOT NULL DEFAULT 0);

CREATE TABLE mailboxes (
    mailbox_id    TEXT    PRIMARY KEY,          -- 32 lowercase hex, random
    user_id       TEXT    NOT NULL,             -- the owner account (account plane)
    device_id     TEXT    NOT NULL,
    push_topic_id TEXT    NOT NULL DEFAULT '',  -- W3 (Orama feat-265)
    created_min   INTEGER NOT NULL
, peek_pub TEXT, push_provider TEXT NOT NULL DEFAULT ''
    CHECK (push_provider IN ('', 'apns', 'fcm', 'ntfy')), voip_topic_id TEXT NOT NULL DEFAULT '', push_tag      TEXT NOT NULL DEFAULT '', rings_off     INTEGER NOT NULL DEFAULT 0 CHECK (rings_off IN (0, 1)), filling INTEGER NOT NULL DEFAULT 0 CHECK (filling IN (0, 1)));

CREATE TABLE message_attachments (
    attachment_id       TEXT PRIMARY KEY,
    message_id          TEXT NOT NULL,
    attachment_type     TEXT NOT NULL,
    file_name           TEXT,
    encrypted_file_url  TEXT,
    encryption_key      TEXT,
    file_size           INTEGER,
    mime_type           TEXT,
    thumbnail_url       TEXT,
    metadata            TEXT,
    uploaded_at         TEXT,
    file_hash           TEXT,
    -- Client-only columns (not synced from server). The repo at
    -- src/data/repositories/AttachmentRepository.ts depends on these for
    -- the local upload/download lifecycle. The server side never writes
    -- them; the server's pin lifecycle has its own columns (cid,
    -- pinned_at, unpinned_at). Without these
    -- columns the local INSERT on attachment send crashes with "no
    -- column named client_local_path", which silently drops ALL
    -- attachment messages while the IPFS upload + server message-create
    -- both succeed (resulting in messages with no attachment UI).
    client_local_path      TEXT,
    client_upload_status   TEXT NOT NULL DEFAULT 'PENDING'
                              CHECK(client_upload_status IN
                                ('PENDING','UPLOADING','UPLOADED',
                                 'DOWNLOADED','FAILED')),
    client_upload_progress INTEGER
, file_id TEXT, pinned_at INTEGER, unpinned_at INTEGER, clearing_key TEXT, thumbnail_file_id TEXT, unpin_failures INTEGER NOT NULL DEFAULT 0, thumbnail_unpinned_at INTEGER, thumbnail_size INTEGER);

CREATE TABLE message_pins (
  pin_id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  pinned_by       TEXT NOT NULL,
  pinned_at       TEXT NOT NULL,
  server_seq      INTEGER,
  UNIQUE(conversation_id, message_id)
);

CREATE TABLE message_reactions (
    reaction_id      TEXT PRIMARY KEY,
    message_id       TEXT NOT NULL,
    user_id          TEXT NOT NULL,
    emoji            TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    client_status    TEXT NOT NULL DEFAULT 'SYNCED',
    server_seq       INTEGER,
    server_timestamp INTEGER, removed INTEGER NOT NULL DEFAULT 0,
    -- One reaction per (message, user). Changing emoji is an UPSERT that
    -- replaces the emoji on the existing row — categorical state, not a
    -- log. Mirrors the cursor pattern used for READ receipts (one
    -- canonical row per user-X, last-write-wins).
    UNIQUE (message_id, user_id)
);

CREATE TABLE message_receipts (
    receipt_id        TEXT PRIMARY KEY,
    message_id        TEXT NOT NULL,
    conversation_id   TEXT NOT NULL,
    user_id           TEXT NOT NULL,
    status            TEXT NOT NULL,
    timestamp         TEXT NOT NULL,
    server_seq        INTEGER,
    server_timestamp  INTEGER,
    UNIQUE (message_id, user_id, status)
);

CREATE TABLE messages (
    message_id                TEXT PRIMARY KEY,
    conversation_id           TEXT NOT NULL,
    sender_id                 TEXT NOT NULL,
    encrypted_content         TEXT NOT NULL,
    content_type              TEXT NOT NULL DEFAULT 'TEXT',
    content_hash              TEXT,
    reply_to_message_id       TEXT,
    is_forwarded              INTEGER NOT NULL DEFAULT 0,
    forwarded_from_message_id TEXT,
    is_edited                 INTEGER NOT NULL DEFAULT 0,
    metadata                  TEXT,
    encryption_version        INTEGER NOT NULL DEFAULT 1,
    sent_at                   TEXT NOT NULL,
    edited_at                 TEXT,
    deleted_at                TEXT,
    server_seq                INTEGER,
    server_timestamp          INTEGER,
    client_status             TEXT NOT NULL DEFAULT 'SENT',
    client_failed_reason      TEXT
, created_seq INTEGER, version_id TEXT NOT NULL DEFAULT '', owed_written INTEGER NOT NULL DEFAULT 0, sealed_by_device_id TEXT, created_ms INTEGER);

CREATE TABLE "pair_budgets" (
    budget_id      INTEGER PRIMARY KEY,
    kind           TEXT    NOT NULL CHECK (kind = 'prekey'),
    actor_user_id  TEXT    NOT NULL,
    target_user_id TEXT    NOT NULL,
    target_part    TEXT    NOT NULL DEFAULT '',
    spent_at       INTEGER NOT NULL  -- unix milliseconds, the host's clock (oh.NowMillis)
);

CREATE TABLE payment_intents (
    reference            TEXT PRIMARY KEY,            -- Solana Pay reference pubkey (unique per quote)
    user_id              TEXT NOT NULL,               -- account to credit
    tier                 TEXT NOT NULL,               -- PREMIUM | VIP
    period               TEXT NOT NULL,               -- 1mo | 6mo | 1yr
    currency             TEXT NOT NULL,               -- USDC | ANCHAT
    mint                 TEXT NOT NULL,               -- SPL mint paid to
    expected_base_units  TEXT NOT NULL,               -- amount expected (string, base units)
    status               TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | REDEEMED | EXPIRED
    redeemed_tx          TEXT,                        -- the settling tx signature (when REDEEMED)
    created_at           TEXT NOT NULL,               -- ISO; bounds the reconciler scan window
    updated_at           TEXT NOT NULL
);

CREATE TABLE pending_recoveries (
    user_id           TEXT    PRIMARY KEY,
    roster_version    INTEGER NOT NULL,
    roster_blob       TEXT    NOT NULL,
    account_sig       TEXT    NOT NULL,
    cosig             TEXT    NOT NULL,
    credential        TEXT    NOT NULL,
    device_id         TEXT    NOT NULL,
    pending_hash      TEXT    NOT NULL,
    requested_at_ms   INTEGER NOT NULL,
    execute_after_ms  INTEGER NOT NULL,
    cancelled_at_ms   INTEGER,
    cancelled_by      TEXT,
    completed_at_ms   INTEGER
, session_subject TEXT NOT NULL DEFAULT '', session_device_id TEXT NOT NULL DEFAULT '', session_device_pending INTEGER NOT NULL DEFAULT 0
    CHECK (session_device_pending IN (0, 1)), binding_sig TEXT NOT NULL DEFAULT '', session_key_sig TEXT NOT NULL DEFAULT '', session_key_jwk TEXT NOT NULL DEFAULT '', delivery_x25519_pub TEXT NOT NULL DEFAULT '', delivery_mlkem_pub  TEXT NOT NULL DEFAULT '');

CREATE TABLE prekey_low_wake (
    user_id   TEXT    NOT NULL,
    device_id TEXT    NOT NULL,
    -- The database clock (ms) of the commit that woke it.
    woken_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE profile_escrows (
    user_id TEXT    PRIMARY KEY,
    epoch   INTEGER NOT NULL CHECK (epoch >= 1),
    suite   INTEGER NOT NULL CHECK (suite >= 1),
    sealed  TEXT    NOT NULL CHECK (length(sealed) = 2048)
);

CREATE TABLE profile_keyrings (
    user_id    TEXT    PRIMARY KEY,
    epoch      INTEGER NOT NULL CHECK (epoch >= 1),
    version    INTEGER NOT NULL CHECK (version >= 1),
    suite      INTEGER NOT NULL CHECK (suite >= 1),
    ciphertext TEXT    NOT NULL
);

CREATE TABLE profile_signer_keys (
    user_id     TEXT    PRIMARY KEY,
    device_id   TEXT    NOT NULL,
    suite       INTEGER NOT NULL,
    ed25519_pub TEXT    NOT NULL,
    x25519_pub  TEXT    NOT NULL,
    mlkem_pub   TEXT    NOT NULL
);

CREATE TABLE profiles (
    user_id   TEXT    PRIMARY KEY,
    epoch     INTEGER NOT NULL CHECK (epoch >= 1),
    version   INTEGER NOT NULL CHECK (version >= 1),
    full_blob TEXT    NOT NULL,
    card_blob TEXT    NOT NULL
);

CREATE TABLE push_log (
    message_id TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    sent_at    INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id)
);

CREATE TABLE push_quiet (
    user_id         TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    last_sound_at   INTEGER NOT NULL,
    PRIMARY KEY (user_id, conversation_id)
);

CREATE TABLE recovery_attempts (
    user_id          TEXT    PRIMARY KEY,
    failures         INTEGER NOT NULL DEFAULT 0,
    last_attempt_ms  INTEGER NOT NULL DEFAULT 0,
    last_alert_ms    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE recovery_vaults (
    user_id        TEXT PRIMARY KEY,
    recovery_pub   TEXT NOT NULL,
    vault          TEXT NOT NULL,
    nonce          TEXT NOT NULL,
    kdf_params     TEXT NOT NULL,
    verifier_hash  TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    confirmed_at   TEXT
);

CREATE TABLE report_budget (
    tag   TEXT NOT NULL,
    hour  INTEGER NOT NULL,
    n     INTEGER NOT NULL,
    PRIMARY KEY (tag, hour)
);

CREATE TABLE report_reviewers (
    user_id     TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL
);

CREATE TABLE request_push_log (
    request_key TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    sent_at     INTEGER NOT NULL,
    PRIMARY KEY (request_key, user_id)
);

CREATE TABLE reserved_name_grants (
    name_key    TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('username', 'slug')),
    user_id     TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (name_key, kind)
);

CREATE TABLE reserved_name_operators (
    user_id     TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL
);

CREATE TABLE revoked_device_keys (
    user_id      TEXT NOT NULL,
    device_id    TEXT NOT NULL,
    ed25519_pub  TEXT NOT NULL,
    x25519_pub   TEXT NOT NULL,
    mlkem_pub    TEXT NOT NULL, suite INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE revoked_devices (
    user_id     TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    revoked_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE signed_prekey_marks (
    user_id     TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    spk_id      TEXT NOT NULL,
    spk_seq     INTEGER NOT NULL CHECK (spk_seq >= 1),
    accepted_at TEXT,
    PRIMARY KEY (user_id, device_id, spk_id)
);

CREATE TABLE space_mutes (
    space_id   TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    muted      INTEGER NOT NULL CHECK (muted IN (0, 1)),
    changed_at TEXT NOT NULL,
    by_user_id TEXT NOT NULL,
    PRIMARY KEY (space_id, user_id)
);

CREATE TABLE space_participants (
    space_id         TEXT NOT NULL,
    seat_key         TEXT NOT NULL,
    user_id          TEXT NOT NULL,
    device_id        TEXT,
    joined_at        TEXT NOT NULL,
    last_seen_at     TEXT NOT NULL,
    left_at          TEXT,
    hand_raised_at   TEXT,
    hand_changed_at  TEXT,
    kicked_at        TEXT, on_stage_at TEXT, stage_changed_at TEXT, released_at TEXT, session_device_id TEXT,
    PRIMARY KEY (space_id, seat_key)
);

CREATE TABLE space_video_mutes (
    space_id   TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    muted      INTEGER NOT NULL CHECK (muted IN (0, 1)),
    changed_at TEXT NOT NULL,
    by_user_id TEXT NOT NULL,
    PRIMARY KEY (space_id, user_id)
);

CREATE TABLE spaces (
    space_id          TEXT PRIMARY KEY,
    conversation_id   TEXT NOT NULL,
    host_user_id      TEXT NOT NULL,
    host_tier         TEXT NOT NULL,
    max_participants  INTEGER,
    started_at        TEXT NOT NULL,
    ends_at           TEXT,
    ended_at          TEXT,
    end_reason        TEXT CHECK (end_reason IN ('HOST', 'ADMIN', 'TIME_LIMIT', 'EMPTY')),
    server_seq        INTEGER
);

CREATE TABLE state_decisions (
    topic      TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    entity     TEXT    NOT NULL,
    field      TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,  -- the account that decided
    device     TEXT    NOT NULL,  -- its session's device (the gateway's did)
    server_seq INTEGER NOT NULL,  -- the decision's event on `topic`
    PRIMARY KEY (topic, kind, entity, field)
);

CREATE TABLE store_cursors (
    name        TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE store_events (
    event_id     TEXT PRIMARY KEY,
    store        TEXT NOT NULL CHECK (store IN ('apple', 'google')),
    received_at  INTEGER NOT NULL,
    kind         TEXT NOT NULL,
    store_hash   TEXT,
    outcome      TEXT NOT NULL
);

CREATE TABLE store_purchase_intents (
    ref                  TEXT PRIMARY KEY CHECK (length(ref) = 36),
    user_id              TEXT NOT NULL,
    store                TEXT NOT NULL CHECK (store IN ('apple', 'google')),
    product_id           TEXT NOT NULL,
    created_at           INTEGER NOT NULL,
    expires_at           INTEGER NOT NULL,
    consumed_store_hash  TEXT
);

CREATE TABLE subscription_reminder_log (
    subscription_id TEXT NOT NULL,
    slot            TEXT NOT NULL,
    sent_at         INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, slot)
);

CREATE TABLE "subscriptions" (
    subscription_id        TEXT PRIMARY KEY,
    user_id                TEXT NOT NULL,
    tier                   TEXT NOT NULL CHECK(tier IN ('PREMIUM', 'VIP')),
    source                 TEXT NOT NULL
                              CHECK(source IN ('CRYPTO', 'APPLE', 'GOOGLE', 'ADMIN', 'TRIAL', 'GIFT')),
    starts_at              TEXT NOT NULL,
    expires_at             TEXT,
    access_until           TEXT,
    auto_renew             INTEGER CHECK(auto_renew IN (0, 1)),
    state                  TEXT NOT NULL DEFAULT 'ACTIVE'
                              CHECK(state IN ('ACTIVE', 'GRACE', 'BILLING_RETRY', 'ON_HOLD', 'PAUSED',
                                              'CANCELED', 'EXPIRED', 'REVOKED', 'PENDING')),
    revoked_at             TEXT,
    revoke_reason          TEXT CHECK(revoke_reason IN ('REFUND', 'REVOKE', 'CHARGEBACK', 'ADMIN')),
    store_id               TEXT,
    store_product_id       TEXT,
    store_period           TEXT CHECK(store_period IN ('1mo', '6mo', '1yr')),
    store_environment      TEXT CHECK(store_environment IN ('Production', 'Sandbox', 'Test')),
    store_offer            TEXT CHECK(store_offer IN ('TRIAL', 'INTRO')),
    pending_product_id     TEXT,
    pending_tier           TEXT CHECK(pending_tier IN ('PREMIUM', 'VIP')),
    linked_store_id        TEXT,
    last_verified_at       INTEGER,
    notified_state         TEXT,
    payment_tx_signature   TEXT,
    payment_token          TEXT,
    payment_amount         TEXT,
    payment_period         TEXT,
    created_at             TEXT NOT NULL,
    updated_at             TEXT NOT NULL,
    server_seq             INTEGER,
    end_announced_at       TEXT, payment_reference TEXT,
    CHECK ((source IN ('APPLE', 'GOOGLE')) = (store_id IS NOT NULL)),
    CHECK (source IN ('APPLE', 'GOOGLE') OR auto_renew IS NULL)
);

CREATE TABLE system_notice_recipients (
    notice_id  TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    PRIMARY KEY (notice_id, user_id)
);

CREATE TABLE system_notices (
    notice_id        TEXT PRIMARY KEY,
    title            TEXT NOT NULL,
    body             TEXT NOT NULL,
    action           TEXT,
    audience         TEXT NOT NULL,
    recipient_count  INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL,
    withdrawn_at     INTEGER,
    CHECK (expires_at > created_at)
);

CREATE TABLE tier_overrides (
    user_id     TEXT PRIMARY KEY,
    tier        TEXT CHECK(tier IN ('FREE', 'PREMIUM', 'VIP')),
    until       TEXT,
    updated_at  TEXT NOT NULL,
    server_seq  INTEGER,
    ended_announced_until TEXT,
    CHECK ((COALESCE(tier, '') IN ('PREMIUM', 'VIP')) = (until IS NOT NULL))
);

CREATE TABLE trial_devices (
    device_mark TEXT PRIMARY KEY CHECK (length(device_mark) = 64),
    claimed_at  TEXT NOT NULL
);

CREATE TABLE trial_offer (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    tier       TEXT NOT NULL CHECK (tier IN ('PREMIUM', 'VIP')),
    days       INTEGER NOT NULL CHECK (days BETWEEN 1 AND 90),
    updated_at TEXT NOT NULL
, one_per_device INTEGER NOT NULL DEFAULT 1 CHECK (one_per_device IN (0, 1)));

CREATE TABLE user_devices (
    device_id        TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL,
    platform         TEXT NOT NULL,
    fingerprint      TEXT,
    device_info      TEXT,
    registered_at    TEXT NOT NULL,
    last_seen_at     TEXT,
    UNIQUE (user_id, platform)
);

CREATE TABLE user_lookups (
    lookup_id      INTEGER PRIMARY KEY,
    caller_user_id TEXT    NOT NULL,
    looked_up_at   INTEGER NOT NULL  -- unix milliseconds, the host's clock (oh.NowMillis)
);

CREATE TABLE user_one_time_prekeys (
    user_id         TEXT    NOT NULL,
    device_id       TEXT    NOT NULL,
    opk_id          TEXT    NOT NULL,
    x25519_opk_pub  TEXT    NOT NULL,
    mlkem_opk_pub   TEXT    NOT NULL,
    pool            TEXT    NOT NULL CHECK(pool IN ('msg', 'call')),
    used            INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT    NOT NULL,
    PRIMARY KEY (user_id, device_id, opk_id)
);

CREATE TABLE user_settings (
    user_id                       TEXT PRIMARY KEY,
    notifications_enabled         INTEGER NOT NULL DEFAULT 1,
    invite_only_enabled               INTEGER NOT NULL DEFAULT 0,
    invite_code_tag                  TEXT,
    screenshot_block_enabled INTEGER NOT NULL DEFAULT 0,
    touch_reveal_enabled     INTEGER NOT NULL DEFAULT 0,
    voice_mask_enabled      INTEGER NOT NULL DEFAULT 0,
    message_preview               INTEGER NOT NULL DEFAULT 1,
    read_receipts_enabled         INTEGER NOT NULL DEFAULT 1,
    typing_indicators_enabled     INTEGER NOT NULL DEFAULT 1,
    privacy_level                 TEXT DEFAULT 'CONTACTS_ONLY',
    allow_group_invites           INTEGER NOT NULL DEFAULT 1,
    theme                         TEXT DEFAULT 'AUTO',
    updated_at                    TEXT,
    server_seq                    INTEGER
, dm_background_id TEXT, wallet_cloak_enabled INTEGER NOT NULL DEFAULT 0, ghost_trail_enabled INTEGER NOT NULL DEFAULT 0);

CREATE TABLE user_signed_prekeys (
    user_id         TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    spk_id          TEXT NOT NULL,
    x25519_spk_pub  TEXT NOT NULL,
    mlkem_spk_pub   TEXT NOT NULL,
    device_sig      TEXT NOT NULL,  -- ONE I_dev sig over the whole tuple (§5.1.1)
    created_at      TEXT NOT NULL,
    retired_at      TEXT, suite INTEGER NOT NULL DEFAULT 0, session_suites INTEGER NOT NULL DEFAULT 0,           -- NULL = current
    PRIMARY KEY (user_id, device_id, spk_id)
);

CREATE TABLE "users" (
    user_id              TEXT PRIMARY KEY,
    username_tag         TEXT,
    is_active            INTEGER NOT NULL DEFAULT 1,
    status               TEXT DEFAULT 'OFFLINE',
    status_updated_at    TEXT,
    last_seen            TEXT,
    preferences          TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    deleted_at           TEXT
);

CREATE TABLE vanish_nonces (
    user_id     TEXT    NOT NULL,
    nonce       TEXT    NOT NULL,
    used_at_ms  INTEGER NOT NULL,
    PRIMARY KEY (user_id, nonce)
);

CREATE TABLE vanished_accounts (
    user_id          TEXT    PRIMARY KEY,
    device_id        TEXT    NOT NULL,
    roster_version   INTEGER NOT NULL,
    nonce            TEXT    NOT NULL,   -- base64, canonical
    signed_at        TEXT    NOT NULL,   -- the timestamp the device signed
    device_sig       TEXT    NOT NULL,   -- base64
    vanished_at      TEXT    NOT NULL,
    -- The signing device's credential, as device_credentials held it.
    cred_ed25519_pub TEXT    NOT NULL,
    cred_x25519_pub  TEXT    NOT NULL,
    cred_mlkem_pub   TEXT    NOT NULL,
    cred_account_sig TEXT    NOT NULL,
    cred_created_at  TEXT    NOT NULL,
    cred_expires_at  TEXT    NOT NULL
, cred_suite INTEGER NOT NULL DEFAULT 0, cred_delivery_keys_hash TEXT NOT NULL DEFAULT '');

CREATE TABLE "wallets" (
    wallet_id      TEXT PRIMARY KEY,
    user_id        TEXT NOT NULL,
    chain_type     TEXT NOT NULL,
    wallet_address TEXT NOT NULL,
    is_primary     INTEGER NOT NULL DEFAULT 0,
    verified_at    TEXT,
    signature      TEXT,
    created_at     TEXT NOT NULL,
    deleted_at     TEXT
);

CREATE UNIQUE INDEX device_credentials_device_id_unique
    ON device_credentials (device_id);

CREATE UNIQUE INDEX device_session_bindings_session
    ON device_session_bindings (user_id, session_device_id);

CREATE INDEX idx_abuse_reports_group ON abuse_reports(target_conversation_id);

CREATE INDEX idx_abuse_reports_status_created ON abuse_reports(status, created_at);

CREATE INDEX idx_account_suspension_actions_user ON account_suspension_actions(user_id, created_at);

CREATE INDEX idx_account_suspensions_lifted ON account_suspensions(lifted_at);

CREATE INDEX idx_archive_key_shares_pull
    ON archive_key_shares(recipient_device_id, conversation_id, created_at);

CREATE INDEX idx_archive_key_shares_sender
    ON archive_key_shares (sender_user_id, sender_device_id);

CREATE INDEX idx_archive_key_wants_device
    ON archive_key_wants (conversation_id, requester_device_id);

CREATE INDEX idx_archive_key_wants_group
    ON archive_key_wants(conversation_id, created_at);

CREATE INDEX idx_attachment_files_attachment ON attachment_files(attachment_id);

CREATE INDEX idx_attachment_reservations_expiry
  ON attachment_reservations (expires_at);

CREATE INDEX idx_attachment_reservations_user
  ON attachment_reservations (user_id, expires_at);

CREATE INDEX idx_avatar_files_charged ON avatar_files(charged_to) WHERE charged_to IS NOT NULL;

CREATE INDEX idx_conv_privacy_decisions_user
    ON conversation_privacy_decisions (user_id);

CREATE INDEX idx_conv_privacy_exceptions_user
  ON conversation_privacy_exceptions(user_id);

CREATE INDEX idx_conversations_public
    ON conversations(is_public, last_message_at DESC) WHERE is_public = 1;

CREATE UNIQUE INDEX idx_conversations_slug_unique
    ON conversations(slug) WHERE slug IS NOT NULL;

CREATE UNIQUE INDEX idx_crypto_quotes_tx_signature
    ON crypto_quotes(tx_signature)
    WHERE tx_signature IS NOT NULL;

CREATE INDEX idx_crypto_quotes_user_created
    ON crypto_quotes(user_id, created_at);

CREATE INDEX idx_deposits_age ON deposits (deposited_min);

CREATE UNIQUE INDEX idx_deposits_id  ON deposits (mailbox_id, deposit_id);

CREATE INDEX idx_deposits_room ON deposits (mailbox_id, door_kind, size_class);

CREATE INDEX idx_device_join_requests_status
    ON device_join_requests (user_id, status);

CREATE INDEX idx_device_mail_created
    ON device_mail (created_at);

CREATE INDEX idx_device_mail_pair
    ON device_mail (sender_device_id, recipient_device_id);

CREATE INDEX idx_device_mail_recipient
    ON device_mail (recipient_user_id, recipient_device_id, created_at, mail_id);

CREATE INDEX idx_events_topic_seq ON events(topic, seq DESC);

CREATE INDEX idx_events_ts ON events(server_timestamp);

CREATE INDEX idx_fanout_owed_armed ON fanout_owed(armed_at);

CREATE INDEX idx_fanout_owed_next ON fanout_owed(next_attempt_at);

CREATE INDEX idx_file_claims_expiry ON file_claims (expires_min);

CREATE INDEX idx_file_claims_user   ON file_claims (user_id);

CREATE INDEX idx_gift_redemptions_user ON gift_redemptions(user_id);

CREATE INDEX idx_group_bans_user ON group_bans (user_id);

CREATE INDEX idx_group_blocks_conversation ON group_blocks (conversation_id);

CREATE INDEX idx_group_call_seats_cap ON group_call_seats (bound_cap) WHERE bound_cap IS NOT NULL;

CREATE INDEX idx_group_calls_ended ON group_calls (ended_s) WHERE ended_s IS NOT NULL;

CREATE INDEX idx_group_calls_live ON group_calls (started_s) WHERE ended_s IS NULL;

CREATE INDEX idx_group_log_boxes_gen ON group_log_boxes (log_id, set_gen);

CREATE INDEX idx_group_log_entries_root ON group_log_entries (log_id, is_root, rev);

CREATE INDEX idx_group_log_issued_day ON group_log_issued (key_day);

CREATE INDEX idx_group_log_replay_min ON group_log_replay (at_min);

CREATE INDEX idx_group_log_slots_hash ON group_log_slots (log_id, blob_hash);

CREATE INDEX idx_group_log_slots_prev_hash ON group_log_slots_prev (log_id, blob_hash);

CREATE INDEX idx_group_log_spent_day ON group_log_spent (day);

CREATE INDEX idx_group_logs_final ON group_logs (state, final_day);

CREATE INDEX idx_group_logs_last_seen ON group_logs (last_seen_day);

CREATE INDEX idx_group_takedowns_created ON group_takedowns(created_at);

CREATE INDEX idx_idempotency_created ON idempotency_log(created_at);

CREATE INDEX idx_intro_spent_epoch ON intro_spent (key_epoch);

CREATE INDEX idx_link_rendezvous_expiry ON link_rendezvous (expires_at_ms);

CREATE INDEX idx_lookup_spent_epoch ON lookup_spent (key_epoch);

CREATE INDEX idx_mailbox_doors_expiry ON mailbox_doors (expires_min);

CREATE INDEX idx_mailbox_doors_user   ON mailbox_doors (user_id, kind, expires_min);

CREATE INDEX idx_mailbox_rings_min ON mailbox_rings (rung_min);

CREATE UNIQUE INDEX idx_mailboxes_device ON mailboxes (user_id, device_id);

CREATE INDEX idx_message_attachments_clearing ON message_attachments(clearing_key);

CREATE INDEX idx_message_attachments_message
    ON message_attachments(message_id);

CREATE INDEX idx_message_pins_conv ON message_pins(conversation_id, pinned_at DESC);

CREATE INDEX idx_messages_conv_sent
    ON messages(conversation_id, sent_at DESC, message_id DESC);

CREATE INDEX idx_messages_conversation_created_seq
    ON messages (conversation_id, created_seq);

CREATE INDEX idx_messages_sender ON messages(sender_id);

CREATE INDEX idx_messages_ts_for_prune
    ON messages(server_timestamp) WHERE encrypted_content != '';

CREATE INDEX idx_msg_attachments_live
    ON message_attachments(pinned_at) WHERE unpinned_at IS NULL;

CREATE INDEX idx_one_time_prekeys_available
    ON user_one_time_prekeys(user_id, device_id, pool, used);

CREATE INDEX idx_pair_budgets_actor
    ON pair_budgets (kind, actor_user_id, target_user_id, spent_at);

CREATE INDEX idx_pair_budgets_spent
    ON pair_budgets (spent_at);

CREATE INDEX idx_pair_budgets_target
    ON pair_budgets (kind, target_user_id, target_part, spent_at);

CREATE INDEX idx_part_conv_active
    ON conversation_participants(conversation_id, left_at);

CREATE INDEX idx_part_pending
    ON conversation_participants(conversation_id, acceptance_status)
    WHERE acceptance_status = 'PENDING';

CREATE INDEX idx_part_user_active
    ON conversation_participants(user_id, left_at);

CREATE INDEX idx_payment_intents_status_created
    ON payment_intents(status, created_at);

CREATE INDEX idx_reactions_message ON message_reactions(message_id);

CREATE INDEX idx_receipts_message ON message_receipts(message_id);

CREATE INDEX idx_receipts_timestamp ON message_receipts(timestamp);

CREATE INDEX idx_receipts_user_conv
    ON message_receipts(user_id, conversation_id);

CREATE INDEX idx_report_budget_hour ON report_budget(hour);

CREATE INDEX idx_rooms_parent
    ON group_rooms(parent_group_id, sort_order);

CREATE UNIQUE INDEX idx_signed_prekey_marks_seq
    ON signed_prekey_marks (user_id, device_id, spk_seq);

CREATE INDEX idx_signed_prekeys_current
    ON user_signed_prekeys(user_id, device_id, retired_at);

CREATE UNIQUE INDEX idx_space_participants_device
    ON space_participants (space_id, user_id, device_id);

CREATE UNIQUE INDEX idx_spaces_one_live_per_group
    ON spaces (conversation_id) WHERE ended_at IS NULL;

CREATE INDEX idx_state_decisions_user ON state_decisions (user_id);

CREATE INDEX idx_store_events_received
    ON store_events(received_at);

CREATE INDEX idx_store_purchase_intents_created
    ON store_purchase_intents(created_at);

CREATE INDEX idx_store_purchase_intents_user
    ON store_purchase_intents(user_id, created_at);

CREATE UNIQUE INDEX idx_subscriptions_payment_reference
    ON subscriptions(payment_reference)
    WHERE payment_reference IS NOT NULL;

CREATE UNIQUE INDEX idx_subscriptions_payment_tx
    ON subscriptions(payment_tx_signature)
    WHERE payment_tx_signature IS NOT NULL;

CREATE UNIQUE INDEX idx_subscriptions_store
    ON subscriptions(source, store_id)
    WHERE store_id IS NOT NULL;

CREATE INDEX idx_subscriptions_store_verified
    ON subscriptions(last_verified_at)
    WHERE store_id IS NOT NULL;

CREATE INDEX idx_subscriptions_unannounced
    ON subscriptions(access_until)
    WHERE end_announced_at IS NULL AND access_until IS NOT NULL;

CREATE INDEX idx_subscriptions_user_access
    ON subscriptions(user_id, access_until);

CREATE INDEX idx_system_notice_recipients_user ON system_notice_recipients(user_id);

CREATE INDEX idx_user_devices_user ON user_devices(user_id);

CREATE INDEX idx_user_lookups_caller_time
    ON user_lookups (caller_user_id, looked_up_at);

CREATE UNIQUE INDEX idx_user_settings_invite_code_tag
    ON user_settings (invite_code_tag) WHERE invite_code_tag IS NOT NULL;

CREATE INDEX idx_users_created_at ON users (created_at);

CREATE UNIQUE INDEX idx_users_username_tag
    ON users (username_tag) WHERE username_tag IS NOT NULL;

CREATE UNIQUE INDEX idx_wallets_sol_address
    ON wallets (wallet_address) WHERE chain_type = 'SOL';

CREATE UNIQUE INDEX idx_wallets_user_chain
    ON wallets (user_id, chain_type);

CREATE TRIGGER archive_want_wake_account_gone
AFTER DELETE ON device_credentials
WHEN NOT EXISTS (SELECT 1 FROM device_credentials WHERE user_id = OLD.user_id)
BEGIN
  DELETE FROM archive_want_wake WHERE user_id = OLD.user_id; END;

CREATE TRIGGER device_mail_recipient_removed
AFTER DELETE ON device_credentials
BEGIN
  DELETE FROM device_mail WHERE recipient_user_id = OLD.user_id AND recipient_device_id = OLD.device_id; END;

CREATE TRIGGER no_private_conversation BEFORE INSERT ON conversations
WHEN NEW.conversation_type IN ('GROUP', 'CHANNEL') AND NEW.crypto_model != 'archive'
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_GROUP_NOT_ON_SERVER'); END;

CREATE TRIGGER no_private_membership BEFORE INSERT ON conversation_participants
WHEN COALESCE((SELECT crypto_model FROM conversations WHERE conversation_id = NEW.conversation_id), 'archive') != 'archive'
BEGIN
  SELECT RAISE(ABORT, 'PRIVATE_GROUP_NOT_ON_SERVER'); END;

CREATE TRIGGER prekey_low_wake_device_removed
AFTER DELETE ON device_credentials
BEGIN
  DELETE FROM prekey_low_wake WHERE user_id = OLD.user_id AND device_id = OLD.device_id; END;
