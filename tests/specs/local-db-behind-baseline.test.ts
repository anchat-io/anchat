/**
 * A device database that stopped part-way along the migrations the baseline squash retired is
 * refused by name (`db.layout_behind_baseline`, `retiredChain.ts`), never opened short.
 *
 * The local runner applies by set difference: a database that recorded 0001 and some of
 * 0123-0336 finds the new baseline "applied" and nothing pending, and would open with a schema
 * short of what this build reads. A fresh database (nothing recorded) gets the baseline; one
 * that recorded the whole chain (0336) or the baseline alone ({1}) has the schema and opens.
 */
import { DatabaseSync } from "node:sqlite";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { DbKeyError } from "@/infrastructure/db/dbKey";
import {
  RETIRED_LOCAL_LAST,
  stoppedOnRetiredChain,
} from "@/infrastructure/db/retiredChain";
import { databaseRefusal } from "@/shared/errorMessages";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { nodeSqliteAdapter } from "../helpers/localDb";

/** A database whose schema_migrations records `versions` (and holds the baseline's schema). */
function recorded(versions: number[]): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SCHEMA_MIGRATIONS_DDL);
  if (versions.includes(1)) raw.exec(LOCAL_MIGRATIONS.find(m => m.version === 1)!.sql);
  const ins = raw.prepare(`INSERT INTO schema_migrations (version, name) VALUES (?, ?)`);
  for (const v of versions) ins.run(v, `m${v}`);
  return raw;
}

const open = async (raw: DatabaseSync) => {
  const db = new LocalDb(new ChangeEmitter(), {
    openFn: async () => nodeSqliteAdapter(raw, []),
  });
  await db.initialize();
  return db;
};

describe("the retired chain's last local migration", () => {
  it("is the last of the old chain: the baseline is the only local migration up to it", () => {
    expect(RETIRED_LOCAL_LAST).toBe(336);
    expect(LOCAL_MIGRATIONS.filter(m => m.version <= RETIRED_LOCAL_LAST).map(m => m.version)).toEqual([1]);
  });
});

describe("stoppedOnRetiredChain", () => {
  it.each([
    [[], false],
    [[1], false],
    [[1, 123, 200, 336], false],
    [[1, 123, 200, 335], true],
    [[1, 123], true],
    [[1, 300, 336, 339], false],
  ] as const)("%j → %s", (versions, stopped) => {
    expect(stoppedOnRetiredChain(new Set(versions))).toBe(stopped);
  });
});

describe("LocalDb's open", () => {
  it("refuses a database stopped part-way along the retired chain, by name, and changes nothing", async () => {
    const raw = recorded([1, 123, 124, 300]);
    const err = await open(raw).catch((e: unknown) => e);
    // MUTATION: no check — the database opens short of the schema this build reads.
    expect(err).toBeInstanceOf(DbKeyError);
    expect((err as DbKeyError).code).toBe("db.layout_behind_baseline");
    expect(databaseRefusal("db.layout_behind_baseline").action).toBe("remove_account");
    expect(
      (raw.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as {
        version: number;
      }[]).map(r => r.version),
    ).toEqual([1, 123, 124, 300]);
  });

  it("opens a fresh database, one that recorded the baseline alone, and one that ran the whole chain", async () => {
    for (const versions of [[], [1], [1, 123, 200, 336]]) {
      const raw = recorded(versions);
      const db = await open(raw);
      expect(
        raw.prepare(`SELECT 1 AS ok FROM schema_migrations WHERE version = 1`).get(),
      ).toEqual({ ok: 1 });
      await db.close();
    }
  });
});
