/**
 * The reset of a phone store that cannot be opened, and the mark of a store made under a kept key.
 *
 * The real engine over the app's own platform (tests/helpers/phoneStoreLaunch.ts): a real file,
 * expo-sqlite's vendored SQLCipher in a child process, the real key item over the secure-store
 * stub. Each "launch" is a fresh module registry; the disk and the secure store carry over.
 *
 *   1. ORDER: the key item (read back as gone), the side files, the database file last;
 *   2. the CRASH TABLE: a cut after any step is a file with no key (`phone_store.key_lost`, a
 *      restore code), so the reset runs again and ends where an uncut one ends;
 *   3. only the restore codes delete: a healthy store, a phone not unlocked yet, a build without
 *      SQLCipher delete nothing;
 *   4. one reset at a time, joining an open in flight; the next open makes a fresh store;
 *   5. the mark (`madeUnderKeptKey`) is set only when the file is made under a key that was
 *      already there: never on a first launch, the carry-over or after a reset; a zero-byte file
 *      opens as an empty store with no mark.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import { existsSync, writeFileSync } from "node:fs";
import * as SecureStore from "expo-secure-store";

import { removeNodeFsRoot } from "../helpers/nodeFs";
import {
  freshPhone,
  launchPhoneStore,
  phoneStoreFiles,
  retiredStore,
} from "../helpers/phoneStoreLaunch";
import { closeAllProbes, probeBinary } from "../helpers/sqlcipherProbe";
import { destroyInOrder, RESTORE_CODES } from "@/infrastructure/phoneStore/phoneStoreEngine";
import {
  KEPT_KEY_NOTE_ITEM,
  PHONE_STORE_KEY_ITEM,
} from "@/infrastructure/phoneStore/phoneStoreKey";
import type { PhoneStoreConnection } from "@/infrastructure/phoneStore/phoneStoreEngine";

const secureStore = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
};

beforeAll(() => probeBinary("cipher"), 300_000);
beforeEach(() => freshPhone());
afterEach(async () => {
  secureStore.__failReads(null);
  jest.restoreAllMocks();
  await closeAllProbes();
});
afterAll(() => removeNodeFsRoot());

/** A store with a row in it, closed (its process gone). */
async function storeWithData(): Promise<void> {
  await launchPhoneStore().store.setItem("kept", "yes");
  // The launch's process is gone: nothing holds the file open.
  await closeAllProbes();
}

/** The store's files and key, as a launch finds them. */
function onDisk() {
  const { db, wal } = phoneStoreFiles();
  return {
    key: secureStore.__store.has(PHONE_STORE_KEY_ITEM),
    db: existsSync(db),
    wal: existsSync(wal),
  };
}

describe("1. the order of the deletes", () => {
  it("the key item first, the kept-key note, the side files, the database file last", async () => {
    const steps: string[] = [];
    await destroyInOrder(
      async () => void steps.push("key"),
      async () => void steps.push("note"),
      async uri => void steps.push(uri.slice(uri.lastIndexOf("/") + 1)),
      "file:///docs/phone/state.db",
    );
    // MUTATION: the files first — a cut after them leaves the key, and a new file under it.
    expect(steps).toEqual([
      "key",
      "note",
      "state.db-wal",
      "state.db-shm",
      "state.db-journal",
      "state.db",
    ]);
  });

  it("a step that fails stops the ones after it: the database file is never deleted before", async () => {
    const steps: string[] = [];
    await expect(
      destroyInOrder(
        async () => void steps.push("key"),
        async () => undefined,
        async uri => {
          if (uri.endsWith("-shm")) throw new Error("killed");
          steps.push(uri.slice(uri.lastIndexOf("/") + 1));
        },
        "file:///docs/phone/state.db",
      ),
    ).rejects.toThrow("killed");
    expect(steps).toEqual(["key", "state.db-wal"]);
  });

  it("a key that still reads back after its delete stops the reset by name; no file goes", async () => {
    await storeWithData();
    secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
    // A delete the secure store answers and does not do.
    const del = jest.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async () => {
      secureStore.__store.set(PHONE_STORE_KEY_ITEM, Buffer.alloc(32, 1).toString("base64"));
    });
    const { store } = launchPhoneStore();
    // MUTATION: no read-back — the files go while a key that opens nothing of them stays.
    await expect(store.resetUnopenable()).rejects.toThrow("phone_store.reset_refused");
    expect(del).toHaveBeenCalled();
    expect(onDisk().db).toBe(true);
  });
});

