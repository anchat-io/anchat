-- @target: local
--
-- THE LOCAL SCHEMA, WHOLE (before the production
-- namespace, every migration after the 22/10 baselines squashed into new ones,
-- as commit 497beb69 did on 22/10).
--
-- Generated from the end state of migrations 0001-0337 (db/schema.local.sql as
-- of commit 3aa5a4f2, the replay scripts/db-schema-snapshot.mjs runs) and
-- proven equal to it: replaying the old files and running this one give the
-- same sqlite_master, object for object (type, name, tbl_name, sql), and the
-- same rows. tests/specs/baseline-equals-chain.test.ts freezes that result
-- (tests/fixtures/baseline-chain-0337.json, computed from the old chain).
--
-- The chain's local files that wrote data wrote none a fresh database keeps:
-- table-rebuild copies, backfills of rows a fresh device cannot hold yet, and
-- purges of state from before a change. They are dropped here, one line per
-- file in db/migrations/README.md ("The 30/11 squash: data statements").
-- There is no local seed.
--
-- Number 0001 on purpose: a device that applied the old chain has version 1
-- and its local migrations among 123-336 recorded, and the runner applies by
-- set difference, so it skips this file and keeps the schema it already has
-- (the same one). One that stopped short of 0336 is refused by name
-- (db.layout_behind_baseline, src/infrastructure/db/retiredChain.ts).
--
-- Edit nothing here. A schema change is a NEW migration after this one.

CREATE TABLE account_join_requests (
    user_id        TEXT    NOT NULL,
    device_id      TEXT    NOT NULL,
    display_name   TEXT    NOT NULL DEFAULT '',
    platform       TEXT    NOT NULL DEFAULT '',
    expires_at_ms  INTEGER NOT NULL,
    status         TEXT    NOT NULL,   -- 'pending' | 'approved' | 'denied' | 'expired'
    revealed       INTEGER NOT NULL DEFAULT 0,
    nonce_a        TEXT,               -- base64, only when this device challenged
    pinned_cred_hash TEXT,             -- base64: the credential nonce_a answers
    pinned_commit  TEXT,               -- base64: the commit nonce_a answers
    created_at     TEXT    NOT NULL,
    updated_at     TEXT    NOT NULL,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE account_records_listed (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    listed_ms  INTEGER NOT NULL
);

CREATE TABLE account_records_local (
    record_id TEXT PRIMARY KEY,
    kind      TEXT NOT NULL,
    key       TEXT NOT NULL,
    epoch     INTEGER NOT NULL,
    version   INTEGER NOT NULL,
    set_at    INTEGER NOT NULL,
    body      TEXT NOT NULL,
    deleted   INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1))
);

CREATE TABLE account_recovery_state (
    user_id           TEXT    NOT NULL PRIMARY KEY,
    device_id         TEXT,               -- the device the pending recovery adds
    execute_after_ms  INTEGER,
    status            TEXT,               -- 'pending' | 'cancelled' | 'completed' | NULL
    failed_unlocks    INTEGER,            -- the server's count; NULL = an alert with no count
    failed_unlock_at  TEXT,
    updated_at        TEXT    NOT NULL
, failed_unlock_seq INTEGER, failed_unlock_acked_seq INTEGER);

CREATE TABLE account_restore (
    user_id         TEXT    PRIMARY KEY,
    path            TEXT    CHECK (path IN ('recovery', 'join')),
    started_ms      INTEGER,
    profile_ms      INTEGER,
    snapshot_ms     INTEGER,
    snapshot_error  TEXT,
    ended_ms        INTEGER,
    ended_how       TEXT    CHECK (ended_how IN ('restored', 'continued'))
);

CREATE TABLE account_suspension (
    user_id  TEXT PRIMARY KEY,
    reason   TEXT,
    until    INTEGER,
    lifted   INTEGER NOT NULL DEFAULT 0 CHECK (lifted IN (0, 1)),
    seq      INTEGER NOT NULL,
    CHECK (lifted = 1 OR reason IS NOT NULL)
);

CREATE TABLE answered_handshakes (
    spk_id          TEXT NOT NULL,
    session_id      TEXT NOT NULL,
    peer_user_id    TEXT NOT NULL,
    peer_device_id  TEXT NOT NULL,
    answered_at     TEXT NOT NULL, handshake_id TEXT, evicted_at TEXT,
    PRIMARY KEY (spk_id, session_id)
);

