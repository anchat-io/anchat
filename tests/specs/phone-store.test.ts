/**
 * The phone store: one SQLCipher database for the phone, keyed from one random key in the secure
 * store, behind the calls of the key-value storage it replaced.
 *
 * The real engine over the app's own platform: a real file, expo-sqlite's vendored SQLCipher in a
 * child process, the real key item over the secure-store stub (tests/helpers/phoneStoreLaunch.ts).
 * Each "launch" is a fresh module registry; the disk and the secure store carry over between them.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import { existsSync, readFileSync, statSync } from "node:fs";
import * as SecureStore from "expo-secure-store";

import { removeNodeFsRoot } from "../helpers/nodeFs";
import { freshPhone, launchPhoneStore, phoneStoreFiles } from "../helpers/phoneStoreLaunch";
import { closeAllProbes, probeBinary } from "../helpers/sqlcipherProbe";
import type { PhoneStoreConnection } from "@/infrastructure/phoneStore/phoneStoreEngine";
import { PHONE_STORE_KEY_ITEM } from "@/infrastructure/phoneStore/phoneStoreKey";
import { isKeychainLockError } from "@/shared/keychain/keychainLock";

const secureStore = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
};
const PLAIN_HEADER = Buffer.from("SQLite format 3\0", "latin1");

beforeAll(() => probeBinary("cipher"), 300_000);
beforeEach(() => freshPhone());
afterEach(async () => {
  secureStore.__failReads(null);
  await closeAllProbes();
});
afterAll(() => removeNodeFsRoot());

/** A connection whose writes answer only after `ms`: a read issued behind one must still see it. */
function slowWrites(ms: number) {
  return (c: PhoneStoreConnection): PhoneStoreConnection => ({
    ...c,
    runAsync: async (sql, params) => {
      if (sql.startsWith("INSERT INTO kv")) await new Promise(r => setTimeout(r, ms));
      return params === undefined ? c.runAsync(sql) : c.runAsync(sql, params);
    },
  });
}

describe("what the store keeps is encrypted, names and values alike", () => {
  it("leaves neither a key name nor a value readable in its files, and reads them back", async () => {
    const { store } = launchPhoneStore();
    await store.setItem("@anchat:auth_state", '{"userId":"user-visible-7c1"}');
    await store.setItem("@anchat:device-key:v1:probe-name", "device-visible-93f");

    const { db, wal } = phoneStoreFiles();
    const bytes = Buffer.concat([
      readFileSync(db),
      existsSync(wal) ? readFileSync(wal) : Buffer.of(),
    ]);
    // MUTATION: the key never applied — the file is plain SQLite and both are in it.
    expect(readFileSync(db).subarray(0, 16).equals(PLAIN_HEADER)).toBe(false);
    for (const plain of [
      "user-visible-7c1",
      "device-visible-93f",
      "@anchat:auth_state",
      "probe-name",
    ]) {
      expect(bytes.includes(Buffer.from(plain))).toBe(false);
    }
    expect(await store.getItem("@anchat:auth_state")).toBe('{"userId":"user-visible-7c1"}');
  });

  it("opens its file on a connection of its own, named with no id", async () => {
    const { store, opens } = launchPhoneStore();
    await store.ready();
    expect(opens).toEqual([{ useNewConnection: true }]);
    expect(phoneStoreFiles().db.endsWith("/phone/state.db")).toBe(true);
  });
});

