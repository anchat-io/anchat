/**
 * The carry-over: on the first open after the update, everything the retired key-value storage
 * held is copied into the phone store, read back and compared, and only then is the old storage
 * removed (its file, not only its rows). Nothing is lost on the way, and a person signed in stays
 * signed in.
 *
 * The real engine and the real carry-over (`retiredAsyncStorage.ts` over the shared in-memory
 * stub of the old storage), on a real SQLCipher file; each "launch" a fresh module registry
 * (tests/helpers/phoneStoreLaunch.ts).
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import * as notify from "anchat-notify";

import { removeNodeFsRoot } from "../helpers/nodeFs";
import { freshPhone, launchPhoneStore, retiredStore } from "../helpers/phoneStoreLaunch";
import { closeAllProbes, probeBinary } from "../helpers/sqlcipherProbe";
import type {
  PhoneStoreConnection,
  RetiredStorage,
} from "@/infrastructure/phoneStore/phoneStoreEngine";
import { mayLeaveOut } from "@/infrastructure/phoneStore/retiredRead";
import { PERMISSIONS_SETUP_PREFIX } from "@/features/permissions/setupMark";
import { KEPT_PREFIXES } from "@/features/settings/services/logoutKeptStorage";
import {
  DEVICE_USED_TOLD_PREFIX,
  INTRO_OFFER_SEEN_PREFIX,
  PENDING_WELCOME_PREFIX,
} from "@/features/subscription/trialWelcome/pendingWelcome";

const notifyStub = notify as unknown as {
  __calls: Array<{ call: string }>;
  __retiredKeyValueStore: { present: boolean };
  __failNext: (message: string | null) => void;
  __reset: () => void;
};

/** What the released build keeps: a signed-in account, its session, its wallet, a ledger. */
const RELEASED: Record<string, string> = {
  "@anchat:auth_state": JSON.stringify({
    status: "authenticated",
    userId: "user-1",
    rootId: "root-1",
    walletAddress: "So1Address",
    chainType: "solana",
  }),
  "anchat-active-wallet-v5": "root-1",
  "anchat-device-accounts-v5": JSON.stringify([{ rootId: "root-1" }, { rootId: "root-2" }]),
  "@network/sdk:acct:root-1:jwt": "header.payload.signature",
  "@network/sdk:acct:root-1:deviceId": "",
  "wallet_root-1:data": JSON.stringify({ accounts: [1, 2, 3], note: "ünïcødé ✓ 🙂" }),
  "@anchat:pending-purge:v1": JSON.stringify({ "root-9": { armedAt: 1 } }),
  "@anchat:link-previews": "off",
};

function seedReleased(): void {
  for (const [k, v] of Object.entries(RELEASED)) retiredStore().set(k, v);
}

async function contents(store: {
  getAllKeys(): Promise<readonly string[]>;
  multiGet(keys: readonly string[]): Promise<readonly [string, string | null][]>;
}): Promise<Record<string, string | null>> {
  return Object.fromEntries(await store.multiGet([...(await store.getAllKeys())].sort()));
}

/** A connection that rewrites what one carry-over INSERT binds: the copy then differs from the source. */
function corruptFirstCarry() {
  let done = false;
  return (c: PhoneStoreConnection): PhoneStoreConnection => ({
    ...c,
    runAsync: async (sql, params) => {
      if (!done && sql.startsWith("INSERT INTO kv") && params && params.length > 2) {
        done = true;
        return c.runAsync(sql, [...params.slice(0, -1), "altered"]);
      }
      return params === undefined ? c.runAsync(sql) : c.runAsync(sql, params);
    },
  });
}

/** A connection that fails the carry-over's read-back once: the copy is written, never checked. */
function cutAfterCopy() {
  let done = false;
  return (c: PhoneStoreConnection): PhoneStoreConnection => ({
    ...c,
    getAllAsync: async <T>(sql: string, params?: string[]) => {
      if (!done && sql === "SELECT k, v FROM kv") {
        done = true;
        throw new Error("the app was killed here");
      }
      return params === undefined ? c.getAllAsync<T>(sql) : c.getAllAsync<T>(sql, params);
    },
  });
}