CREATE TABLE archive_key_binding (
    conversation_id  TEXT NOT NULL PRIMARY KEY,
    key_id           TEXT NOT NULL,
    -- Base64 of the membership chain head this key was minted for.
    group_state_hash TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

CREATE TABLE archive_keys (
    conversation_id TEXT NOT NULL,
    -- Base64 of SHA-256(label ∥ key). The name IS the commitment.
    key_id          TEXT NOT NULL,
    -- The key itself, sealed under the Keychain-held wrap key (§12).
    sealed_key      TEXT NOT NULL,
    -- When this device obtained it — for diagnostics only. Not a lifetime.
    created_at      TEXT NOT NULL, group_state_hash TEXT,
    PRIMARY KEY (conversation_id, key_id)
);

CREATE TABLE avatar_erase_owed (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  TEXT NOT NULL,
    -- Every cache key starting with this is owed (`user_avatar_<id>_`, `avatar_<id>_`).
    key_prefix  TEXT NOT NULL,
    -- Exact keys owed besides (a public avatar's URL or CID), as a JSON array.
    exact_keys  TEXT NOT NULL,
    armed_at    TEXT NOT NULL
);

CREATE TABLE "call_blocks" (
    blocker_user_id TEXT    NOT NULL,
    blocked_user_id TEXT    NOT NULL,
    blocked_at      TEXT    NOT NULL,
    PRIMARY KEY (blocker_user_id, blocked_user_id)
);

CREATE TABLE call_caps (
    cap_id       TEXT PRIMARY KEY,
    resource     TEXT NOT NULL,
    token        TEXT NOT NULL,
    expires_at   INTEGER NOT NULL,
    minted_at    INTEGER NOT NULL,
    used_call_id TEXT,
    used_at      INTEGER
);

CREATE TABLE call_history (
    call_id            TEXT PRIMARY KEY,
    conversation_id    TEXT NOT NULL,
    call_type          TEXT NOT NULL CHECK(call_type IN ('AUDIO', 'VIDEO', 'SPACE')),
    initiator_user_id  TEXT NOT NULL,
    callee_user_id     TEXT,
    participants       TEXT,
    started_at         TEXT NOT NULL,
    ended_at           TEXT,
    duration_seconds   INTEGER,
    status             TEXT NOT NULL DEFAULT 'ACTIVE'
                         CHECK(status IN ('ACTIVE','COMPLETED','MISSED','DECLINED','FAILED')),
    seen_at TEXT);

CREATE TABLE call_rings_held (
    envelope_digest  TEXT PRIMARY KEY,
    sender_user_id   TEXT NOT NULL,
    sender_device_id TEXT NOT NULL,
    envelope         TEXT NOT NULL,
    deposited_min    INTEGER NOT NULL,
    first_seen_ms    INTEGER NOT NULL
);

CREATE TABLE call_veto_asks (
    adder_user_id TEXT NOT NULL,
    call_key      TEXT NOT NULL,
    invitees_key  TEXT NOT NULL,
    asked_at      INTEGER NOT NULL,
    ok            INTEGER NOT NULL,
    PRIMARY KEY (adder_user_id, call_key, invitees_key)
);

CREATE TABLE "contacts" (
    peer_user_id    TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    generation      INTEGER NOT NULL,
    state           TEXT NOT NULL
                      CHECK (state IN ('requested_out','requested_in','active','closed','co_member')),
    updated_ms      INTEGER NOT NULL,
    -- The groups that relate this account to the peer: empty for a plain contact.
    via_groups      TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE conversation_backgrounds (
  conversation_id TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  background_id   TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  server_seq      INTEGER,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE conversation_folder_items (
  conversation_id TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  folder_id       TEXT NOT NULL,
  folder_pinned   INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  server_seq      INTEGER,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE conversation_folders (
  folder_id  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  server_seq INTEGER
);

CREATE TABLE conversation_mutes (
    mute_id         TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    muted_until     TEXT,
    muted_at        TEXT NOT NULL,
    UNIQUE (conversation_id, user_id)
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
    server_seq              INTEGER, ghost_trail_exempt INTEGER NOT NULL DEFAULT 0, last_read_seq INTEGER, join_seq INTEGER NOT NULL DEFAULT 0, left_seq INTEGER, left_seen_at TEXT, accepted_seq INTEGER, joined_at_seq INTEGER,
    UNIQUE (conversation_id, user_id)
);

CREATE TABLE conversation_pins (
    pin_id          TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    pinned_at       TEXT NOT NULL,
    UNIQUE (conversation_id, user_id)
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

CREATE TABLE conversation_wipes (
    conversation_id TEXT PRIMARY KEY,
    user_id         TEXT NOT NULL,
    reason          TEXT NOT NULL,
    member_seq      INTEGER,
    armed_at        TEXT NOT NULL,
    wiped_at        TEXT
, notifications_dismissed_at TEXT);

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
, member_list_hidden INTEGER NOT NULL DEFAULT 0, background_id TEXT, crypto_model TEXT NOT NULL DEFAULT 'sender-keys', owner_seq INTEGER, seq_domain TEXT NOT NULL DEFAULT 'server'
    CHECK (seq_domain IN ('server','author')));

CREATE TABLE deposit_jobs (
    job_id            TEXT PRIMARY KEY,
    outbox_id         TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    recipient_device  TEXT NOT NULL,
    mailbox_id        TEXT NOT NULL,
    own_copy          INTEGER NOT NULL CHECK (own_copy IN (0, 1)),
    not_before_ms     INTEGER NOT NULL,
    state             TEXT NOT NULL
                        CHECK (state IN ('PLANNED','SEALED','DEPOSITED','REFUSED','AWAITING_DOOR')),
    blob              TEXT,
    sealed_at_ms      INTEGER,
    attempts          INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms   INTEGER,
    refusal           TEXT,
    awaiting_since_ms INTEGER, class TEXT NOT NULL DEFAULT 'dm'
    CHECK (class IN ('dm','group')),
    -- A sealed job holds its blob and when it was sealed; any other holds neither.
    CHECK ((state = 'SEALED') = (blob IS NOT NULL AND sealed_at_ms IS NOT NULL)
           OR state IN ('DEPOSITED', 'REFUSED', 'AWAITING_DOOR')),
    -- A refused job names why; no other does.
    CHECK ((state = 'REFUSED') = (refusal IS NOT NULL)),
    -- A job waiting for a door says since when; no other does.
    CHECK ((state = 'AWAITING_DOOR') = (awaiting_since_ms IS NOT NULL))
);

CREATE TABLE "deposits_waiting" (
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
                                       'contact-pending')),
    next_try_ms    INTEGER NOT NULL,
    created_ms     INTEGER NOT NULL,
    woken_ms       INTEGER,
    tries          INTEGER NOT NULL DEFAULT 0,
    unknown_asks   INTEGER NOT NULL DEFAULT 0,
    CHECK ((form = 'held') =
           (reason IN ('sender-unknown','group-key-pending','group-member-pending'))),
    CHECK ((form = 'held') = (mailbox_id IS NOT NULL))
);

CREATE TABLE device_prekey_secrets (
    device_id      TEXT NOT NULL,
    -- 'identity' — the three long-lived device keypairs (§4.1)
    -- 'spk'      — signed prekey, rotated daily with a 24h grace (§14-4)
    -- 'opk'      — one-time prekey, DELETED on use (see below)
    kind           TEXT NOT NULL CHECK(kind IN ('identity', 'spk', 'opk')),
    key_id         TEXT NOT NULL,
    -- 'msg' | 'call' for kind='opk' (§5.7 separate pools); NULL otherwise.
    pool           TEXT CHECK(pool IS NULL OR pool IN ('msg', 'call')),
    -- Sealed under the Keychain-held key. Never plaintext, never logged.
    sealed_secret  TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    -- Set when an SPK leaves service but is still inside its grace window.
    -- Meaningless for 'opk', which is deleted rather than retired.
    retired_at     TEXT, session_suites INTEGER,
    PRIMARY KEY (device_id, kind, key_id)
);

CREATE TABLE device_session_binding (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    device_id   TEXT    NOT NULL,
    session_did TEXT    NOT NULL,
    bound_ms    INTEGER NOT NULL
);

CREATE TABLE dm_clock (
    conversation_id TEXT PRIMARY KEY,
    last_position   INTEGER NOT NULL
);

CREATE TABLE dm_events_seen (
    event_id TEXT PRIMARY KEY,
    seen_ms  INTEGER NOT NULL
);

CREATE TABLE erasure_checkpoint_owed (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    generation  INTEGER NOT NULL,
    owed_at     TEXT NOT NULL
);

CREATE TABLE file_erase_owed (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  TEXT NOT NULL,
    -- The attachment row (WipeAttachmentRow), as JSON.
    row_json    TEXT NOT NULL,
    armed_at    TEXT NOT NULL
);

CREATE TABLE glog_token_days (
    user_id         TEXT    NOT NULL,
    label           TEXT    NOT NULL CHECK (label IN ('write', 'read')),
    key_day         INTEGER NOT NULL,
    issued          INTEGER NOT NULL DEFAULT 0,
    done            INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
    usable_after_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, label, key_day)
);

CREATE TABLE glog_token_issue_pending (
    user_id         TEXT    NOT NULL,
    label           TEXT    NOT NULL CHECK (label IN ('write', 'read')),
    key_day         INTEGER NOT NULL,
    request         TEXT    NOT NULL,
    sealed_items    TEXT    NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (user_id, label, key_day)
);

CREATE TABLE glog_token_prefetch (
    user_id         TEXT    PRIMARY KEY,
    key_day         INTEGER NOT NULL,
    at_ms           INTEGER NOT NULL
);

CREATE TABLE glog_token_wallet (
    token_hash      TEXT    PRIMARY KEY,
    user_id         TEXT    NOT NULL,
    label           TEXT    NOT NULL CHECK (label IN ('write', 'read')),
    key_day         INTEGER NOT NULL,
    sealed          TEXT    NOT NULL,
    issued_at_ms    INTEGER NOT NULL
);

CREATE TABLE group_admin_state (
    conversation_id TEXT    NOT NULL,
    user_id         TEXT    NOT NULL,
    banned          INTEGER NOT NULL CHECK (banned IN (0, 1)),
    banned_by       TEXT    NOT NULL,
    set_at          INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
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
    server_seq      INTEGER,
    name            TEXT,
    PRIMARY KEY (user_id, conversation_id)
);

CREATE TABLE group_call_parties (
    call_id        TEXT NOT NULL,
    user_id        TEXT NOT NULL,
    seat_id        TEXT NOT NULL,
    added_by       TEXT,
    joined_at      TEXT,
    ever_joined    INTEGER NOT NULL DEFAULT 0,
    left_at        TEXT,
    left_reason    TEXT CHECK (left_reason IN ('LEFT', 'DECLINED', 'MISSED', 'SILENT', 'ENDED')),
    missed_seen_at TEXT,
    PRIMARY KEY (call_id, user_id)
);

CREATE TABLE group_calls (
    call_id         TEXT PRIMARY KEY,
    media           TEXT NOT NULL CHECK (media IN ('AUDIO', 'VIDEO')),
    conversation_id TEXT,
    started_at      TEXT NOT NULL,
    ended_at        TEXT,
    end_reason      TEXT CHECK (end_reason IN ('EMPTY', 'UNANSWERED', 'SWEPT')),
    version         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE group_copy_key_entitlements (
    conversation_id TEXT    NOT NULL,
    epoch           INTEGER NOT NULL,
    user_id         TEXT    NOT NULL,
    device_id       TEXT    NOT NULL,
    message_number  INTEGER NOT NULL,
    created_ms      INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, epoch, user_id, device_id, message_number)
);

CREATE TABLE group_departure_owed (
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    recorded_at     TEXT NOT NULL,
    -- Not looked at again before this: a member who is not the first to sign
    -- waits for that member's link (or the fallback) without re-reading the
    -- chain on every sync. NULL = look now.
    next_check_at   TEXT,
    PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE group_key_want_answers (
    conversation_id  TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    user_id          TEXT    NOT NULL,
    device_id        TEXT    NOT NULL,
    want_answered_ms INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, epoch, user_id, device_id)
);

CREATE TABLE group_key_want_numbers (
    conversation_id  TEXT    NOT NULL,
    sender_user_id   TEXT    NOT NULL,
    sender_device_id TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    message_number   INTEGER NOT NULL,
    asked_ms         INTEGER NOT NULL,
    answered_ms      INTEGER,
    PRIMARY KEY (conversation_id, sender_user_id, sender_device_id, epoch, message_number)
);

CREATE TABLE group_key_wants (
    conversation_id  TEXT    NOT NULL,
    sender_user_id   TEXT    NOT NULL,
    sender_device_id TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    sent_ms          INTEGER NOT NULL, answered_ms INTEGER,
    PRIMARY KEY (conversation_id, sender_user_id, sender_device_id, epoch)
);

CREATE TABLE group_log_admin_layer (
    conversation_id TEXT PRIMARY KEY,
    set_gen         INTEGER NOT NULL,
    layer           TEXT    NOT NULL
);

CREATE TABLE group_log_announces_in (
    log_id           TEXT    NOT NULL,
    sender           TEXT    NOT NULL,
    conversation_id  TEXT    NOT NULL,
    announce         TEXT    NOT NULL,
    received_ms      INTEGER NOT NULL,
    state            TEXT    NOT NULL CHECK (state IN ('pending', 'requested', 'member', 'dropped')),
    error            TEXT,
    PRIMARY KEY (log_id, sender)
);

CREATE TABLE group_log_boxes (
    conversation_id TEXT    NOT NULL,
    account_id      TEXT    NOT NULL,
    kind            TEXT    NOT NULL CHECK (kind IN ('door','rejoin')),
    set_gen         INTEGER NOT NULL,
    box_id          TEXT    NOT NULL,
    door_id         TEXT    NOT NULL,
    minted_ms       INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, account_id, kind)
);

CREATE TABLE group_log_controls_held (
    held_id         INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id    TEXT    NOT NULL,
    from_device_id  TEXT    NOT NULL,
    type            TEXT    NOT NULL,
    fields          TEXT    NOT NULL,
    held_at_ms      INTEGER NOT NULL
);

CREATE TABLE group_log_draws (
    conversation_id TEXT    NOT NULL,
    cause           TEXT    NOT NULL CHECK (cause IN ('periodic','revocation','recovery','forget')),
    due_ms          INTEGER NOT NULL,
    -- The device that must draw first (the revoking device, the primary); NULL: the primary.
    drawer_device   TEXT,
    PRIMARY KEY (conversation_id)
);

CREATE TABLE group_log_entries (
    conversation_id TEXT    NOT NULL,
    rev             INTEGER NOT NULL,
    entry_hash      TEXT    NOT NULL,
    verdict         TEXT    NOT NULL CHECK (verdict IN ('applied','invalid','unread')),
    reason          TEXT,
    author_user_id  TEXT,
    intent_id       TEXT,
    link_kind       TEXT,
    has_set         INTEGER NOT NULL CHECK (has_set IN (0, 1)),
    receipt         TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, rev),
    -- A refused or unread entry names why; an applied one does not.
    CHECK ((verdict = 'applied') = (reason IS NULL))
);

