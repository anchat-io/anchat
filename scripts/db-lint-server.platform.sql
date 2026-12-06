-- Tables the Orama gateway owns in a namespace's database, which AnChat
-- functions read or write. The gateway creates them, not db/migrations, so
-- the server SQL lint (db-lint-server.mjs) needs them declared to check those
-- statements at all.
--
-- MIRRORED from the Orama repository, network/core/migrations:
--   023_push_devices.sql, 033_push_devices_token_fp.sql
-- Change this file when those change.

CREATE TABLE IF NOT EXISTS push_devices (
    id              TEXT PRIMARY KEY,
    namespace       TEXT NOT NULL,
    user_id         TEXT NOT NULL,
    device_id       TEXT NOT NULL,
    provider        TEXT NOT NULL,
    token_encrypted TEXT NOT NULL,
    platform        TEXT,
    app_version     TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    last_seen       INTEGER,
    token_fp        TEXT,
    UNIQUE(namespace, user_id, device_id)
);