beforeAll(() => probeBinary("cipher"), 300_000);
beforeEach(() => {
  freshPhone();
  notifyStub.__reset();
});
afterEach(() => closeAllProbes());
afterAll(() => removeNodeFsRoot());

describe("the first open after the update", () => {
  it("carries every key and value, then removes the old storage", async () => {
    seedReleased();
    const { store, lines } = launchPhoneStore();
    expect(await contents(store)).toEqual(RELEASED);
    // The person stays signed in: who it is reads back exactly.
    expect(await store.getItem("@anchat:auth_state")).toBe(RELEASED["@anchat:auth_state"]);
    expect(retiredStore().size).toBe(0);
    expect(lines.find(([m]) => m === "phone_store.opened")?.[1]).toMatchObject({
      carriedRows: Object.keys(RELEASED).length,
      rows: Object.keys(RELEASED).length,
    });
  });

  it("removes nothing when the copy does not read back as it was, and says so by name", async () => {
    seedReleased();
    const { store } = launchPhoneStore({ wrap: corruptFirstCarry() });
    // MUTATION: no comparison (or the old storage removed before it) — the original is gone and
    // the copy holds a value that was never written.
    await expect(store.ready()).rejects.toThrow("phone_store.carry_mismatch");
    expect(Object.fromEntries(retiredStore())).toEqual(RELEASED);

    // The next launch carries it whole.
    expect(await contents(launchPhoneStore().store)).toEqual(RELEASED);
  });

  it("killed half way, starts over at the next launch: nothing of the cut copy survives it", async () => {
    seedReleased();
    retiredStore().set("@anchat:gone-before-next-launch", "x");
    await expect(launchPhoneStore({ wrap: cutAfterCopy() }).store.ready()).rejects.toThrow(
      "the app was killed here",
    );
    expect(retiredStore().size).toBe(Object.keys(RELEASED).length + 1);

    // Between the two launches the old storage changed (it is still the truth).
    retiredStore().delete("@anchat:gone-before-next-launch");
    retiredStore().set("@anchat:link-previews", "on");
    const next = launchPhoneStore();
    // MUTATION: the table not emptied first — the key the cut copy wrote survives.
    expect(await contents(next.store)).toEqual({ ...RELEASED, "@anchat:link-previews": "on" });
    expect(retiredStore().size).toBe(0);
  });

  it("skips a value that vanished between listing the keys and reading them", async () => {
    const vanishing: RetiredStorage = {
      getAllKeys: async () => ["kept", "vanished"],
      multiGet: async keys => keys.map(k => [k, k === "kept" ? "v" : null] as const),
      remove: async () => undefined,
    };
    const { store } = launchPhoneStore({ platform: { retired: async () => vanishing } });
    expect(await contents(store)).toEqual({ kept: "v" });
  });

  it("leaves out a value the old storage itself refuses, counts it, and completes", async () => {
    // On Android one value past the cursor window fails every read of the batch it is in; it
    // was unreadable to the build before too.
    const keys = Array.from({ length: 120 }, (_, i) => `k${i}`);
    let removed = false;
    const oneTooBig: RetiredStorage = {
      getAllKeys: async () => keys,
      multiGet: async ks => {
        if (ks.includes("k77")) throw new Error("Row too big to fit into CursorWindow");
        return ks.map(k => [k, `v-${k}`] as const);
      },
      remove: async () => void (removed = true),
    };
    const { store, lines } = launchPhoneStore({ platform: { retired: async () => oneTooBig } });
    // MUTATION: the batch's failure thrown — the open fails at every launch, for good.
    const held = await contents(store);
    expect(Object.keys(held)).toHaveLength(119);
    expect(held.k77).toBeUndefined();
    expect(held.k76).toBe("v-k76");
    expect(held.k78).toBe("v-k78");
    expect(removed).toBe(true);
    // Counted, never named.
    expect(lines).toContainEqual(["phone_store.carry_unreadable", { count: 1 }]);
    expect(JSON.stringify(lines)).not.toContain("k77");
  });

  it("fails the open by name, and removes nothing, when the account registry is refused", async () => {
    seedReleased();
    let removed = false;
    const registryRefused: RetiredStorage = {
      getAllKeys: async () => [...retiredStore().keys()],
      multiGet: async ks => {
        if (ks.includes("anchat-device-accounts-v5")) throw new Error("disk I/O error");
        return ks.map(k => [k, retiredStore().get(k) ?? null] as const);
      },
      remove: async () => void (removed = true),
    };
    const { store } = launchPhoneStore({ platform: { retired: async () => registryRefused } });
    // MUTATION: an essential key left out — the registry reads as empty, the launch sweeps erase
    //   every account's files, and the retired storage that still held it is removed.
    await expect(store.ready()).rejects.toThrow("phone_store.carry_refused");
    expect(removed).toBe(false);
    expect(Object.fromEntries(retiredStore())).toEqual(RELEASED);
  });

  it("holds every key a sign-out keeps, or says why the open may go on without it", () => {
    // A key a sign-out keeps is one whose loss is felt. Each is essential, or one of these, whose
    // absence only asks or shows something again.
    const mayBeLeftOut = new Set([
      PERMISSIONS_SETUP_PREFIX, // "Set up your phone" is shown again
      PENDING_WELCOME_PREFIX, // the trial welcome is shown again
      DEVICE_USED_TOLD_PREFIX, // the trial's use of this device is told again
      INTRO_OFFER_SEEN_PREFIX, // the store's offer is shown again
      "@anchat:pending-txs:v2:", // a send in flight is no longer listed; the chain holds it
      // Written first by the phone store: the retired storage never held it.
      "anchat-device-attributes-v1",
    ]);
    for (const prefix of KEPT_PREFIXES) {
      expect([prefix, mayLeaveOut(`${prefix}x`)]).toEqual([prefix, mayBeLeftOut.has(prefix)]);
    }
    for (const key of Object.keys(RELEASED).filter(k => k !== "@anchat:link-previews")) {
      expect([key, mayLeaveOut(key)]).toEqual([key, false]);
    }
    expect(mayLeaveOut("@anchat:wallet-nfts:v3:0:So1Address")).toBe(true);
  });

  it("fails the open, and removes nothing, when the old storage fails as a whole", async () => {
    const keys = Array.from({ length: 120 }, (_, i) => `k${i}`);
    let failing = false;
    let removed = false;
    // The first batch reads; then every read fails, key by key too.
    const dies: RetiredStorage = {
      getAllKeys: async () => keys,
      multiGet: async ks => {
        if (failing) throw new Error("disk I/O error");
        failing = true;
        return ks.map(k => [k, `v-${k}`] as const);
      },
      remove: async () => void (removed = true),
    };
    // MUTATION: no proof the storage still answers — 70 keys read as refused, the rest carried,
    //   and the old storage removed with them.
    await expect(
      launchPhoneStore({ platform: { retired: async () => dies } }).store.ready(),
    ).rejects.toThrow("disk I/O error");
    expect(removed).toBe(false);

    const never: RetiredStorage = {
      getAllKeys: async () => ["only"],
      multiGet: async () => {
        throw new Error("disk I/O error");
      },
      remove: async () => void (removed = true),
    };
    await expect(
      launchPhoneStore({ platform: { retired: async () => never } }).store.ready(),
    ).rejects.toThrow("disk I/O error");
    expect(removed).toBe(false);
  });

  it("reads a key that failed once again: a refusal that does not repeat is not the key's", async () => {
    let failures = 0;
    const once: RetiredStorage = {
      getAllKeys: async () => ["a", "b"],
      multiGet: async ks => {
        if (ks.includes("b") && failures < 2) {
          failures += 1;
          throw new Error("busy");
        }
        return ks.map(k => [k, `v-${k}`] as const);
      },
      remove: async () => undefined,
    };
    const { store } = launchPhoneStore({ platform: { retired: async () => once } });
    expect(await contents(store)).toEqual({ a: "v-a", b: "v-b" });
  });

  it("on a fresh install carries nothing, removes the empty old storage, and marks both", async () => {
    const first = launchPhoneStore();
    expect(await first.store.getAllKeys()).toEqual([]);
    expect(first.retiredLoads()).toBe(1);
    const second = launchPhoneStore();
    await second.store.ready();
    expect(second.retiredLoads()).toBe(0);
  });
});

