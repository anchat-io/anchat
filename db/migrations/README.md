# `db/migrations/` — single source of truth for the AnChat schema

This directory holds the canonical SQL schema for AnChat. Two runners consume
it:

| Runner | Where | What it applies |
|---|---|---|
| Server (`serverless/migrate/function.go`) | RQLite namespace | files tagged `@target: server` (or `server,local`) |
| Local (`src/infrastructure/db/LocalDb.ts`) | per-device `expo-sqlite` | files tagged `@target: local` (or `server,local`) |

Both runners maintain their own `schema_migrations` table and apply only
the migrations whose version is not yet recorded. Migrations are
**forward-only** — there is no "down" step. If you need to undo something,
write a new migration.

## How each runner applies a migration

Both apply a migration **whole or not at all**, and record it in the same
transaction that applies it:

- **Local** (`LocalDb.ts`): one SQLite transaction per migration, with its
  `schema_migrations` row.
- **Server** (`serverless/migrate/migrator.go`): one
  `db_transaction` (one Raft commit) per migration, with its `schema_migrations`
  row as the last statement. The first statement that fails rolls the whole
  migration back and fails the run with that statement's error; the migration
  stays unapplied and the next run starts it again from its first statement.
  **No error is tolerated.** The runner used to send statements one at a time,
  log "already exists" / "no such table" / "duplicate column name" and carry on,
  then write the row with a call that swallows errors: a failure part-way left a
  half-applied migration that looked applied, and a table rebuild lost the rows
  written between its copy and its drop. A tolerated error cannot exist inside a
  transaction anyway — the statement that failed has already aborted it.
  The row is a plain `INSERT`, so a second runner applying the same migration
  fails at its row and rolls back.

  Orama runs at most 100 statements in a transaction, so a server migration may
  hold **99 statements** (the 100th is its row). The one exception is a
  migration that holds **only `CREATE` statements** (TABLE, INDEX, TRIGGER,
  VIEW): the two baselines are the case. It is applied in several consecutive
  transactions with the row in the last, each statement sent with
  `IF NOT EXISTS`, so a failure part-way is repaired by running it again. A
  migration over 99 statements that holds anything else is refused when the
  runner is built (`status` fails, and so does the test run).

`pnpm test -- migrate-sql` proves it: it runs the exact statement sequence the
runner sends for an empty namespace, transaction by transaction, against a real
SQLite holding the gateway's own tables, and fails if any statement of any
migration fails.

## File layout

```
db/migrations/
  _meta/
    schema_migrations.sql        ← tracking table (always applied first)
  _generated/
    local.ts                     ← committed codegen output for the TS runner
  0001_baseline_local.sql        ← the whole local schema (per-device expo-sqlite)
  0002_baseline_server.sql       ← the whole server schema (RQLite namespace), CREATEs only
  0338_seed_namespace_config.sql ← the rows every namespace holds (app_min_builds, trial_offer)
  0339_… and on                  ← every change after the baselines
  NNNN_short_snake_name.sql
```

## Naming

`NNNN_short_snake_name.sql`:
- `NNNN` — zero-padded monotonic id, four digits.
- Pick the next free id (don't reuse).
- **Retired ids — never reuse: `0003`–`0337`.** The migrations of development
  were squashed into the two baselines twice: 0003-0122 first, then 0123-0337
  before the first production namespace (see "The second squash" below). Each time the baselines were proven to give the same
  `sqlite_master`, object for object, as the files they replace
  (`tests/specs/baseline-equals-chain.test.ts` freezes the second). Development
  namespaces and phones hold databases that applied those numbers, and both runners
  apply by set difference, so a new migration with one of them would be skipped
  there. **A new migration takes the next free id after the highest file here.** A database that recorded some of
  the retired numbers but not the chain's last one (0336 on a device, 0337 on a
  namespace) stopped part-way and would open short of the baseline's schema:
  the runners refuse it by name, `db.layout_behind_baseline` on the device
  (remove the account and add it again) and `NAMESPACE_BEHIND_BASELINE` on the
  server (start from an empty namespace, or reset a development one).
- Body in snake_case, brief but descriptive (`add_invite_codes`,
  `drop_legacy_status`, etc.).

## Required header

Every `.sql` file (including `_meta/`) starts with a `@target` directive in a
comment:

```sql
-- @target: server,local      ← runs in both RQLite and expo-sqlite
-- @target: server             ← server-only (event_seq, events, …)
-- @target: local              ← local-only (offline_queue, …)
```

Anything missing the directive is treated as `server,local`. Multiple
comma-separated targets allowed; whitespace is fine.