describe("the calls of the storage it replaced", () => {
  it("gets, sets, removes, and lists what the app stored", async () => {
    const { store } = launchPhoneStore();
    expect(await store.getItem("a")).toBeNull();
    await store.setItem("a", "1");
    await store.setItem("a", "2");
    // An empty string is a value: the session adapter clears a slot with it.
    await store.setItem("empty", "");
    expect(await store.getItem("a")).toBe("2");
    expect(await store.getItem("empty")).toBe("");
    await store.removeItem("a");
    expect(await store.getItem("a")).toBeNull();
    expect([...(await store.getAllKeys())]).toEqual(["empty"]);
  });

  it("answers multiGet in the order asked, with null for a key it does not hold", async () => {
    const { store } = launchPhoneStore();
    await store.multiSet([
      ["x", "1"],
      ["y", "2"],
    ]);
    expect(await store.multiGet(["y", "missing", "x", "y"])).toEqual([
      ["y", "2"],
      ["missing", null],
      ["x", "1"],
      ["y", "2"],
    ]);
    await store.multiRemove(["x", "missing"]);
    expect([...(await store.getAllKeys())]).toEqual(["y"]);
  });

  it("keeps more pairs than one statement binds", async () => {
    const { store } = launchPhoneStore();
    const pairs = Array.from({ length: 1203 }, (_, i) => [`k${i}`, `v${i}`] as const);
    await store.multiSet(pairs);
    expect((await store.getAllKeys()).length).toBe(1203);
    expect(
      (await store.multiGet(pairs.map(([k]) => k))).every(([k, v]) => v === `v${k.slice(1)}`),
    ).toBe(true);
    await store.multiRemove(pairs.map(([k]) => k));
    expect(await store.getAllKeys()).toEqual([]);
  });

  it("refuses a value that is not a string, by name, and keeps nothing of it", async () => {
    const { store } = launchPhoneStore();
    await expect(store.setItem("n", 5 as unknown as string)).rejects.toThrow(
      "phone_store.value_refused",
    );
    expect(await store.getItem("n")).toBeNull();
  });

  it("serves calls in the order they were made: a write not awaited, then a read, sees the write", async () => {
    const { store } = launchPhoneStore({ wrap: slowWrites(40) });
    await store.ready();
    void store.setItem("order", "written");
    // MUTATION: no lane — the read runs while the write is still waiting and answers null.
    expect(await store.getItem("order")).toBe("written");
  });
});

describe("the key", () => {
  it("is made when there is neither a file nor a key, and kept across launches", async () => {
    await launchPhoneStore().store.setItem("kept", "yes");
    const item = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
    expect(item).toBeDefined();
    expect(Buffer.from(item as string, "base64").length).toBe(32);

    expect(await launchPhoneStore().store.getItem("kept")).toBe("yes");
    expect(secureStore.__store.get(PHONE_STORE_KEY_ITEM)).toBe(item);
  });

  it("is never made for a file that is there: the key's loss is said by name, and nothing is made", async () => {
    await launchPhoneStore().store.setItem("kept", "yes");
    secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
    const before = readFileSync(phoneStoreFiles().db);

    const { store, lines } = launchPhoneStore();
    await expect(store.getItem("kept")).rejects.toThrow("phone_store.key_lost");
    // MUTATION: a key made anyway — the store opens empty, as a phone with nothing on it.
    expect(secureStore.__store.has(PHONE_STORE_KEY_ITEM)).toBe(false);
    expect(readFileSync(phoneStoreFiles().db).equals(before)).toBe(true);
    expect(lines).toContainEqual(["phone_store.open_failed", { code: "phone_store.key_lost" }]);
  });

  it("is kept when the file is not there (a restore that carried the key), and the store is made under it", async () => {
    await launchPhoneStore().store.ready();
    const item = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
    freshPhoneFileOnly();

    const { store } = launchPhoneStore();
    await store.setItem("after", "restore");
    expect(secureStore.__store.get(PHONE_STORE_KEY_ITEM)).toBe(item);
    expect(await launchPhoneStore().store.getItem("after")).toBe("restore");
  });

  it("that does not open the file is the store's own refusal, not a database's", async () => {
    await launchPhoneStore().store.setItem("kept", "yes");
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, Buffer.alloc(32, 7).toString("base64"));
    await expect(launchPhoneStore().store.getItem("kept")).rejects.toThrow("phone_store.key_wrong");
  });

  it("that is not 32 bytes is refused and never replaced", async () => {
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, "c2hvcnQ=");
    await expect(launchPhoneStore().store.ready()).rejects.toThrow("phone_store.key_malformed");
    expect(secureStore.__store.get(PHONE_STORE_KEY_ITEM)).toBe("c2hvcnQ=");
  });

  it("locked before the first unlock: the lock error passes unchanged, and the next call opens", async () => {
    await launchPhoneStore().store.setItem("kept", "yes");
    const { store, lines } = launchPhoneStore();
    secureStore.__failReads("User interaction is not allowed.", PHONE_STORE_KEY_ITEM);
    const locked = await store.getItem("kept").catch(err => err);
    expect(isKeychainLockError(locked)).toBe(true);
    expect(lines.map(([m]) => m)).toContain("phone_store.open_waits_for_unlock");

    secureStore.__failReads(null);
    // MUTATION: the failed open remembered — every later call fails as the first did.
    expect(await store.getItem("kept")).toBe("yes");
  });
});

describe("the store's own marks", () => {
  it("are never listed, so no sweep can remove them", async () => {
    const { store } = launchPhoneStore();
    await store.setItem("app-key", "v");
    expect([...(await store.getAllKeys())]).toEqual(["app-key"]);
    await store.multiRemove([...(await store.getAllKeys()), "carried", "retired_removed"]);
    // The next launch does not carry again: its marks stood through the sweep.
    const next = launchPhoneStore();
    await next.store.ready();
    expect(next.retiredLoads()).toBe(0);
  });
});

