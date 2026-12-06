-- Five finished accounts (A and B for the DM life, C, D and E join A in the private group life), each with one device that stands and whose session is
-- bound: what signup, the device genesis and device.bind leave.
INSERT INTO users (user_id, is_active, created_at, updated_at) VALUES
  ('user-alice-0001', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'),
  ('user-bob-0002', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'),
  ('user-carol-0003', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'),
  ('user-dave-0004', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'),
  ('user-erin-0005', 1, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
INSERT INTO wallets (wallet_id, user_id, chain_type, wallet_address, is_primary, created_at) VALUES
  ('w-alice', 'user-alice-0001', 'SOL', 'WalletAlice111', 1, '2026-11-01T00:00:00.000Z'),
  ('w-bob', 'user-bob-0002', 'SOL', 'WalletBob2222', 1, '2026-11-01T00:00:00.000Z'),
  ('w-carol', 'user-carol-0003', 'SOL', 'WalletCarol3333', 1, '2026-11-01T00:00:00.000Z'),
  ('w-dave', 'user-dave-0004', 'SOL', 'WalletDave44444', 1, '2026-11-01T00:00:00.000Z'),
  ('w-erin', 'user-erin-0005', 'SOL', 'WalletErin55555', 1, '2026-11-01T00:00:00.000Z');
INSERT INTO device_credentials (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig, created_at, expires_at) VALUES
  ('user-alice-0001', 'dev-alice-1', 'e', 'x', 'm', 's', '2026-11-01T00:00:00.000Z', '2027-11-01T00:00:00.000Z'),
  ('user-bob-0002', 'dev-bob-1', 'e', 'x', 'm', 's', '2026-11-01T00:00:00.000Z', '2027-11-01T00:00:00.000Z'),
  ('user-carol-0003', 'dev-carol', 'e', 'x', 'm', 's', '2026-11-01T00:00:00.000Z', '2027-11-01T00:00:00.000Z'),
  ('user-dave-0004', 'dev-dave', 'e', 'x', 'm', 's', '2026-11-01T00:00:00.000Z', '2027-11-01T00:00:00.000Z'),
  ('user-erin-0005', 'dev-erin', 'e', 'x', 'm', 's', '2026-11-01T00:00:00.000Z', '2027-11-01T00:00:00.000Z');
INSERT INTO device_session_bindings (user_id, device_id, session_device_id, bound_at) VALUES
  ('user-alice-0001', 'dev-alice-1', 'did-alice', '2026-11-01T00:00:00.000Z'),
  ('user-bob-0002', 'dev-bob-1', 'did-bob', '2026-11-01T00:00:00.000Z'),
  ('user-carol-0003', 'dev-carol', 'did-carol', '2026-11-01T00:00:00.000Z'),
  ('user-dave-0004', 'dev-dave', 'did-dave', '2026-11-01T00:00:00.000Z'),
  ('user-erin-0005', 'dev-erin', 'did-erin', '2026-11-01T00:00:00.000Z');