## Authoring rules

1. **Forward-only**. Do not edit a migration once it has been applied to any
   environment — append a new one instead.
2. **One concern per migration**. Adding a column? Adding an index? Backfill?
   Each is its own file with its own version.
3. **Idempotent statements** are still preferred (`CREATE TABLE IF NOT
   EXISTS`, `CREATE INDEX IF NOT EXISTS`) so re-running on a partially
   applied DB is safe — but the `schema_migrations` row is the authoritative
   "did this run" signal.
4. **Statement separator: `;`**. The runners split on top-level `;`. Strings
   with embedded semicolons are fine (the splitter is quote-aware).
5. **No transactions in the file**. Both runners wrap each migration in a
   transaction (see above). Don't write `BEGIN` / `COMMIT` yourself, and don't
   write a statement SQLite refuses inside one (`PRAGMA foreign_keys`,
   `VACUUM`): it would fail the migration.
6. **Don't reference functions or extensions** that aren't in both SQLite and
   RQLite if `@target: server,local`. Stick to SQLite-portable SQL.
7. **Server-only columns** (`server_seq`, `server_timestamp`) live on common
   tables and are simply unused by the local DB. That's intentional — keeps
   schemas aligned.
8. **Local foreign keys are ON** (`PRAGMA foreign_keys = ON`, `LocalDb`).
   `message_addressed_devices` and `group_message_keys` reference `messages`
   with `ON DELETE CASCADE`. A local migration that REBUILDS `messages`
   (create a new table, copy, `DROP TABLE messages`, rename) would therefore
   cascade-delete both: turn foreign keys off around the rebuild, or rebuild
   the side tables with it. Nothing may write `messages` with
   `INSERT OR REPLACE` for the same reason — use `ON CONFLICT … DO UPDATE`.
9. **A server migration applies cleanly on an empty namespace, with no
   statement failing** — nothing is tolerated, so a statement that only works on
   a database that already has the object (an `ALTER TABLE … ADD COLUMN` that
   a previous run added) fails the run. Keep a server migration to **99
   statements**; past that it may hold only `CREATE`s (see above).
10. **Local triggers are not supported.** The local runner splits statements
   on every `;`, including the ones inside a trigger body.
   Use a foreign key, or do it in the repository.

## Workflow when changing schema