CREATE TABLE group_log_facts (
    fact_id         INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT    NOT NULL,
    rev             INTEGER,
    code            TEXT    NOT NULL,
    detail          TEXT
);

CREATE TABLE group_log_index_puts (
    log_id          TEXT    PRIMARY KEY,
    due_ms          INTEGER NOT NULL,
    claim_sent      INTEGER NOT NULL DEFAULT 0 CHECK (claim_sent IN (0, 1))
);

CREATE TABLE group_log_index_state (
    index_id  TEXT    PRIMARY KEY,
    pinned    INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))
);

CREATE TABLE group_log_invitations_in (
    conversation_id   TEXT    PRIMARY KEY,
    log_id            TEXT    NOT NULL,
    inviter           TEXT    NOT NULL,
    invite_rev        INTEGER NOT NULL,
    entry_hash        TEXT    NOT NULL,
    receipt           TEXT    NOT NULL,
    invite_secret     TEXT    NOT NULL,
    genesis_owner_pub TEXT    NOT NULL,
    door              TEXT    NOT NULL,
    received_ms       INTEGER NOT NULL,
    tries             INTEGER NOT NULL DEFAULT 0
, tell_owed INTEGER NOT NULL DEFAULT 0);

CREATE TABLE group_log_invitations_out (
    intent_id       TEXT    NOT NULL,
    conversation_id TEXT    NOT NULL,
    invitee         TEXT    NOT NULL,
    invite_secret   TEXT    NOT NULL,
    created_ms      INTEGER NOT NULL,
    PRIMARY KEY (intent_id, invitee)
);

CREATE TABLE group_log_keys (
    conversation_id TEXT    NOT NULL,
    set_gen         INTEGER NOT NULL,
    state_key       TEXT    NOT NULL,
    admin_secret    TEXT,
    r_m             TEXT,
    -- The base this account's token of the set is blinded from: a member secret, or an invite base.
    token_base      TEXT    CHECK (token_base IN ('member','invite')),
    key_counter     INTEGER,
    token_pub       TEXT,
    PRIMARY KEY (conversation_id, set_gen)
);

CREATE TABLE group_log_member_keys (
    conversation_id TEXT    NOT NULL,
    account_id      TEXT    NOT NULL,
    -- NULL when only the key hash is known: a light checkpoint carries no counter (rev. 25 #1).
    key_counter     INTEGER,
    record          TEXT,
    key_hash        TEXT    NOT NULL,
    roster_version  INTEGER NOT NULL,
    roster_hash     TEXT    NOT NULL,
    keys_rev        INTEGER NOT NULL, keys_at_ms INTEGER, box_pub TEXT,
    PRIMARY KEY (conversation_id, account_id)
);

CREATE TABLE "group_log_member_secrets" (
    conversation_id TEXT    NOT NULL,
    kind            TEXT    NOT NULL CHECK (kind IN ('member','invite','owner')),
    key_counter     INTEGER NOT NULL,
    secret          TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, kind, key_counter)
);

CREATE TABLE group_log_membership (
    conversation_id TEXT    NOT NULL,
    rev             INTEGER NOT NULL,
    membership_hash TEXT    NOT NULL, members TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (conversation_id, rev)
);

CREATE TABLE group_log_my_slot (
    conversation_id TEXT    NOT NULL,
    set_gen         INTEGER NOT NULL,
    put_count       INTEGER NOT NULL,
    slot_keys_rev   INTEGER NOT NULL,
    slot_n          INTEGER NOT NULL,
    receipt         TEXT,
    written_ms      INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, set_gen)
);

CREATE TABLE group_log_offers (
    conversation_id TEXT    NOT NULL,
    offer_hash      TEXT    NOT NULL,
    account_id      TEXT    NOT NULL,
    rev             INTEGER NOT NULL,
    offer           TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, offer_hash)
);

CREATE TABLE group_log_overlay (
    outbox_id       TEXT PRIMARY KEY,
    conversation_id TEXT    NOT NULL,
    intent_id       TEXT    NOT NULL,
    intent          TEXT    NOT NULL,
    built           TEXT,
    base_rev        INTEGER,
    base_hash       TEXT,
    rounds          INTEGER NOT NULL DEFAULT 0,
    never_parks     INTEGER NOT NULL CHECK (never_parks IN (0, 1)),
    -- Bytes are kept only with the head they were built on.
    CHECK ((built IS NULL) = (base_hash IS NULL))
);