describe("2. the crash table: a cut anywhere ends where an uncut reset ends", () => {
  /** A reset that finished: a fresh store, its old row gone, a new key, no mark. */
  async function expectFresh(before: string | undefined) {
    const { store } = launchPhoneStore();
    expect(await store.getItem("kept")).toBeNull();
    expect(secureStore.__store.get(PHONE_STORE_KEY_ITEM)).not.toBe(before);
    expect(await store.madeUnderKeptKey()).toBe(false);
  }

  it("uncut: deletes the key and the files; the next open makes a fresh store", async () => {
    await storeWithData();
    const key = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, Buffer.alloc(32, 7).toString("base64"));
    const { store, lines } = launchPhoneStore();
    expect(await store.resetUnopenable()).toBe("reset");
    expect(lines).toContainEqual(["phone_store.reset", { code: "phone_store.key_wrong" }]);
    expect(onDisk()).toEqual({ key: false, db: false, wal: false });
    // The same process goes on with a fresh store.
    expect(await store.getItem("kept")).toBeNull();
    await expectFresh(key);
  });

  it.each([
    ["after the key", { key: false, db: true }],
    ["after the side files", { key: false, db: true, sides: false }],
  ])(
    "cut %s: the next launch meets key_lost, a restore code, and the reset completes",
    async (_, cut) => {
      await storeWithData();
      const key = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
      // The state the cut left: no key, the file there.
      secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
      if ("sides" in cut) {
        for (const side of ["-wal", "-shm"]) {
          const path = phoneStoreFiles().db + side;
          if (existsSync(path)) writeFileSync(path, "");
        }
      }
      expect(onDisk().db).toBe(cut.db);
      const { store } = launchPhoneStore();
      await expect(store.ready()).rejects.toThrow("phone_store.key_lost");
      // MUTATION: key_lost not a restore code — a cut reset strands the phone on the screen.
      expect(await store.resetUnopenable()).toBe("reset");
      await expectFresh(key);
    },
  );

  it("cut after the database file: the next launch makes a fresh store under a new key, unmarked", async () => {
    await storeWithData();
    const key = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
    secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
    // Every step done: the side files went before the database file.
    const { db } = phoneStoreFiles();
    for (const path of [`${db}-wal`, `${db}-shm`, db])
      require("node:fs").rmSync(path, { force: true });
    await expectFresh(key);
  });
});

describe("3. only the restore codes delete", () => {
  it("knows the four codes", () => {
    expect([...RESTORE_CODES].sort()).toEqual(
      [
        "db.plaintext_refused",
        "phone_store.key_lost",
        "phone_store.key_malformed",
        "phone_store.key_wrong",
      ].sort(),
    );
  });

  it("a healthy store opens and nothing is deleted", async () => {
    await storeWithData();
    const key = secureStore.__store.get(PHONE_STORE_KEY_ITEM);
    const { store } = launchPhoneStore();
    // MUTATION: a reset that deletes before it tries to open — a working store erased.
    expect(await store.resetUnopenable()).toBe("opened");
    expect(await store.getItem("kept")).toBe("yes");
    expect(secureStore.__store.get(PHONE_STORE_KEY_ITEM)).toBe(key);
  });

  it("a phone not unlocked since it started deletes nothing", async () => {
    await storeWithData();
    const { store } = launchPhoneStore();
    secureStore.__failReads("User interaction is not allowed.", PHONE_STORE_KEY_ITEM);
    await expect(store.resetUnopenable()).rejects.toThrow("User interaction is not allowed.");
    secureStore.__failReads(null);
    expect(onDisk().key).toBe(true);
    expect(await store.getItem("kept")).toBe("yes");
  });

  it("a build that cannot key the store (no SQLCipher) deletes nothing", async () => {
    await storeWithData();
    const { store } = launchPhoneStore({
      wrap: c => ({
        ...c,
        getFirstAsync: async <T>(sql: string, params?: string[]) =>
          (sql === "PRAGMA cipher_version"
            ? null
            : params === undefined
              ? c.getFirstAsync<T>(sql)
              : c.getFirstAsync<T>(sql, params)) as T | null,
      }),
    });
    // MUTATION: any refusal deletes — a build's own failure erases data a correct build opens.
    await expect(store.resetUnopenable()).rejects.toThrow("db.cipher_missing");
    expect(onDisk().key).toBe(true);
    expect(await launchPhoneStore().store.getItem("kept")).toBe("yes");
  });

  it("a plain file is a restore code", async () => {
    await storeWithData();
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, Buffer.alloc(32, 7).toString("base64"));
    const { store } = launchPhoneStore({ platform: { fileIsPlain: async () => true } });
    await expect(store.ready()).rejects.toThrow("db.plaintext_refused");
    expect(await store.resetUnopenable()).toBe("reset");
    expect(onDisk().db).toBe(false);
  });

  it("a malformed key is a restore code", async () => {
    await storeWithData();
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, "c2hvcnQ=");
    const { store } = launchPhoneStore();
    expect(await store.resetUnopenable()).toBe("reset");
    expect(onDisk()).toMatchObject({ key: false, db: false });
  });
});

