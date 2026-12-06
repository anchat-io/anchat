-- @target: server
--
-- THE ROWS EVERY NAMESPACE MUST HOLD (the 30/11 squash).
--
-- The chain 0002-0337 seeded two configuration tables in the migrations that
-- created them; the new server baseline holds CREATE statements only (it is
-- applied in several transactions, see 0002's header), so their seeds live
-- here, as the chain left them:
--
--   app_min_builds (0139, feat-870): one row per platform, always present;
--     0 is no minimum. `pnpm min-build:<env>` changes it.
--   trial_offer (0144, feat-881; one_per_device from 0154): PREMIUM for 7
--     days, one trial per device. `pnpm trial --deployment <name>` changes it.
--
-- ON CONFLICT DO NOTHING: a namespace that applied the old chain (the
-- development namespace) holds these rows already, perhaps changed by its operator, and
-- keeps them as they are.

INSERT INTO app_min_builds (platform, min_build, updated_at) VALUES
    ('ios', 0, '2026-10-25T00:00:00.000Z'),
    ('android', 0, '2026-10-25T00:00:00.000Z')
ON CONFLICT (platform) DO NOTHING;

INSERT INTO trial_offer (id, enabled, tier, days, updated_at, one_per_device)
VALUES (1, 1, 'PREMIUM', 7, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 1)
ON CONFLICT (id) DO NOTHING;