CREATE TABLE group_log_peers (
    conversation_id TEXT    NOT NULL,
    account_id      TEXT    NOT NULL,
    slot_keys_rev   INTEGER,
    slot_n          INTEGER,
    slot_set_gen    INTEGER,
    slot_put_count  INTEGER,
    slot_receipt    TEXT,
    roster_version  INTEGER,
    roster_hash     TEXT,
    verified_ms     INTEGER,
    keys_revoked    INTEGER NOT NULL DEFAULT 0 CHECK (keys_revoked IN (0, 1)),
    -- The member's recovery public key, read from its verified roster (§2.2): what its
    -- rejoin key's `Sign_R` is checked under before a rejoin box is written.
    recovery_pub    TEXT,
    -- The rev of the entry that invited it: its join floor (§5.2).
    invite_rev      INTEGER, invite_roster_version INTEGER, invite_roster_hash TEXT,
    PRIMARY KEY (conversation_id, account_id),
    -- A slot seq is a pair, held whole or not at all.
    CHECK ((slot_keys_rev IS NULL) = (slot_n IS NULL)),
    CHECK ((roster_version IS NULL) = (roster_hash IS NULL))
);

CREATE TABLE group_log_provisional (
    conversation_id  TEXT    PRIMARY KEY,
    log_id           TEXT    NOT NULL UNIQUE,
    sender           TEXT    NOT NULL,
    since_ms         INTEGER NOT NULL
);

CREATE TABLE group_log_receipts_held (
    conversation_id TEXT    NOT NULL,
    rev             INTEGER NOT NULL,
    entry_hash      TEXT    NOT NULL,
    receipt         TEXT    NOT NULL,
    -- The first leader-consistent read that stopped below this rev (§1.5): NULL until one does.
    short_read_ms   INTEGER,
    PRIMARY KEY (conversation_id, rev)
);

CREATE TABLE group_log_recovery_announces (
    log_id         TEXT    NOT NULL,
    account_id     TEXT    NOT NULL,
    recovery_link  TEXT    NOT NULL,
    announced_ms   INTEGER NOT NULL,
    PRIMARY KEY (log_id, account_id, recovery_link)
);

CREATE TABLE group_log_recovery_owed (
    account_id     TEXT    NOT NULL,
    recovery_link  TEXT    NOT NULL,
    owed_ms        INTEGER NOT NULL,
    PRIMARY KEY (account_id, recovery_link)
);

CREATE TABLE group_log_rejoin_owed (
    conversation_id  TEXT PRIMARY KEY,
    owed_ms          INTEGER NOT NULL
);

CREATE TABLE group_log_secret_wants (
    conversation_id  TEXT    PRIMARY KEY,
    held             TEXT    NOT NULL,
    reread           INTEGER NOT NULL CHECK (reread IN (0, 1)),
    owed_ms          INTEGER NOT NULL
);

CREATE TABLE group_log_sibling_follows (
    conversation_id  TEXT    PRIMARY KEY,
    from_device_id   TEXT    NOT NULL,
    sealed           TEXT    NOT NULL,
    received_ms      INTEGER NOT NULL
);

CREATE TABLE group_log_sibling_handover (
    device_id    TEXT    PRIMARY KEY,
    state        TEXT    NOT NULL CHECK (state IN ('owed', 'handed')),
    noted_at_ms  INTEGER NOT NULL
);

CREATE TABLE group_log_tokens (
    conversation_id TEXT    NOT NULL,
    set_gen         INTEGER NOT NULL,
    account_id      TEXT    NOT NULL,
    token_pub       TEXT    NOT NULL,
    PRIMARY KEY (conversation_id, set_gen, account_id)
);

CREATE TABLE group_log_watch (
    log_id          TEXT    PRIMARY KEY,
    conversation_id TEXT    NOT NULL,
    reason          TEXT    NOT NULL CHECK (reason IN ('removed','way-back')),
    since_rev       INTEGER NOT NULL,
    until_ms        INTEGER NOT NULL
);

CREATE TABLE group_log_way_back_logs (
    log_id           TEXT    PRIMARY KEY,
    conversation_id  TEXT    NOT NULL,
    source           TEXT    NOT NULL CHECK (source IN ('index', 'announce')),
    state            TEXT    NOT NULL CHECK (state IN ('reading', 'read', 'failed')),
    error            TEXT,
    updated_ms       INTEGER NOT NULL
);

CREATE TABLE group_log_way_back_read (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    answer     TEXT    NOT NULL CHECK (answer IN ('entries', 'empty', 'unknown', 'none', 'failed')),
    entries    INTEGER NOT NULL DEFAULT 0,
    error      TEXT,
    read_ms    INTEGER NOT NULL,
    rearm      INTEGER NOT NULL DEFAULT 0 CHECK (rearm IN (0, 1))
);

CREATE TABLE group_logs (
    conversation_id     TEXT PRIMARY KEY,
    log_id              TEXT    NOT NULL UNIQUE,
    tail_rev            INTEGER,
    tail_hash           TEXT,
    set_gen             INTEGER,
    admin_gen           INTEGER,
    admin_pub           TEXT,
    owner_gen           INTEGER,
    owner_pub           TEXT,
    owner_kem_pub       TEXT,
    head_link           TEXT,
    head_hash           TEXT,
    mode                TEXT    NOT NULL CHECK (mode IN ('prefix','anchor','awaiting')),
    anchor_rev          INTEGER,
    anchor_hash         TEXT,
    anchor_author       TEXT,
    anchor_chain        TEXT    NOT NULL DEFAULT '[]',
    last_root_rev       INTEGER,
    last_root_hash      TEXT,
    root_seq            INTEGER,
    last_root_admins    TEXT    NOT NULL DEFAULT '[]',
    last_root_nonce     TEXT,
    last_full_rev       INTEGER,
    last_full_ms        INTEGER,
    admin_chain         TEXT    NOT NULL DEFAULT '[]',
    owner_chain         TEXT    NOT NULL DEFAULT '[]',
    state               TEXT    NOT NULL CHECK (state IN ('live','deleted','moved','left')),
    status              TEXT,
    status_rev          INTEGER,
    last_correction_day INTEGER, full_day INTEGER, full_day_count INTEGER, full_owed INTEGER NOT NULL DEFAULT 0 CHECK (full_owed IN (0, 1)),
    -- An anchor reader holds a base; a prefix holder holds none.
    CHECK ((mode = 'anchor') = (anchor_rev IS NOT NULL))
);