describe("4. one reset at a time, and the open in flight is joined", () => {
  it("joins an open in flight instead of starting a second, and deletes nothing when it opens", async () => {
    await storeWithData();
    let opens = 0;
    const { store } = launchPhoneStore({
      platform: {
        fileExists: async () => {
          opens += 1;
          return true;
        },
      },
    });
    const ready = store.ready();
    // MUTATION: a second open beside the one in flight.
    expect(await store.resetUnopenable()).toBe("opened");
    await ready;
    expect(opens).toBe(1);
    expect(await store.getItem("kept")).toBe("yes");
  });

  it("two asks share one reset", async () => {
    await storeWithData();
    secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
    let destroys = 0;
    const { store } = launchPhoneStore();
    const native = (store as unknown as Record<string, unknown>).resetUnopenable;
    expect(native).toBeDefined();
    const del = jest.spyOn(SecureStore, "deleteItemAsync");
    const [a, b] = await Promise.all([store.resetUnopenable(), store.resetUnopenable()]);
    destroys = del.mock.calls.filter(c => c[0] === PHONE_STORE_KEY_ITEM).length;
    expect([a, b]).toEqual(["reset", "reset"]);
    expect(destroys).toBe(1);
  });

  it("a call made while the reset deletes waits for it, then opens the fresh store", async () => {
    await storeWithData();
    secureStore.__store.delete(PHONE_STORE_KEY_ITEM);
    const { store } = launchPhoneStore();
    const reset = store.resetUnopenable();
    const read = store.getItem("kept").catch(err => err);
    expect(await reset).toBe("reset");
    // Either refused by the open the reset met, or the fresh store's answer: never the old row.
    const answer = await read;
    expect(answer === null || answer instanceof Error).toBe(true);
    expect(await store.getItem("kept")).toBeNull();
  });
});

