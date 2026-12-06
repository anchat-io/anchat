/**
 * The account database is SQLCipher, keyed on every connection, and the ways a
 * key can fail are told apart.
 *
 * The REAL LocalDb runs here over expo-sqlite's own vendored SQLCipher, built as
 * a child process (tests/helpers/sqlcipherProbe.ts) — node:sqlite is plain
 * SQLite, where `PRAGMA key` does nothing, so it could not tell a wrong key, a
 * missing key or a plaintext file from a database that opens. The wrap key is the
 * real one (`secretStore`) over the secure-store stub; the files are real files.
 * Each "launch" is a fresh module registry, so the handle caches a process keeps
 * are empty, as after a relaunch of the app.
 *
 * RULE FOR THIS FILE: every case traces to the encrypted database's open — the key is
 * the FIRST statement on each of the three ways the file is opened, a file with
 * no key is `db.key_lost` and mints nothing, a plain file is `db.plaintext_refused`
 * and is not touched, a build without SQLCipher is `db.cipher_missing`.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as SecureStore from "expo-secure-store";

import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { closeAllProbes, openProbe, probeBinary, type ProbeKind } from "../helpers/sqlcipherProbe";
import { applyDbKey, deriveDbKeyHex, keyStatement } from "@/infrastructure/db/dbKey";
import { destroyWrapKey, getWrapKey, peekWrapKey } from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { resolveProfileDirectory } from "@/infrastructure/db/LocalDb";

const PLAIN_HEADER = Buffer.from("SQLite format 3\0", "latin1");
const hex64 = /[0-9a-f]{64}/;

/** The app never closes a handle (LocalDb.close only lets go); the spec ends every process. */
afterEach(() => closeAllProbes());

// Both probes are built once, before any case, under a bound of their own: a
// first build of the amalgamation takes tens of seconds on a CI runner, and a
// case that built it inside its own 5 s ran out of time (CI).
beforeAll(() => {
  probeBinary("cipher");
  probeBinary("plain");
}, 300_000);

interface Connection {
  options: unknown;
  statements: string[];
}