CREATE TABLE group_member_vanished (
    conversation_id TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    verified_at     TEXT NOT NULL,
    PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE "group_message_keys" (
    message_id      TEXT    NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id      TEXT    NOT NULL,
    conversation_id TEXT    NOT NULL,
    epoch           INTEGER NOT NULL,
    message_number  INTEGER NOT NULL,
    sealed_key      TEXT    NOT NULL,
    signing_public   TEXT   NOT NULL,
    group_state_hash TEXT   NOT NULL,
    created_at      TEXT    NOT NULL, log_rev INTEGER, log_hash TEXT,
    PRIMARY KEY (message_id, version_id, epoch)
);

CREATE TABLE group_message_one_shot_keys (
    group_id         TEXT    NOT NULL,
    sender_user_id   TEXT    NOT NULL,
    sender_device_id TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    message_number   INTEGER NOT NULL,
    sealed_key       TEXT    NOT NULL,
    signing_public   TEXT    NOT NULL,
    stored_ms        INTEGER NOT NULL,
    PRIMARY KEY (group_id, sender_user_id, sender_device_id, epoch, message_number)
);

CREATE TABLE group_message_readdressed (
    message_id  TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id  TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    lost_hash   TEXT NOT NULL,
    queued_at   TEXT NOT NULL,
    PRIMARY KEY (message_id, version_id, user_id)
);

CREATE TABLE group_rekey_owed (
    conversation_id TEXT PRIMARY KEY,
    reason          TEXT NOT NULL,
    recorded_at     TEXT NOT NULL
, after_roster_version INTEGER NOT NULL DEFAULT 0, pending_seq INTEGER);

CREATE TABLE group_room_tombstones (
    room_id         TEXT    PRIMARY KEY,
    parent_group_id TEXT    NOT NULL,
    server_seq      INTEGER NOT NULL,
    deleted_at      TEXT    NOT NULL,
    conversation_id TEXT    NOT NULL
, local_row TEXT);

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

CREATE TABLE issued_doors (
    door_id           TEXT PRIMARY KEY,
    kind              TEXT NOT NULL CHECK (kind IN ('contact','intro')),
    token             TEXT NOT NULL,
    expires_min       INTEGER NOT NULL,
    issued_by_device  TEXT NOT NULL,
    handed_to_user_id TEXT
);

CREATE TABLE local_atrest (
    id                  INTEGER PRIMARY KEY CHECK (id = 1),
    layout              INTEGER NOT NULL CHECK (layout = 2),
    inbox_x25519_pub    TEXT NOT NULL,
    inbox_mlkem_pub     TEXT NOT NULL,
    inbox_secret_sealed TEXT NOT NULL,
    created_at          TEXT NOT NULL
);

CREATE TABLE local_sync_state (
    topic            TEXT PRIMARY KEY,
    last_seq         INTEGER NOT NULL DEFAULT 0,
    last_synced_at   TEXT
);

CREATE TABLE mailbox_releases (
    mailbox_id  TEXT    NOT NULL,
    seq         INTEGER NOT NULL,
    -- Why the held deposit ended: applied, dropped, unopenable, blocked, purged, expired.
    reason      TEXT    NOT NULL,
    created_ms  INTEGER NOT NULL,
    PRIMARY KEY (mailbox_id, seq)
);

CREATE TABLE mailbox_state (
    mailbox_id    TEXT PRIMARY KEY,
    after_seq     INTEGER NOT NULL DEFAULT 0,
    -- The highest `pruned_below` the server stated that this device has accounted for.
    pruned_seen   INTEGER,
    -- The positions the newest loss covered (MAILBOX_DEPOSITS_LOST), or both NULL.
    lost_from     INTEGER,
    lost_to       INTEGER,
    registered_at INTEGER NOT NULL, acked_through INTEGER NOT NULL DEFAULT 0,
    CHECK ((lost_from IS NULL) = (lost_to IS NULL))
);

CREATE TABLE message_addressed_devices (
    message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id TEXT NOT NULL,
    device_id  TEXT NOT NULL,
    session_id TEXT,
    PRIMARY KEY (message_id, version_id, device_id)
);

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
, server_seq INTEGER, cid TEXT, pinned_at INTEGER, unpinned_at INTEGER, fetch_caps TEXT, caps_forced_at_ms INTEGER);

CREATE TABLE message_fetches_owed (
  fetch_id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  from_seq INTEGER NOT NULL CHECK (from_seq >= 1),
  to_seq INTEGER NOT NULL,
  CHECK (to_seq >= from_seq)
);

CREATE TABLE message_open_state (
    message_id  TEXT PRIMARY KEY,
    state       TEXT NOT NULL,
    detail      TEXT,
    recorded_at TEXT NOT NULL
, version_id TEXT, reason TEXT, first_recorded_at TEXT);

CREATE TABLE message_pending_versions (
    message_id        TEXT    PRIMARY KEY REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id        TEXT    NOT NULL,
    reason            TEXT    NOT NULL,
    seq               INTEGER NOT NULL,
    -- The newer version's own time: what its body is bound to, and what the
    -- row shows once it lands.
    edited_at         TEXT    NOT NULL,
    first_recorded_at TEXT    NOT NULL
);

CREATE TABLE message_pins (
  pin_id          TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  pinned_by       TEXT NOT NULL,
  pinned_at       TEXT NOT NULL,
  server_seq      INTEGER,
  UNIQUE(conversation_id, message_id)
);

CREATE TABLE message_ranges (
  conversation_id TEXT NOT NULL,
  from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
  to_seq INTEGER NOT NULL,
  CHECK (to_seq >= from_seq)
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

CREATE TABLE message_retries (
    message_id      TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id      TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    sender_user_id  TEXT NOT NULL,
    class           TEXT NOT NULL,
    request_id      TEXT NOT NULL,
    state           TEXT NOT NULL DEFAULT 'asked',
    outcome         TEXT,
    asked_at        TEXT NOT NULL,
    settled_at      TEXT,
    PRIMARY KEY (message_id, version_id)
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
, created_seq INTEGER, version_id TEXT, edit_state TEXT
    CHECK (edit_state IS NULL OR edit_state IN ('PENDING', 'PARKED', 'FAILED')), edit_failed_reason TEXT, held_content TEXT, held_version_id TEXT, held_edited_at TEXT, held_is_edited INTEGER);

CREATE TABLE nft_reconcile_state (
    user_id           TEXT    PRIMARY KEY NOT NULL,
    acked_at          INTEGER,
    holdings_address  TEXT,
    holdings_digest   TEXT,
    holdings_read_at  INTEGER
);

CREATE TABLE notices_deleted (
    user_id     TEXT NOT NULL,
    notice_key  TEXT NOT NULL,
    deleted_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, notice_key)
);

CREATE TABLE notices_dismissed (
    user_id       TEXT NOT NULL,
    notice_key    TEXT NOT NULL,
    dismissed_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, notice_key)
);

CREATE TABLE notices_seen (
    user_id     TEXT NOT NULL,
    notice_key  TEXT NOT NULL,
    seen_at     TEXT NOT NULL,
    PRIMARY KEY (user_id, notice_key)
);

CREATE TABLE outbox (
    outbox_id         TEXT PRIMARY KEY,
    op                TEXT NOT NULL,
    idempotency_key   TEXT NOT NULL,
    payload           TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK(status IN ('PENDING','INFLIGHT','SYNCED','FAILED')),
    attempts          INTEGER NOT NULL DEFAULT 0,
    conversation_id   TEXT,
    parent_outbox_id  TEXT,
    enqueued_at       TEXT NOT NULL,
    last_attempt_at   TEXT,
    next_attempt_at   TEXT,
    synced_at         TEXT,
    failed_reason     TEXT, user_id TEXT, terminal INTEGER NOT NULL DEFAULT 0, order_key TEXT, parent_deadline_at TEXT,
    UNIQUE (op, idempotency_key)
);

CREATE TABLE outbox_deadline_parents (
    outbox_id        TEXT NOT NULL,
    parent_outbox_id TEXT NOT NULL,
    PRIMARY KEY (outbox_id, parent_outbox_id)
);

CREATE TABLE own_device_admission (
    user_id          TEXT    NOT NULL PRIMARY KEY,
    device_id        TEXT    NOT NULL,
    path             TEXT    NOT NULL,
    status           TEXT    NOT NULL,
    sealed_nonce_d   TEXT,              -- join only
    commit_value     TEXT,              -- join only, base64
    request_payload  TEXT,              -- join only: the signed request, JSON, re-sent verbatim on retry
    recovery_pub     TEXT,              -- genesis only: the R_pub THIS device generated (or proved), base64
    expires_at_ms    INTEGER,           -- join: the server's deadline for the request
    execute_after_ms INTEGER,           -- recovery: when it may complete (server clock)
    created_at       TEXT    NOT NULL,
    updated_at       TEXT    NOT NULL
);

CREATE TABLE own_device_credential (
    device_id   TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    credential  TEXT NOT NULL,
    recorded_at TEXT NOT NULL
);

CREATE TABLE own_device_listed (
    user_id    TEXT NOT NULL,
    device_id  TEXT NOT NULL,
    listed_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE "own_handover_in" (
    user_id              TEXT    PRIMARY KEY,
    from_device_id       TEXT    NOT NULL,
    from_device_name     TEXT    NOT NULL,
    listed_at_ms         INTEGER NOT NULL,
    ask_deposited_at_ms  INTEGER,
    keyring_none_epoch   INTEGER,
    groups_expected      INTEGER CHECK (groups_expected IS NULL OR groups_expected >= 0),
    completed_at_ms      INTEGER
);

CREATE TABLE own_roster_seen (
    user_id            TEXT    PRIMARY KEY,
    roster_version     INTEGER NOT NULL,
    device_ids         TEXT    NOT NULL,
    seen_at            TEXT    NOT NULL,
    -- Comma-joined ids added since the last acknowledged state; empty when
    -- there is nothing outstanding.
    pending_device_ids TEXT    NOT NULL DEFAULT ''
, self_revoked_at TEXT, roster_blob TEXT, account_sig TEXT, cosig TEXT, root_hash TEXT, self_displaced_at TEXT, contested_device_ids TEXT NOT NULL DEFAULT '', account_vanished_at TEXT, self_lapsed_at TEXT);

CREATE TABLE own_sender_epoch_floor (
    conversation_id  TEXT    NOT NULL,
    sender_device_id TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, sender_device_id)
);

