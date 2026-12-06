-- @target: server
--
-- GHOST TRAIL TURNED ON CLEARS THE STORED PRESENCE (`users.status`, `last_seen`).
--
-- No contact can read presence while Ghost Trail is on (`door-presence` answers hidden
-- on the server's own flag), but what `presence.set` stored stayed at rest: a status
-- and a per-minute activity stamp for an account that asked to leave none. The flag
-- turning on is the moment it goes, whichever function wrote the flag: a settings row
-- is always created with the flag off and then updated (the same rule
-- `group_card_keys_hidden` stands on, migration 0341), so the update is the only way
-- it turns on. `presence-set` stores nothing while the flag is on.
CREATE TRIGGER IF NOT EXISTS presence_cleared_when_hidden
AFTER UPDATE OF ghost_trail_enabled ON user_settings
WHEN NEW.ghost_trail_enabled = 1 AND OLD.ghost_trail_enabled = 0
BEGIN
  UPDATE users SET status = 'OFFLINE', last_seen = NULL, status_updated_at = NULL
   WHERE user_id = NEW.user_id; END;
