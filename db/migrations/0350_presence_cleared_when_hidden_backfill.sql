-- @target: server
--
-- THE PRESENCE OF ACCOUNTS ALREADY UNDER GHOST TRAIL GOES TOO.
--
-- The trigger of 0349 clears an account's stored presence when its flag turns on. An
-- account whose flag was on before it existed still holds the status and the last seen
-- `presence.set` wrote: cleared here, once.
--
-- ORDER: the `presence-set` that asks Ghost Trail must be deployed BEFORE this is
-- applied. The one before it stores whatever a device sends, so an older build or a
-- sibling that has not heard of the toggle refills the status and last seen right after
-- this clears them, and nothing clears them again until the flag turns on anew. So the
-- first migrate run holds it (`pnpm db:migrate … --hold 0350`), the functions go out
-- (`pnpm deploy:functions … --hold 0350`), and a second migrate run applies it.
UPDATE users SET status = 'OFFLINE', last_seen = NULL, status_updated_at = NULL
 WHERE user_id IN (SELECT user_id FROM user_settings WHERE ghost_trail_enabled = 1);