CREATE TABLE peer_account_identities (
    peer_user_id        TEXT    PRIMARY KEY,
    account_public_key  TEXT    NOT NULL,  -- base64 Ed25519
    succession_version  INTEGER NOT NULL,
    first_seen_at       TEXT    NOT NULL,
    updated_at          TEXT    NOT NULL
, root_hash TEXT, recovery_pub TEXT);

CREATE TABLE peer_device_suite_floor (
    peer_user_id      TEXT NOT NULL,
    peer_device_id    TEXT NOT NULL,
    floor             INTEGER NOT NULL DEFAULT 1 CHECK (floor >= 1 AND floor <= 16),
    raised_at         TEXT,
    pq_replaced_at    INTEGER,
    suites_checked_at INTEGER,
    PRIMARY KEY (peer_user_id, peer_device_id)
);

CREATE TABLE peer_rosters (
    peer_user_id    TEXT    PRIMARY KEY,
    roster_version  INTEGER NOT NULL,
    roster_blob     TEXT    NOT NULL,  -- exactly the bytes the signature covers
    account_sig     TEXT    NOT NULL,
    expires_at      TEXT    NOT NULL,  -- from the blob; drives the staleness warning
    fetched_at      TEXT    NOT NULL
, announced_version INTEGER NOT NULL DEFAULT 0, cosig TEXT);

CREATE TABLE peer_verifications (
    peer_user_id       TEXT    PRIMARY KEY,
    sn_value           TEXT    NOT NULL,  -- base64 SHA-256, §9.1 SN_acct
    rc_value           TEXT    NOT NULL,  -- base64 SHA-256, §9.1 RC
    rc_roster_version  INTEGER NOT NULL,
    verified_at        TEXT    NOT NULL
, peer_account_public_key TEXT NOT NULL DEFAULT '');

CREATE TABLE profile_grants_out (
    epoch               INTEGER NOT NULL,
    recipient_user_id   TEXT    NOT NULL,
    recipient_device_id TEXT    NOT NULL,
    tier                INTEGER NOT NULL CHECK (tier IN (1, 2)),
    sent_at             TEXT    NOT NULL,
    PRIMARY KEY (epoch, recipient_user_id, recipient_device_id, tier)
);

CREATE TABLE profile_join_admins (
    conversation_id TEXT NOT NULL,
    admin_user_id   TEXT NOT NULL,
    PRIMARY KEY (conversation_id, admin_user_id)
);

CREATE TABLE profile_join_rereads (
    conversation_id TEXT NOT NULL,
    request_key     TEXT NOT NULL,
    wanter_user_id  TEXT NOT NULL,
    read_at         TEXT NOT NULL,
    PRIMARY KEY (conversation_id, request_key, wanter_user_id)
);

CREATE TABLE profile_keyring_state (
    user_id TEXT    PRIMARY KEY,
    epoch   INTEGER NOT NULL CHECK (epoch >= 1),
    version INTEGER NOT NULL CHECK (version >= 1)
);

CREATE TABLE profile_keys_in (
    owner_user_id TEXT    NOT NULL,
    tier          INTEGER NOT NULL CHECK (tier IN (1, 2)),
    epoch         INTEGER NOT NULL CHECK (epoch >= 1),
    key_sealed    TEXT    NOT NULL,
    received_at   TEXT    NOT NULL,
    PRIMARY KEY (owner_user_id, tier)
);

CREATE TABLE profile_own (
    user_id     TEXT PRIMARY KEY,
    epoch       INTEGER NOT NULL CHECK (epoch >= 1),
    root_sealed TEXT    NOT NULL,
    version     INTEGER NOT NULL,
    dirty       INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1))
);

CREATE TABLE profile_wants_out (
    owner_user_id TEXT    NOT NULL,
    tier          INTEGER NOT NULL CHECK (tier IN (1, 2)),
    epoch_held    INTEGER NOT NULL,
    sent_at       TEXT    NOT NULL,
    PRIMARY KEY (owner_user_id, tier, epoch_held)
);

CREATE TABLE purged_users (
    user_id   TEXT PRIMARY KEY,
    purged_at TEXT NOT NULL
, vanish_verified_at TEXT);

CREATE TABLE "ratchet_sessions" (
    peer_user_id    TEXT    NOT NULL,
    peer_device_id  TEXT    NOT NULL,
    session_id      TEXT    NOT NULL,
    sealed_state    TEXT    NOT NULL,
    send_highwater  INTEGER NOT NULL DEFAULT 0,
    updated_at      TEXT    NOT NULL,
    row_version     INTEGER NOT NULL DEFAULT 0,
    active          INTEGER NOT NULL DEFAULT 1, handshake_id TEXT, sealed_header_keys TEXT,
    PRIMARY KEY (peer_user_id, peer_device_id, session_id)
);

CREATE TABLE requests_dismissed (
    user_id       TEXT NOT NULL,
    request_key   TEXT NOT NULL,
    dismissed_at  TEXT NOT NULL,
    PRIMARY KEY (user_id, request_key)
);

CREATE TABLE requests_seen (
    user_id      TEXT NOT NULL,
    request_key  TEXT NOT NULL,
    seen_at      TEXT NOT NULL,
    PRIMARY KEY (user_id, request_key)
);

CREATE TABLE retry_answers (
    message_id          TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
    version_id          TEXT NOT NULL,
    requester_device_id TEXT NOT NULL,
    requester_user_id   TEXT NOT NULL,
    request_id          TEXT NOT NULL,
    kind                TEXT NOT NULL,
    answered_at         TEXT NOT NULL,
    PRIMARY KEY (message_id, version_id, requester_device_id)
);

CREATE TABLE retry_barrier (
    subject TEXT NOT NULL,
    fact    TEXT NOT NULL,
    at      TEXT NOT NULL,
    PRIMARY KEY (subject, fact)
);

CREATE TABLE revoked_session_marks (
    peer_user_id       TEXT NOT NULL,
    peer_device_id     TEXT NOT NULL,
    session_id         TEXT NOT NULL,
    sealed_header_keys TEXT NOT NULL,
    dropped_at         TEXT NOT NULL,
    PRIMARY KEY (peer_user_id, peer_device_id, session_id)
);

CREATE TABLE roster_held_versions (
    user_id        TEXT    NOT NULL,
    roster_version INTEGER NOT NULL,
    held_from      TEXT    NOT NULL,
    PRIMARY KEY (user_id, roster_version)
);

CREATE TABLE roster_rebuild_owed (
    outbox_id  TEXT PRIMARY KEY,
    op         TEXT NOT NULL,
    owed_at    TEXT NOT NULL
);

CREATE TABLE roster_revoked_ids (
    user_id     TEXT NOT NULL,
    device_id   TEXT NOT NULL, stop_kind TEXT
    CHECK (stop_kind IS NULL OR stop_kind IN ('removed', 'lapsed', 'left')), listed_keys_hash TEXT, revoked_seen_at TEXT,
    PRIMARY KEY (user_id, device_id)
);

CREATE TABLE send_highwater_generation (
    root_id    TEXT PRIMARY KEY NOT NULL,
    generation TEXT NOT NULL
);

CREATE TABLE sender_key_recipients (
    conversation_id TEXT    NOT NULL,
    epoch           INTEGER NOT NULL,
    user_id         TEXT    NOT NULL,
    device_id       TEXT    NOT NULL,
    session_id      TEXT    NOT NULL,
    distributed_at  TEXT    NOT NULL, refused_at TEXT, from_message_number INTEGER, owed_again_at TEXT,
    PRIMARY KEY (conversation_id, epoch, user_id, device_id)
);

CREATE TABLE sender_key_rotation_owed (
    conversation_id TEXT    PRIMARY KEY,
    reason          TEXT    NOT NULL,
    owed_at_ms      INTEGER NOT NULL
);