/** One launch of the app: a fresh registry, the shared secure store and disk. */
function launch(kind: ProbeKind = "cipher") {
  const connections: Connection[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mod!: any;
  jest.isolateModules(() => {
    jest.doMock("expo-secure-store", () => SecureStore);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require("expo-sqlite");
    sqlite.__setOpen(async (name: string, options: unknown, directory: string) => {
      const real = await openProbe(realPath(directory) + name, kind);
      const entry: Connection = { options, statements: [] };
      connections.push(entry);
      const note =
        <A extends unknown[], R>(fn: (sql: string, ...a: A) => R) =>
        (sql: string, ...a: A): R => {
          entry.statements.push(sql);
          return fn(sql, ...a);
        };
      return {
        ...real,
        runAsync: note(real.runAsync),
        getFirstAsync: note(real.getFirstAsync),
        getAllAsync: note(real.getAllAsync),
        execAsync: note(real.execAsync),
      };
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/data/crypto/rng/healthCheck").runRngHealthCheck();
    mod = {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ...require("@/infrastructure/db/LocalDb"),
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ChangeEmitter: require("@/infrastructure/db/changeEmitter").ChangeEmitter,
    };
  });
  return {
    connections,
    open: (accountId: string, rootId: string) =>
      new mod.LocalDb(new mod.ChangeEmitter(), { accountId, rootId }),
    readClosed: mod.readClosedAccountDatabase as (
      accountId: string,
      rootId: string,
      read: (db: { get: <T>(sql: string) => Promise<T | null> }) => Promise<unknown>,
    ) => Promise<unknown>,
    deleteDirectory: mod.deleteAccountProfileDirectory,
  };
}

const dbPath = (accountId: string) => `${realPath(resolveProfileDirectory(accountId))}db.sqlite`;

let seq = 0;
/** A unique account per case: the files are real and shared by the worker. */
const fresh = () => {
  seq += 1;
  return { accountId: `acct-${process.pid}-${seq}`, rootId: `root-${process.pid}-${seq}` };
};

afterAll(() => removeNodeFsRoot());

describe("a new account's database is encrypted under its wrap key", () => {
  it("is not readable as SQLite, and reads back through the app", async () => {
    const { accountId, rootId } = fresh();
    const app = launch();
    const db = app.open(accountId, rootId);
    await db.initialize();
    await db.execute("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)", [
      999999,
      "keyed-open-probe",
      "2026-11-02T00:00:00.000Z",
    ]);

    const file = readFileSync(dbPath(accountId));
    // MUTATION: the key never applied — the file is plain SQLite.
    expect(file.subarray(0, 16).equals(PLAIN_HEADER)).toBe(false);
    expect(file.includes(Buffer.from("keyed-open-probe"))).toBe(false);
    expect(file.includes(Buffer.from("schema_migrations"))).toBe(false);

    const row = await db.get(`SELECT name FROM schema_migrations WHERE version = ?`, [999999]);
    expect(row).toEqual({ name: "keyed-open-probe" });
  });

  it("opens with no key at all only as 'file is not a database'", async () => {
    const { accountId, rootId } = fresh();
    const db = launch().open(accountId, rootId);
    await db.initialize();
    const keyless = await openProbe(dbPath(accountId), "cipher");
    await expect(keyless.getFirstAsync("SELECT count(*) FROM sqlite_master")).rejects.toThrow(
      /not a database/,
    );
    await keyless.closeAsync();
  });

  it("derives its key from the wrap key, which it mints for a database that is not there yet", async () => {
    const { accountId, rootId } = fresh();
    expect(await peekWrapKey(rootId)).toBeNull();
    await launch().open(accountId, rootId).initialize();
    const wrap = await peekWrapKey(rootId);
    expect(wrap).not.toBeNull();
    // The key the file opens with is HKDF(wrap key), not the wrap key itself.
    const probe = await openProbe(dbPath(accountId), "cipher");
    await probe.runAsync(keyStatement(deriveDbKeyHex(wrap as Uint8Array)));
    await expect(probe.getFirstAsync("SELECT count(*) AS n FROM sqlite_master")).resolves.toEqual({
      n: expect.any(Number),
    });
    await probe.closeAsync();
  });

  it("reopens in the next launch with the key the wrap key still gives", async () => {
    const { accountId, rootId } = fresh();
    const first = launch().open(accountId, rootId);
    await first.initialize();
    await first.execute(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      [999998, "survives", "2026-11-02T00:00:00.000Z"],
    );
    const second = launch().open(accountId, rootId);
    await second.initialize();
    expect(
      await second.get(`SELECT name FROM schema_migrations WHERE version = ?`, [999998]),
    ).toEqual({
      name: "survives",
    });
  });
});

describe("the key is the first statement on all three ways the file is opened", () => {
  it("the write connection, the read connection and a closed account's read", async () => {
    const { accountId, rootId } = fresh();
    const app = launch();
    const db = app.open(accountId, rootId);
    await db.initialize();
    // The read connection was opened beside the write one.
    expect(app.connections).toHaveLength(2);
    expect(
      app.connections.map(
        c => (c.options as { useNewConnection?: boolean } | undefined)?.useNewConnection,
      ),
    ).toEqual([undefined, true]);

    const closed = await launch().readClosed(accountId, rootId, async reads =>
      reads.get<{ n: number }>("SELECT count(*) AS n FROM schema_migrations"),
    );
    expect(closed).toEqual({ n: expect.any(Number) });

    const third = launch();
    await third.readClosed(accountId, rootId, async () => 1);
    for (const c of [...app.connections, ...third.connections]) {
      // MUTATION: the key moved after busy_timeout (or any other statement).
      expect(c.statements[0]).toMatch(/^PRAGMA key = "x'[0-9a-f]{64}'"$/);
      expect(c.statements.slice(1).some(s => s.startsWith("PRAGMA key"))).toBe(false);
    }
    // And the connection was proven before anything else ran on it.
    expect(app.connections[0].statements.slice(1, 3)).toEqual([
      "PRAGMA cipher_version",
      "SELECT count(*) AS n FROM sqlite_master",
    ]);
  });

  it("a closed account's file that is not there is null — not an error", async () => {
    const { accountId, rootId } = fresh();
    expect(await launch().readClosed(accountId, rootId, async () => 1)).toBeNull();
  });
});

describe("a key that is wrong is told apart from a key that is gone", () => {
  it("a file whose key is gone is db.key_lost, and no key is minted for it", async () => {
    const { accountId, rootId } = fresh();
    await launch().open(accountId, rootId).initialize();
    await destroyWrapKey(rootId);
    const before = readFileSync(dbPath(accountId));

    const next = launch();
    await expect(next.open(accountId, rootId).initialize()).rejects.toMatchObject({
      code: "db.key_lost",
    });
    // MUTATION: getWrapKey for an existing file — a fresh key is minted, opens
    // nothing, and the failure reads as "wrong key" at best.
    expect(await peekWrapKey(rootId)).toBeNull();
    expect(readFileSync(dbPath(accountId)).equals(before)).toBe(true);
    // The closed-account read is the same fact, not "no database".
    await expect(launch().readClosed(accountId, rootId, async () => 1)).rejects.toMatchObject({
      code: "db.key_lost",
    });
  });

  it("a key that does not open the file is db.key_wrong, with no key in the message", async () => {
    const { accountId, rootId } = fresh();
    await launch().open(accountId, rootId).initialize();
    // The device's wrap key replaced by another: a restore, a different account's key.
    await SecureStore.setItemAsync(
      `anchat-v2-prekey-wrap-${rootId}`,
      Buffer.alloc(32, 7).toString("base64"),
      { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY },
    );
    const err = await launch()
      .open(accountId, rootId)
      .initialize()
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(err).toMatchObject({ code: "db.key_wrong" });
    expect(String(err?.message)).not.toMatch(hex64);
  });

  it("another account's key does not open this account's file", async () => {
    const a = fresh();
    const b = fresh();
    await launch().open(a.accountId, a.rootId).initialize();
    await launch().open(b.accountId, b.rootId).initialize();
    await expect(launch().readClosed(a.accountId, b.rootId, async () => 1)).rejects.toMatchObject({
      code: "db.key_wrong",
    });
  });
});

describe("a plain database is refused by name and left exactly as it was", () => {
  it("is db.plaintext_refused, not a wrong key", async () => {
    const { accountId, rootId } = fresh();
    const plainPath = dbPath(accountId);
    // The directory the app would have made, holding a database written without a key.
    mkdirSync(realPath(resolveProfileDirectory(accountId)), { recursive: true });
    // The account's wrap key exists (the identity has always been sealed under it).
    runRngHealthCheck();
    await getWrapKey(rootId);
    const plain = await openProbe(plainPath, "plain");
    await plain.execAsync("CREATE TABLE secrets (v TEXT); INSERT INTO secrets VALUES ('old')");
    await plain.closeAsync();
    const before = readFileSync(plainPath);
    expect(before.subarray(0, 16).equals(PLAIN_HEADER)).toBe(true);

    await expect(launch().open(accountId, rootId).initialize()).rejects.toMatchObject({
      code: "db.plaintext_refused",
    });
    // MUTATION: the header check dropped — the same file is "wrong key".
    // And nothing was migrated, rewritten or encrypted in place.
    expect(readFileSync(plainPath).equals(before)).toBe(true);
    await expect(launch().readClosed(accountId, rootId, async () => 1)).rejects.toMatchObject({
      code: "db.plaintext_refused",
    });
  });
});

describe("a build whose SQLite is not SQLCipher refuses to open", () => {
  it("is db.cipher_missing, because PRAGMA key would key nothing", async () => {
    const { accountId, rootId } = fresh();
    const app = launch("plain");
    await expect(app.open(accountId, rootId).initialize()).rejects.toMatchObject({
      code: "db.cipher_missing",
    });
    // MUTATION: the cipher_version check dropped — the database is created and
    // migrated in the clear while every line said it was keyed.
    const file = existsSync(dbPath(accountId)) ? readFileSync(dbPath(accountId)) : Buffer.alloc(0);
    expect(file.includes(Buffer.from("schema_migrations"))).toBe(false);
    // The connection that could not be keyed was closed, not left open.
    expect(app.connections.length).toBe(1);
  });
});

describe("the erase paths do not need the key", () => {
  it("deletes a database whose key is gone, and the account can be added again", async () => {
    const { accountId, rootId } = fresh();
    await launch().open(accountId, rootId).initialize();
    await destroyWrapKey(rootId);
    const gone = launch();
    // A Forget / removal / the owed erase: no open, so no key is needed.
    await gone.deleteDirectory(accountId);
    expect(existsSync(dbPath(accountId))).toBe(false);
    // Added again: a new database under a new wrap key.
    const again = launch().open(accountId, rootId);
    await again.initialize();
    expect(await peekWrapKey(rootId)).not.toBeNull();
  });
});

describe("a connection a reload handed on", () => {
  it("is keyed again without harm — the same key on an already-keyed connection", async () => {
    // expo-sqlite gives an open connection to whoever opens the same file next: the new JS context keys a connection that is already keyed.
    const { accountId } = fresh();
    mkdirSync(realPath(resolveProfileDirectory(accountId)), { recursive: true });
    const probe = await openProbe(dbPath(accountId), "cipher");
    const key = deriveDbKeyHex(new Uint8Array(32).fill(9));
    const neverPlain = async () => false;
    await applyDbKey(probe, key, neverPlain);
    await probe.execAsync("CREATE TABLE t (a); INSERT INTO t VALUES (1)");
    await applyDbKey(probe, key, neverPlain);
    await expect(probe.getFirstAsync("SELECT a FROM t")).resolves.toEqual({ a: 1 });
    await probe.closeAsync();
  });
});

describe("the key is a function of the wrap key alone", () => {
  it("is stable, 64 hex characters, and not the wrap key", () => {
    const wrap = new Uint8Array(32).fill(3);
    const key = deriveDbKeyHex(wrap);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveDbKeyHex(wrap)).toBe(key);
    expect(key).not.toBe(Buffer.from(wrap).toString("hex"));
    expect(deriveDbKeyHex(new Uint8Array(32).fill(4))).not.toBe(key);
  });

  it("refuses a malformed key before it reaches the database", () => {
    expect(() => keyStatement("nothex")).toThrow(/malformed/);
  });
});

describe("the build is configured for SQLCipher", () => {
  it("app.config.js asks expo-sqlite for it, on both platforms", () => {
    // The plugin writes `expo.sqlite.useSQLCipher` to gradle.properties and
    // Podfile.properties.json (checked by evaluating the plugin's two mods); a
    // build without it is `db.cipher_missing` at the first open, never a plaintext
    // database — this line is what keeps it a build that opens.
    const config = readFileSync(join(__dirname, "..", "..", "app.config.js"), "utf8");
    // MUTATION: the plugin line removed.
    expect(config).toMatch(/\[\s*"expo-sqlite",\s*\{\s*useSQLCipher:\s*true\s*\}\s*\]/);
  });
});