describe("every later open", () => {
  it("carries nothing and does not load the old storage, and keeps what was written since", async () => {
    seedReleased();
    const first = launchPhoneStore();
    await first.store.setItem("@anchat:written-after", "since");
    // What an older build might leave again: it must not come back over the store.
    retiredStore().set("@anchat:auth_state", "stale");

    const second = launchPhoneStore();
    // MUTATION: the marks not read — the carry runs again, empties the table, and copies the
    // stale value over the store: the person's session and what was written since are gone.
    expect(await second.store.getItem("@anchat:written-after")).toBe("since");
    expect(await second.store.getItem("@anchat:auth_state")).toBe(RELEASED["@anchat:auth_state"]);
    expect(second.retiredLoads()).toBe(0);
  });
});

describe("removing the old storage", () => {
  it("on Android deletes its database natively, not only its rows", async () => {
    seedReleased();
    notifyStub.__retiredKeyValueStore.present = true;
    const { store } = launchPhoneStore({ os: "android" });
    expect(await contents(store)).toEqual(RELEASED);
    expect(notifyStub.__calls.map(c => c.call)).toEqual(["eraseRetiredKeyValueStore"]);
    expect(notifyStub.__retiredKeyValueStore.present).toBe(false);
    // MUTATION: the library's clear on Android — rows gone, values left on the file's free pages.
    expect(retiredStore().size).toBe(Object.keys(RELEASED).length);
  });

  it("that fails does not fail the open; it is said, and tried again at the next open", async () => {
    seedReleased();
    notifyStub.__failNext("the file is busy");
    const first = launchPhoneStore({ os: "android" });
    // MUTATION: the failure thrown — the person looks signed out though the copy is whole.
    expect(await first.store.getItem("@anchat:auth_state")).toBe(RELEASED["@anchat:auth_state"]);
    expect(first.lines.map(([m]) => m)).toContain("phone_store.retired_storage_kept");

    const second = launchPhoneStore({ os: "android" });
    await second.store.ready();
    expect(second.retiredLoads()).toBe(1);
    expect(notifyStub.__calls.map(c => c.call)).toEqual([
      "eraseRetiredKeyValueStore",
      "eraseRetiredKeyValueStore",
    ]);
    // The copy was not made twice: what the store held is what it holds.
    expect(await contents(second.store)).toEqual(RELEASED);

    const third = launchPhoneStore({ os: "android" });
    await third.store.ready();
    expect(third.retiredLoads()).toBe(0);
  });
});

describe("the key lost after the carry-over", () => {
  it("is said by name, and nothing is carried again or made", async () => {
    seedReleased();
    await launchPhoneStore().store.ready();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const secure = require("expo-secure-store") as { __store: Map<string, string> };
    secure.__store.delete("anchat-phone-store-key-v1");
    const { store } = launchPhoneStore();
    await expect(store.ready()).rejects.toThrow("phone_store.key_lost");
    expect(secure.__store.has("anchat-phone-store-key-v1")).toBe(false);
  });
});
