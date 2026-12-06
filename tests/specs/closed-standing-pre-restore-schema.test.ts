/**
 * The standing of a CLOSED account's database (a refused session judged with no open
 * infrastructure, `gatewayRevocationLive`) reads only what the judgment needs.
 *
 * The file is read as it was last opened, never migrated: a phone that last opened the account
 * before migration 0294 holds no `account_restore` table. The restore is the open app's cover,
 * never a fact of a revocation, so the closed read does not ask for it — asking made the
 * judgment fail "no such table: account_restore" on exactly the phones that had not opened the
 * account since.
 *
 * Real SQLite at the schema before 0294 (the baseline with the table 0294 added taken out:
 * since the baseline squash no chain is left to stop part-way), the real repositories, the real
 * standing.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant stated in a code comment.
 */
jest.mock("@/infrastructure/db/LocalDb", () => ({
  readClosedAccountDatabase: async () => null,
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ tryGetLocalFirstInfra: () => null }));

import { DatabaseSync } from "node:sqlite";

import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { closedStandingDeps, readOnlyHandle } from "@/infrastructure/auth/gatewayRevocationLive";
import { openRestorePath } from "@/data/repositories/AccountRestoreRepository";
import { thisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";

const USER = "user-closed";
const THIS = "ios-closed";

/** A database last opened before 0294: the whole schema but the restore table 0294 created. */
function databaseBefore0294(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_MIGRATIONS_DDL);
  for (const m of LOCAL_MIGRATIONS) db.exec(m.sql);
  db.exec("DROP TABLE account_restore");
  db.prepare(
    `INSERT INTO own_roster_seen (user_id, roster_version, device_ids, seen_at, pending_device_ids,
       contested_device_ids)
     VALUES (?, 2, ?, '2026-11-01T10:00:00.000Z', '', '')`,
  ).run(USER, `android-other,${THIS}`);
  return db;
}

describe("the standing of a closed database older than account_restore", () => {
  let db: DatabaseSync;
  let handle: ReturnType<typeof readOnlyHandle>;
  beforeEach(() => {
    db = databaseBefore0294();
    handle = readOnlyHandle({
      get: async <T>(sql: string, args: readonly unknown[] = []) =>
        (db.prepare(sql).get(...(args as never[])) as T | undefined) ?? null,
    });
  });
  afterEach(() => db.close());

  it("is the file's case: it holds no restore table", async () => {
    await expect(openRestorePath(handle, USER)).rejects.toThrow(/no such table: account_restore/);
  });

  // MUTATION: the closed read asks `openRestorePath(handle, …)` — the standing rejects with
  // "no such table: account_restore" and the refusal is not judged.
  it("is judged from the roster and the admission rows alone", async () => {
    await expect(
      thisDeviceStanding(closedStandingDeps(handle), USER, THIS, Date.now()),
    ).resolves.toEqual({ kind: "member", restore: { phase: "none" } });
  });
});