CREATE TABLE sender_keys (
    conversation_id  TEXT    NOT NULL,
    sender_user_id   TEXT    NOT NULL,
    sender_device_id TEXT    NOT NULL,
    epoch            INTEGER NOT NULL,
    -- The whole chain state, sealed under the Keychain-held wrap key (§12).
    sealed_state     TEXT    NOT NULL,
    -- For pruning a peer's retired epochs; see the header.
    updated_at       TEXT    NOT NULL, row_version INTEGER NOT NULL DEFAULT 0, retired_at TEXT,
    PRIMARY KEY (conversation_id, sender_user_id, sender_device_id, epoch)
);

CREATE TABLE session_reset_log (
    requester_user_id   TEXT NOT NULL,
    requester_device_id TEXT NOT NULL,
    at                  TEXT NOT NULL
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
    store_product_id       TEXT,
    store_period           TEXT CHECK(store_period IN ('1mo', '6mo', '1yr')),
    store_environment      TEXT CHECK(store_environment IN ('Production', 'Sandbox', 'Test')),
    store_offer            TEXT CHECK(store_offer IN ('TRIAL', 'INTRO')),
    pending_product_id     TEXT,
    pending_tier           TEXT CHECK(pending_tier IN ('PREMIUM', 'VIP')),
    payment_tx_signature   TEXT,
    payment_token          TEXT,
    payment_amount         TEXT,
    payment_period         TEXT,
    created_at             TEXT NOT NULL,
    updated_at             TEXT NOT NULL,
    server_seq             INTEGER
);

CREATE TABLE system_notices (
    user_id       TEXT NOT NULL,
    notice_id     TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT NOT NULL,
    action        TEXT,
    published_at  INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    withdrawn_at  INTEGER,
    PRIMARY KEY (user_id, notice_id)
);

