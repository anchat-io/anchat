-- @target: server,local
-- Tracking table for the versioned migration runner. Every applied migration
-- inserts one row keyed by `version`. Both runners (server Go function and
-- client TS LocalDatabase) read from this table to decide which migrations
-- are still pending.
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