1. Create `NNNN_*.sql` with the right `@target`.
2. If it touches `local`, run `pnpm db:codegen` — that regenerates
   `db/migrations/_generated/local.ts` and you must commit it. The runner is
   driven by that generated file (Metro can't read `.sql` directly).
3. If it touches `server` (or `local`: the server's `migrate` function embeds
   every file), run `pnpm db:stage:server` (`pnpm verify` runs it too), then
   `pnpm test -- migrate-sql` (it runs your migration the way the runner will),
   then `pnpm db:build:server &&
   pnpm db:deploy --network <network> --namespace <namespace>` to produce and upload the new WASM, then
   `pnpm db:migrate --network <network> --namespace <namespace>` to actually apply it.
4. Restart the app — the local runner picks up new migrations on
   `LocalDb.initialize()`.
5. `pnpm db:status --deployment <name>` (or `--network <network> --namespace <namespace>`) reports applied/pending versions on the server.

## Why versioned forward-only

- Predictable: the `schema_migrations` table tells you exactly what's been
  applied — you don't have to guess from `IF NOT EXISTS` no-ops.
- PR-reviewable: migrations are diff-friendly SQL, not opaque object
  literals.
- Standard: this is the same model Flyway / golang-migrate / Drizzle Kit /
  Prisma Migrate use, so any backend dev can step in and operate it.
- Decoupled from runtime: server migrations apply at deploy time via a
  script, never on app boot. Local migrations apply on first launch after
  upgrade — acceptable because the local DB is a per-device cache, not
  shared state.

## The second squash: data statements

The chain 0123-0337 held 63 files that write rows (`INSERT` / `UPDATE` /
`DELETE` outside a trigger body). Replaying the chain on an empty database
leaves rows in two tables only (`app_min_builds`, `trial_offer`), and the new
baselines plus `0338_seed_namespace_config.sql` leave the same rows
(`tests/specs/baseline-equals-chain.test.ts`). The server baseline holds only
`CREATE` statements (it is applied in several transactions, `migrationChunks`),
so the two seeds are a file of their own, `ON CONFLICT DO NOTHING` so a
namespace that applied the chain keeps its operator's values. One line per file:

**Kept (seed, in 0338):**
- 0139_app_min_builds — one row per platform, min 0; a namespace without them is misconfigured.
- 0144_trial_offer — PREMIUM 7 days (`one_per_device` 1 from 0154).

**Kept (schema, in the baseline):** the `DELETE` is a trigger body.
- 0161_prekey_low_wake — trigger `prekey_low_wake_device_removed`.
- 0333_archive_want_wake — trigger `archive_want_wake_account_gone`.

**Dropped: table-rebuild copies** (`INSERT INTO <new> SELECT … FROM <old>`; nothing to copy on an empty database):
- 0132_users_username_not_unique (local)
- 0165_join_request_withdrawn
- 0187_gift_codes (subscriptions rebuilt with GIFT)
- 0190_subscriptions_gift_source_local (local)
- 0196_entitlement_lines (the copy also renamed PAYMENT to CRYPTO and wrote access_until)
- 0198_entitlement_lines_local (local, same)
- 0206_private_directory (intro_issued by purpose)
- 0214_deposits_waiting_group_key_pending (local)
- 0215_deposits_waiting_group_state_ahead (local)
- 0216_deposits_waiting_group_member_pending (local)
- 0220_group_message_keys_by_epoch (local)
- 0221_deposits_waiting_group_message_pending (local)
- 0234_group_log_reach (local)
- 0235_group_log_full_checkpoints
- 0257_group_log_owner_bytes
- 0262_own_handover_in_settled_local (local)
- 0275_mailbox_door_classes
- 0277_link_relay (intro_issued with link)
- 0278_token_wallet_link_local (local)
- 0295_deposits_waiting_sender_credential_pending_local (local)
- 0301_intro_issued_verify
- 0302_token_wallet_verify_local (local)
- 0320_deposits_waiting_history_locked_local (local)
- 0336_deposits_waiting_contact_pending_local (local)

**Dropped: backfills of rows a fresh database cannot hold:**
- 0142_space_participants_released_backfill — released_at from left_at.
- 0152_event_seq_pruned_through — watermark of topics pruned before the column.
- 0160_sender_key_retired_at (local) — retired_at on superseded epochs.
- 0162_peer_chain_end_facts (local) — left_seq / seen times of held ends.
- 0166_failed_unlock_seq (local) — clears counts read before the seq.
- 0171_participant_accepted_seq (local) — accepted_seq from server_seq.
- 0176_message_ranges (local) — ranges from the held rows.
- 0179_own_device_listed (local) — listed devices from credentials.
- 0184_blocks_are_state — blocks to one row per pair, decisions seeded.
- 0185_blocks_are_state_local (local) — the same on the device.
- 0192_message_edit_state_local (local) — edit_state from client_status.
- 0201_attachment_names_erased — file names erased from rows, metadata, events.
- 0207_delivery_plane_dms_local (local) — seq_domain of DMs.
- 0254_participant_id_squats — participant ids freed.
- 0261_conversation_wipe_notifications (local) — dismissal of wipes.
- 0266_mailbox_held_deposits_local (local) — held rows copied, acked_through from after_seq.
- 0267_mailbox_held_waits_fair_local (local) — tries out of payload, twins folded.
- 0310_attachment_stored_files_local (local) — fetch caps cleared.

**Dropped: purges of state from before a change:**
- 0155_admission_gateway_session — pending requests expired, open recoveries closed.
- 0157_device_session_binding_sig — bindings without a signature.
- 0163_session_key_binding_proof — bindings and revoked keys, requests and recoveries in flight.
- 0169_encrypted_profiles — users copied (rebuild), cleartext profile events, invite tags.
- 0205_delivery_plane_dms — doors copied (rebuild), every DM and what hung off it.
- 0212_private_groups_off_server — every private group and what hung off it.
- 0213_private_groups_delivery_local (local) — contacts copied (rebuild), private groups wiped.
- 0231_token_wallet_poprf (local) — tokens of the old protocol.
- 0238_group_log_cutover (local) — the old private groups and group logs.
- 0239_group_log_index_full (local) — group-admin-state records.
- 0245_push_ring_flags_local (local) — call blocks before the column drop.
- 0247_calls_on_doors — ring budgets, pair_budgets copied (rebuild), call-grant lookups.
- 0276_link_preview_budget_rows — link preview budget rows.
- 0309_attachment_stored_files — attachments marked released, claims and files of the old upload.
- 0316_push_devices_emptied — the gateway's push_devices (empty on a fresh namespace).
- 0332_notices_closed_account_local (local) — the old local close marks.
- 0337_archive_key_share_sender_device — shares with no sender device whose sender left.