describe("a turn that does not settle", () => {
  it("fails by name, and the next call goes on", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const { store } = launchPhoneStore({
      boundMs: 60,
      wrap: c => ({
        ...c,
        getFirstAsync: async <T>(sql: string, params?: string[]) => {
          if (params?.[0] === "never-answers") await held;
          return params === undefined ? c.getFirstAsync<T>(sql) : c.getFirstAsync<T>(sql, params);
        },
      }),
    });
    await store.ready();
    const stuck = store.getItem("never-answers");
    const next = store.getItem("answers");
    // MUTATION: no bound — both wait for ever.
    await expect(stuck).rejects.toThrow("phone_store.lane_stalled");
    expect(await next).toBeNull();
    release();
  });
});

describe("an open that does not settle", () => {
  it("fails by name, starts no second open while it runs, and is the store's once it comes back", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let closed = 0;
    let opens = 0;
    const { store, lines } = launchPhoneStore({
      boundMs: 60,
      wrap: c => ({ ...c, closeAsync: async () => void ((closed += 1), await c.closeAsync()) }),
      platform: {
        fileExists: async () => {
          opens += 1;
          if (opens === 1) await held;
          return false;
        },
      },
    });
    // MUTATION: no bound on the open — every call waits for ever behind it.
    await expect(store.getItem("a")).rejects.toThrow("phone_store.open_stalled");
    // MUTATION: a second open beside the one still running — two carry-overs interleave.
    await expect(store.getItem("a")).rejects.toThrow("phone_store.open_stalled");
    expect(opens).toBe(1);

    release();
    await new Promise(r => setTimeout(r, 200));
    // The open that came back late is the store's connection: nothing opened twice, nothing closed.
    expect(await store.getItem("a")).toBeNull();
    expect(opens).toBe(1);
    expect(closed).toBe(0);
    expect(lines.map(([m]) => m)).toContain("phone_store.opened_late");
  });

  it("that failed after its bound lets the next call open again", async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let opens = 0;
    const { store } = launchPhoneStore({
      boundMs: 60,
      platform: {
        fileExists: async () => {
          opens += 1;
          if (opens === 1) {
            await held;
            throw new Error("the first open failed late");
          }
          return false;
        },
      },
    });
    await expect(store.getItem("a")).rejects.toThrow("phone_store.open_stalled");
    release();
    await new Promise(r => setTimeout(r, 50));
    // Not remembered: the next call opens again.
    expect(await store.getItem("a")).toBeNull();
    expect(opens).toBe(2);
  });
});

describe("compact", () => {
  it("truncates the write-ahead log", async () => {
    const { store } = launchPhoneStore();
    await store.multiSet(Array.from({ length: 50 }, (_, i) => [`k${i}`, "x".repeat(500)] as const));
    await store.multiRemove(Array.from({ length: 50 }, (_, i) => `k${i}`));
    expect(statSync(phoneStoreFiles().wal).size).toBeGreaterThan(0);
    await store.compact();
    // MUTATION: compact a no-op — the removed rows' page images stay in the log.
    expect(statSync(phoneStoreFiles().wal).size).toBe(0);
  });
});

describe("the open's line, for the before-and-after measurements", () => {
  it("says the key's and the open's milliseconds and the rows, with carriedMs only when it carried", async () => {
    const first = launchPhoneStore();
    await first.store.ready();
    const opened = first.lines.find(([m]) => m === "phone_store.opened")?.[1];
    expect(opened).toEqual({
      keyMs: expect.any(Number),
      openMs: expect.any(Number),
      carriedMs: expect.any(Number),
      carriedRows: 0,
      rows: 0,
      // The first open made the tables, under a key it made itself.
      tablesNew: true,
      madeUnderKeptKey: false,
    });

    const second = launchPhoneStore();
    await second.store.ready();
    // Absent is not zero: nothing was carried.
    expect(second.lines.find(([m]) => m === "phone_store.opened")?.[1]).toMatchObject({
      carriedMs: null,
      carriedRows: null,
      tablesNew: false,
      madeUnderKeptKey: false,
    });
  });
});

/** The store's file goes and its key stays (a restore that carries the keychain and not the files). */
function freshPhoneFileOnly(): void {
  const item = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
  freshPhone();
  if (item !== undefined) secureStore.__store.set(PHONE_STORE_KEY_ITEM, item);
}