describe("5. the mark of a store made under a kept key", () => {
  it("not on a first launch", async () => {
    const { store, lines } = launchPhoneStore();
    expect(await store.madeUnderKeptKey()).toBe(false);
    expect(lines.find(([m]) => m === "phone_store.opened")?.[1]).toMatchObject({
      tablesNew: true,
      madeUnderKeptKey: false,
    });
  });

  it("not on the carry-over from the retired storage (the upgrade)", async () => {
    retiredStore().set("@anchat:auth_state", '{"status":"unauthenticated"}');
    const { store } = launchPhoneStore();
    expect(await store.getItem("@anchat:auth_state")).not.toBeNull();
    expect(await store.madeUnderKeptKey()).toBe(false);
  });

  it("not after a reset: the reset deletes the key first", async () => {
    await storeWithData();
    secureStore.__store.set(PHONE_STORE_KEY_ITEM, "c2hvcnQ=");
    expect(await launchPhoneStore().store.resetUnopenable()).toBe("reset");
    // MUTATION: the key kept by the reset — the next launch reads as a reinstall and erases.
    expect(await launchPhoneStore().store.madeUnderKeptKey()).toBe(false);
  });

  it("set when the file is made while its key was there (an iPhone reinstalled); cleared once", async () => {
    await storeWithData();
    // The app's files gone, its Keychain kept.
    require("node:fs").rmSync(phoneStoreFiles().dir, { recursive: true, force: true });
    const { store, lines } = launchPhoneStore();
    // MUTATION: never set — the reinstall rule never runs, the old accounts' keys stay for good.
    expect(await store.madeUnderKeptKey()).toBe(true);
    expect(lines.find(([m]) => m === "phone_store.opened")?.[1]).toMatchObject({
      tablesNew: true,
      madeUnderKeptKey: true,
    });
    // Durable: the next launch still finds it, until the rule clears it.
    const next = launchPhoneStore();
    expect(await next.store.madeUnderKeptKey()).toBe(true);
    await next.store.clearMadeUnderKeptKey();
    expect(await launchPhoneStore().store.madeUnderKeptKey()).toBe(false);
    // Never listed among the app's keys, so no sweep removes it.
    expect(await next.store.getAllKeys()).toEqual([]);
  });

  /** A store made, then the app's files gone with its Keychain kept: an iPhone reinstalled. */
  async function reinstalled(): Promise<void> {
    await storeWithData();
    require("node:fs").rmSync(phoneStoreFiles().dir, { recursive: true, force: true });
  }

  /** A connection whose `n`-th matching statement fails once: the process killed there. */
  function killAt(match: (sql: string, params?: string[]) => boolean) {
    let done = false;
    return (c: PhoneStoreConnection): PhoneStoreConnection => ({
      ...c,
      runAsync: async (sql, params) => {
        if (!done && match(sql, params)) {
          done = true;
          throw new Error("killed");
        }
        return params === undefined ? c.runAsync(sql) : c.runAsync(sql, params);
      },
    });
  }

  it.each([
    ["the marks table", (sql: string) => sql.startsWith("CREATE TABLE IF NOT EXISTS store_marks")],
    [
      "the mark",
      (sql: string, p?: string[]) =>
        sql.startsWith("INSERT INTO store_marks") && p?.[0] === "made_under_kept_key",
    ],
    ["the key-value table", (sql: string) => sql.startsWith("CREATE TABLE IF NOT EXISTS kv")],
    [
      "tables_ready",
      (sql: string, p?: string[]) =>
        sql.startsWith("INSERT INTO store_marks") && p?.[0] === "tables_ready",
    ],
  ])("a reinstall killed at %s is marked at the next open", async (_, match) => {
    await reinstalled();
    const first = launchPhoneStore({ wrap: killAt(match) });
    await expect(first.store.ready()).rejects.toThrow("killed");
    await closeAllProbes();
    // MUTATION: the mark written after the key-value table, or no note — a cut leaves a store
    // that reads as established and unmarked, and the reinstall's leftovers stay for good.
    const next = launchPhoneStore();
    expect(await next.store.madeUnderKeptKey()).toBe(true);
    expect(secureStore.__store.has(KEPT_KEY_NOTE_ITEM)).toBe(false);
  });

  it("a reinstall killed after its directory, before any file, is still marked (the note)", async () => {
    await reinstalled();
    let opens = 0;
    const first = launchPhoneStore({
      platform: {
        open: async () => {
          opens += 1;
          throw new Error("killed");
        },
      },
    });
    await expect(first.store.ready()).rejects.toThrow("killed");
    expect(opens).toBe(1);
    expect(existsSync(phoneStoreFiles().dir)).toBe(true);
    expect(secureStore.__store.has(KEPT_KEY_NOTE_ITEM)).toBe(true);
    // The directory is there now; the note carries the fact.
    expect(await launchPhoneStore().store.madeUnderKeptKey()).toBe(true);
  });

  it("a first launch whose key was written and whose open then failed is never marked", async () => {
    const first = launchPhoneStore({
      platform: {
        open: async () => {
          throw new Error("killed");
        },
      },
    });
    await expect(first.store.ready()).rejects.toThrow("killed");
    // The directory came before the key: the key found next is this phone's own.
    expect(secureStore.__store.has(PHONE_STORE_KEY_ITEM)).toBe(true);
    expect(existsSync(phoneStoreFiles().dir)).toBe(true);
    // MUTATION: the key made before the directory — the next open reads it as kept and marks.
    expect(await launchPhoneStore().store.madeUnderKeptKey()).toBe(false);
  });

  it("the mark is answered from the open, with no turn of the lane", async () => {
    await reinstalled();
    let marksReads = 0;
    const { store } = launchPhoneStore({
      wrap: c => ({
        ...c,
        getAllAsync: async <T>(sql: string, params?: string[]) => {
          if (sql.includes("store_marks")) marksReads += 1;
          return params === undefined ? c.getAllAsync<T>(sql) : c.getAllAsync<T>(sql, params);
        },
      }),
    });
    expect(await store.madeUnderKeptKey()).toBe(true);
    expect(await store.madeUnderKeptKey()).toBe(true);
    // MUTATION: a read of the marks per question — the launch's restore waits on the lane.
    expect(marksReads).toBe(1);
  });

  it("a zero-byte database file opens as an empty store: tables made, no mark", async () => {
    await storeWithData();
    writeFileSync(phoneStoreFiles().db, "");
    for (const side of ["-wal", "-shm"]) {
      const path = phoneStoreFiles().db + side;
      if (existsSync(path)) require("node:fs").rmSync(path);
    }
    const { store, lines } = launchPhoneStore();
    expect(await store.getItem("kept")).toBeNull();
    expect(lines.find(([m]) => m === "phone_store.opened")?.[1]).toMatchObject({
      tablesNew: true,
      madeUnderKeptKey: false,
    });
    expect(store.openedNew?.()).toBe(true);
    expect(await store.madeUnderKeptKey()).toBe(false);
  });
});