CREATE TABLE tier_certs (
    user_id     TEXT PRIMARY KEY,
    tier        TEXT NOT NULL CHECK (tier IN ('FREE','PREMIUM','VIP')),
    valid_until TEXT NOT NULL,
    blob        TEXT NOT NULL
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

CREATE TABLE "token_issue_pending" (
    user_id         TEXT    NOT NULL,
    purpose         TEXT    NOT NULL CHECK (purpose IN ('intro', 'lookup', 'link', 'verify')),
    key_epoch       INTEGER NOT NULL,
    day             INTEGER NOT NULL,
    request         TEXT    NOT NULL,
    sealed_items    TEXT    NOT NULL,
    created_at_ms   INTEGER NOT NULL,
    PRIMARY KEY (user_id, purpose)
);

CREATE TABLE "token_wallet" (
    token_hash      TEXT    PRIMARY KEY,
    user_id         TEXT    NOT NULL,
    purpose         TEXT    NOT NULL CHECK (purpose IN ('intro', 'lookup', 'link', 'verify')),
    key_epoch       INTEGER NOT NULL,
    sealed          TEXT    NOT NULL,
    issued_at_ms    INTEGER NOT NULL
);

CREATE TABLE "token_wallet_state" (
    user_id             TEXT    NOT NULL,
    purpose             TEXT    NOT NULL CHECK (purpose IN ('intro', 'lookup', 'link', 'verify')),
    issued_day          INTEGER,
    next_issue_at_ms    INTEGER, spent TEXT CHECK (spent IN ('device', 'account')),
    PRIMARY KEY (user_id, purpose)
);

CREATE TABLE turn_caps (
    cap_id      TEXT PRIMARY KEY NOT NULL,
    token       TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    minted_at   INTEGER NOT NULL,
    spent_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE "user_blocks" (
    blocker_user_id TEXT    NOT NULL,
    blocked_user_id TEXT    NOT NULL,
    blocked_at      TEXT    NOT NULL,
    server_seq      INTEGER,
    PRIMARY KEY (blocker_user_id, blocked_user_id)
);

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

CREATE TABLE user_settings (
    user_id                       TEXT PRIMARY KEY,
    notifications_enabled         INTEGER NOT NULL DEFAULT 1,
    invite_only_enabled               INTEGER NOT NULL DEFAULT 0,
    invite_code                  TEXT,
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
, dm_background_id TEXT, wallet_cloak_enabled INTEGER NOT NULL DEFAULT 0, calls_disabled_global INTEGER NOT NULL DEFAULT 0, invite_code_seq INTEGER, invite_code_awaited INTEGER NOT NULL DEFAULT 0);

CREATE TABLE "users" (
    user_id              TEXT PRIMARY KEY,
    username             TEXT,
    display_name         TEXT,
    bio                  TEXT,
    profile_picture_url  TEXT,
    avatar_encryption_key TEXT,
    is_active            INTEGER NOT NULL DEFAULT 1,
    ghost_trail_enabled  INTEGER NOT NULL DEFAULT 0,
    status               TEXT DEFAULT 'OFFLINE',
    status_updated_at    TEXT,
    last_seen            TEXT,
    preferences          TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    deleted_at           TEXT,
    profile_version           INTEGER,
    screenshot_block_enabled INTEGER NOT NULL DEFAULT 0,
    profile_epoch INTEGER, profile_tier INTEGER CHECK (profile_tier IS NULL OR profile_tier IN (1, 2)), profile_digest TEXT, profile_state TEXT, handle_verified_for TEXT, avatar_pending_id TEXT, avatar_pending_key TEXT, profile_snapshot_version INTEGER
    CHECK (profile_snapshot_version IS NULL OR profile_snapshot_version >= 1), profile_read_min INTEGER
    CHECK (profile_read_min IS NULL OR profile_read_min >= 0), profile_lost_reason TEXT, profile_pair_digest TEXT);

CREATE TABLE vanish_unconfirmed (
    user_id     TEXT    PRIMARY KEY,
    vanish_key  TEXT    NOT NULL,
    at_ms       INTEGER NOT NULL,
    outcome     TEXT,
    -- 1 from the start that settles it until that settle succeeds: the outbox sends neither the
    -- vanish nor its notices while it is set (`OutboxRepository`, HELD_BY_UNCONFIRMED_VANISH).
    held        INTEGER NOT NULL DEFAULT 0 CHECK (held IN (0, 1))
);

CREATE TABLE wallet_answers_sent (
    peer_user_id    TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    addresses       TEXT NOT NULL,
    sent_ms         INTEGER NOT NULL,
    version         INTEGER NOT NULL
);

CREATE TABLE wallet_asks (
    peer_user_id    TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    asked_ms        INTEGER,
    answered_ms     INTEGER,
    answer_version  INTEGER
);

CREATE TABLE wallet_known_recipients (
    user_id         TEXT    NOT NULL,
    chain           TEXT    NOT NULL CHECK (chain IN ('solana', 'ethereum', 'base', 'bitcoin')),
    own_address     TEXT    NOT NULL,
    recipient       TEXT    NOT NULL,
    source          TEXT    NOT NULL CHECK (source IN ('sent', 'proven')),
    tx_hash         TEXT    NOT NULL,
    recorded_at_ms  INTEGER NOT NULL,
    PRIMARY KEY (user_id, chain, own_address, recipient)
);

CREATE TABLE wallet_wants_answered (
    peer_user_id    TEXT NOT NULL,
    peer_device_id  TEXT NOT NULL,
    answered_ms     INTEGER NOT NULL,
    PRIMARY KEY (peer_user_id, peer_device_id)
);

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

CREATE INDEX idx_account_records_local_kind_key ON account_records_local (kind, key);

CREATE INDEX idx_answered_handshakes_handshake
    ON answered_handshakes (handshake_id);

CREATE INDEX idx_archive_keys_conversation
    ON archive_keys(conversation_id);

CREATE INDEX idx_attachments_key_inbox
    ON message_attachments(attachment_id)
    WHERE encryption_key >= 'anc3:i:' AND encryption_key < 'anc3:i;';

CREATE INDEX idx_call_caps_unused ON call_caps(expires_at) WHERE used_call_id IS NULL;

CREATE INDEX idx_call_history_callee
    ON call_history(callee_user_id, started_at DESC);

CREATE INDEX idx_call_history_conversation
    ON call_history(conversation_id, started_at DESC);

CREATE INDEX idx_call_history_initiator
    ON call_history(initiator_user_id, started_at DESC);

CREATE INDEX idx_call_history_status
    ON call_history(status) WHERE status = 'ACTIVE';

CREATE INDEX idx_call_veto_asks_adder ON call_veto_asks(adder_user_id, asked_at);

CREATE INDEX idx_conv_backgrounds_user
  ON conversation_backgrounds(user_id);

CREATE INDEX idx_conv_folder_items_folder
  ON conversation_folder_items(user_id, folder_id);

CREATE INDEX idx_conv_folders_user
  ON conversation_folders(user_id, sort_order);

CREATE INDEX idx_conv_privacy_exceptions_user
  ON conversation_privacy_exceptions(user_id);

CREATE INDEX idx_conversations_public
    ON conversations(is_public, last_message_at DESC) WHERE is_public = 1;

CREATE INDEX idx_conversations_slug
    ON conversations(slug) WHERE slug IS NOT NULL;

CREATE INDEX idx_deposit_jobs_awaiting ON deposit_jobs (recipient_user_id, state);

CREATE INDEX idx_deposit_jobs_outbox ON deposit_jobs (outbox_id);

CREATE INDEX idx_deposits_waiting_due ON deposits_waiting (next_try_ms);

CREATE UNIQUE INDEX idx_deposits_waiting_held ON deposits_waiting (mailbox_id, mailbox_seq)
  WHERE form = 'held';

CREATE INDEX idx_deposits_waiting_sender ON deposits_waiting (sender_user_id);

CREATE INDEX idx_deposits_waiting_woken ON deposits_waiting (woken_ms)
  WHERE woken_ms IS NOT NULL;

CREATE INDEX idx_dm_events_seen_age ON dm_events_seen (seen_ms);

CREATE INDEX idx_glog_token_wallet_take ON glog_token_wallet (user_id, label, key_day, issued_at_ms);

CREATE INDEX idx_group_bans_user ON group_bans (user_id);

CREATE INDEX idx_group_blocks_conversation ON group_blocks (conversation_id);

CREATE INDEX idx_group_call_parties_user ON group_call_parties(user_id, call_id);

CREATE INDEX idx_group_log_entries_intent ON group_log_entries (conversation_id, intent_id);

CREATE INDEX idx_group_log_facts_conv ON group_log_facts (conversation_id, code);

CREATE INDEX idx_group_log_invitations_out_conv ON group_log_invitations_out (conversation_id);

CREATE INDEX idx_group_log_overlay_conv ON group_log_overlay (conversation_id);

CREATE INDEX idx_group_log_peers_account ON group_log_peers (account_id);

CREATE INDEX idx_group_message_keys_created ON group_message_keys (created_at);

CREATE INDEX idx_group_message_keys_position
    ON group_message_keys (conversation_id, epoch, message_number);

CREATE INDEX idx_issued_doors_handed ON issued_doors (handed_to_user_id);

CREATE INDEX idx_message_attachments_message
    ON message_attachments(message_id);

CREATE INDEX idx_message_fetches_owed_conversation
  ON message_fetches_owed(conversation_id, from_seq);

CREATE INDEX idx_message_open_state_state ON message_open_state(state);

CREATE INDEX idx_message_pins_conv ON message_pins(conversation_id, pinned_at DESC);

CREATE INDEX idx_message_ranges_conversation
  ON message_ranges(conversation_id, from_seq);

CREATE INDEX idx_message_retries_request ON message_retries (request_id);

CREATE INDEX idx_messages_content_inbox
    ON messages(message_id)
    WHERE encrypted_content >= 'anc3:i:' AND encrypted_content < 'anc3:i;';

CREATE INDEX idx_messages_conv_sent
    ON messages(conversation_id, sent_at DESC, message_id DESC);

CREATE INDEX idx_messages_conv_unplaced_sent
  ON messages(conversation_id, sent_at DESC, message_id DESC)
  WHERE created_seq IS NULL;

CREATE INDEX idx_messages_conversation_created_seq
    ON messages (conversation_id, created_seq);

CREATE INDEX idx_messages_held_inbox
    ON messages(message_id)
    WHERE held_content >= 'anc3:i:' AND held_content < 'anc3:i;';

CREATE INDEX idx_messages_sender ON messages(sender_id);

CREATE INDEX idx_messages_ts_for_prune
    ON messages(server_timestamp) WHERE encrypted_content != '';

CREATE INDEX idx_msg_attachments_live
    ON message_attachments(pinned_at) WHERE unpinned_at IS NULL;

CREATE INDEX idx_mutes_user ON conversation_mutes(user_id);

CREATE INDEX idx_outbox_deadline_parents_parent ON outbox_deadline_parents (parent_outbox_id);

CREATE INDEX idx_outbox_order_key
    ON outbox(user_id, order_key, status) WHERE order_key IS NOT NULL;

CREATE INDEX idx_outbox_status_due
    ON outbox(status, next_attempt_at, conversation_id, enqueued_at);

CREATE INDEX idx_outbox_synced_prune
    ON outbox(status, synced_at) WHERE status = 'SYNCED';

CREATE INDEX idx_outbox_user_status
    ON outbox(user_id, status, next_attempt_at);

CREATE INDEX idx_part_conv_active
    ON conversation_participants(conversation_id, left_at);

CREATE INDEX idx_part_pending
    ON conversation_participants(conversation_id, acceptance_status)
    WHERE acceptance_status = 'PENDING';

CREATE INDEX idx_part_user_active
    ON conversation_participants(user_id, left_at);

CREATE INDEX idx_pins_user ON conversation_pins(user_id, pinned_at DESC);

CREATE INDEX idx_prekey_secrets_pool
    ON device_prekey_secrets(device_id, kind, pool);

CREATE INDEX idx_profile_grants_out_recipient
    ON profile_grants_out (recipient_user_id, recipient_device_id);

CREATE UNIQUE INDEX idx_ratchet_sessions_active
    ON ratchet_sessions (peer_user_id, peer_device_id) WHERE active = 1;

CREATE INDEX idx_ratchet_sessions_handshake
    ON ratchet_sessions (peer_user_id, peer_device_id, handshake_id);

CREATE INDEX idx_ratchet_sessions_updated
    ON ratchet_sessions (updated_at);

CREATE INDEX idx_reactions_message ON message_reactions(message_id);

CREATE INDEX idx_receipts_message ON message_receipts(message_id);

CREATE INDEX idx_receipts_user_conv
    ON message_receipts(user_id, conversation_id);

CREATE INDEX idx_revoked_session_marks_dropped
    ON revoked_session_marks (dropped_at);

CREATE INDEX idx_rooms_parent
    ON group_rooms(parent_group_id, sort_order);

CREATE INDEX idx_sender_keys_current
    ON sender_keys(conversation_id, sender_user_id, sender_device_id, epoch DESC);

CREATE INDEX idx_sender_keys_updated
    ON sender_keys(updated_at);

CREATE INDEX idx_session_reset_log_pair
    ON session_reset_log (requester_user_id, requester_device_id, at);

CREATE UNIQUE INDEX idx_signed_prekey_marks_seq
    ON signed_prekey_marks (user_id, device_id, spk_seq);

CREATE UNIQUE INDEX idx_space_participants_device
    ON space_participants (space_id, user_id, device_id);

CREATE UNIQUE INDEX idx_spaces_one_live_per_group
    ON spaces (conversation_id) WHERE ended_at IS NULL;

CREATE UNIQUE INDEX idx_subscriptions_payment_tx
    ON subscriptions(payment_tx_signature)
    WHERE payment_tx_signature IS NOT NULL;

CREATE INDEX idx_subscriptions_user_access
    ON subscriptions(user_id, access_until);

CREATE INDEX idx_token_wallet_take ON token_wallet (user_id, purpose, key_epoch, issued_at_ms);

CREATE INDEX idx_turn_caps_expires ON turn_caps(expires_at);

CREATE INDEX idx_user_blocks_blocked ON user_blocks (blocked_user_id);

CREATE INDEX idx_user_devices_user ON user_devices(user_id);

CREATE INDEX idx_user_settings_invite_code
    ON user_settings(invite_code) WHERE invite_code IS NOT NULL;

CREATE INDEX idx_users_username_lower ON users(LOWER(username));

CREATE UNIQUE INDEX idx_wallets_user_chain
    ON wallets (user_id, chain_type);
