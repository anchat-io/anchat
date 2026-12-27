/**
 * Forget, for an account nobody can sign in to on this phone (`forgetUnsignedAccount.ts`): the
 * words prompt a tap opened for an account whose key is gone and whose seed cannot bring it back.
 *
 * Held on the real erase (SeedStorage, `eraseRootFromDevice`, the purge and erase ledgers, the
 * sweeps by account) over the secure-store, phone-store and device-key stubs and an in-memory file
 * system:
 *   1. every item of the forgotten account is gone; every item of the other account is exactly as
 *      it was, the device's wallet password with them; no network call is made;
 *   2. its directories are armed before anything is deleted: killed before they went, the retry
 *      finishes them;
 *   3. a user id that cannot be read erases nothing;
 *   4. an import cut short (a root listed with no account) is left to the launch's orphan sweep;
 *   5. the remaining accounts are answered; with none left, the last account record goes;
 *   6. by the ids alone: no other account's names are opened (no history-key read), and the
 *      accounts are read once after the erase, for every sweep and the accounts left.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
jest.mock("expo-image", () => ({
  Image: { clearDiskCache: async () => true, clearMemoryCache: async () => true },
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import * as FileSystem from "expo-file-system/legacy";
import type { MemoryFs } from "../helpers/memoryFs";

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { setAuthOrigin } from "@/features/auth/appLock/authOrigin";
import { getAppLockSettings, setAppLockSettings } from "@/features/auth/appLock/appLockSettings";
import {
  appForgetUnsignedDeps,
  forgetUnsignedAccount,
  type ForgetUnsignedAccountDeps,
} from "@/features/settings/services/forgetUnsignedAccount";
import { retryPendingAccountErases } from "@/features/settings/services/owedAccountErase";
import { GROUP_KEY_LIST_KEY } from "@/data/crypto/keys/groupKeyListKey";
import { LAST_ACCOUNT_KEY } from "@/features/auth/services/lastAccount";
import { resolveProfileDirectory } from "@/infrastructure/db/LocalDb";
import { mediaRootFor, outgoingRootFor, pickerAvatarDirFor } from "@/shared/mediaPaths";
import { __resetPurgeLedgerChainForTests, listPendingErases } from "@/shared/purgeLedger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { forgetDeviceRegistry, storedDeviceRoots } from "../helpers/deviceRegistry";

const fs = FileSystem as unknown as MemoryFs;
const phone = AsyncStorage as unknown as { __store: Map<string, string> };
const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (m: string | null, only?: string | null) => void;
  __failDeletes: (m: string | null, only?: string | null) => void;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const deviceKey = require("anchat-device-key") as {
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
  historyKeyRead: (id: string) => Promise<Uint8Array | null>;
};

const A = { rootId: "aaaa000000000001", userId: "ua-1111" };
const B = { rootId: "bbbb000000000002", userId: "ub-2222" };
const CUT_SHORT = "cccc000000000003";
const WALLET_PASSWORD = "anchat-wallet-key";

/** What a signed-out account leaves on the phone, every kind the erase knows by its ids. */
async function account(a: { rootId: string; userId: string }, b: number): Promise<void> {
  await SeedStorage.saveSeed(a.rootId, new Uint8Array(64).fill(b));
  // With its names, sealed under its history key, as a signed-in account leaves them.
  await SeedStorage.registerDeviceAccount({
    rootId: a.rootId,
    userId: a.userId,
    username: `name-${b}`,
    solAddress: `So1address${b}`,
  });
  await setAuthOrigin(a.rootId, "mnemonic");
  await setAppLockSettings(a.rootId, { ...(await getAppLockSettings(a.rootId)), method: "pin" });
  secure.__store.set(`net_sdk_${a.rootId}_refreshToken`, `refresh-${b}`);
  // Its session slot in the phone store: the SDK's rows, and one an older build kept beside them.
  phone.__store.set(`@network/sdk:acct:${a.rootId}:jwt`, `jwt-${b}`);
  phone.__store.set(`@network/sdk:acct:${a.rootId}:deviceId`, `device-${b}`);
  phone.__store.set(`@network/sdk:acct:${a.rootId}:refreshToken`, "");
  const groupKey = `anchat-group-key-v4-${a.rootId}_group${b}`;
  secure.__store.set(groupKey, `group-key-${b}`);
  const list = JSON.parse(phone.__store.get(GROUP_KEY_LIST_KEY) ?? "[]") as string[];
  phone.__store.set(GROUP_KEY_LIST_KEY, JSON.stringify([...list, groupKey]));
  for (const path of [
    `${resolveProfileDirectory(a.userId)}db.sqlite`,
    `${mediaRootFor(a.userId)}attachments/a.jpg`,
    `${outgoingRootFor(a.userId)}att-1.bin`,
    `${pickerAvatarDirFor(a.rootId)}avatar.enc`,
  ]) {
    await FileSystem.makeDirectoryAsync(path.slice(0, path.lastIndexOf("/") + 1), {
      intermediates: true,
    });
    await FileSystem.writeAsStringAsync(path, `AA${b}=`);
  }
}

/** A phone with two accounts (A has no wallet data any more), an import cut short, the password. */
async function phoneWithTwoAccounts(): Promise<void> {
  await account(A, 1);
  await account(B, 2);
  phone.__store.set(`wallet_${B.rootId}:data`, "sealed-vault-b");
  await SeedStorage.saveSeed(CUT_SHORT, new Uint8Array(64).fill(3));
  secure.__store.set(WALLET_PASSWORD, "device-password");
  phone.__store.set(LAST_ACCOUNT_KEY, JSON.stringify(B));
}

/** Everything the phone holds, by name: secure items, phone-store rows, files, history keys. */
function everything(): Map<string, string> {
  const all = new Map<string, string>();
  for (const [k, v] of secure.__store) all.set(`secure:${k}`, v);
  for (const [k, v] of phone.__store) all.set(`phone:${k}`, v);
  for (const [k, v] of fs.__files) all.set(`file:${k}`, v);
  for (const [k, v] of deviceKey.__historyKeys())
    all.set(`history:${k}`, Buffer.from(v).toString("hex"));
  return all;
}

/** The entries that name `who` (its root id or user id) in their name or value. */
const naming = (all: Map<string, string>, who: { rootId: string; userId: string }) =>
  [...all].filter(([k, v]) => [k, v].some(s => s.includes(who.rootId) || s.includes(who.userId)));

/** What is left of `who`: every entry that names it, its session slot's rows too, blank or not. */
const leftOf = (all: Map<string, string>, who: { rootId: string; userId: string }) =>
  naming(all, who).map(([k]) => k);

/** The items that list every account, each checked apart: they named A, and now name B alone. */
const LISTS = [
  `phone:${GROUP_KEY_LIST_KEY}`,
  "phone:anchat-device-attributes-v1",
  "secure:anchat-device-roots-v1",
];

/** The entries that name neither A nor list every account. */
const others = (all: Map<string, string>) =>
  new Map(
    [...all].filter(
      ([k, v]) =>
        !LISTS.includes(k) && ![k, v].some(s => s.includes(A.rootId) || s.includes(A.userId)),
    ),
  );

const fetchSpy = jest.fn(() => {
  throw new Error("a Forget with no key makes no network call");
});

beforeAll(() => runRngHealthCheck());
beforeEach(async () => {
  phone.__store.clear();
  secure.__store.clear();
  fs.__reset();
  deviceKey.__resetHistory();
  forgetDeviceRegistry();
  secure.__failReads(null);
  secure.__failDeletes(null);
  __resetPurgeLedgerChainForTests();
  fetchSpy.mockClear();
  (globalThis as { fetch?: unknown }).fetch = fetchSpy;
});

describe("1. one account goes, the other stays exactly as it was", () => {
  it("every A item gone, every B item byte-identical, the device password kept, no network", async () => {
    await phoneWithTwoAccounts();
    const before = everything();
    // The control: A's items are there to be erased, its session slot's rows with them.
    expect(naming(before, A).length).toBeGreaterThan(8);
    expect(leftOf(before, A)).toContain(`phone:@network/sdk:acct:${A.rootId}:jwt`);

    const outcome = await forgetUnsignedAccount(A.rootId);

    expect(outcome.kind).toBe("forgotten");
    const after = everything();
    // MUTATION: a step of the erase dropped — an item of A outlives its Forget.
    // MUTATION: the session slot's rows written empty, not removed — their names keep A's root id.
    expect(leftOf(after, A)).toEqual([]);
    // MUTATION: a sweep by the wrong list — B's keys, files or wallet data go with A.
    expect(others(after)).toEqual(others(before));
    expect(after.get(`secure:${WALLET_PASSWORD}`)).toBe("device-password");
    expect(await PrefixedHasWallet(B.rootId)).toBe(true);
    expect(storedDeviceRoots()).toEqual([B.rootId, CUT_SHORT]);
    expect(JSON.parse(after.get(`phone:${GROUP_KEY_LIST_KEY}`) ?? "")).toEqual([
      `anchat-group-key-v4-${B.rootId}_group2`,
    ]);
    expect(Object.keys(JSON.parse(after.get("phone:anchat-device-attributes-v1") ?? ""))).toEqual([
      B.rootId,
    ]);
    expect((await SeedStorage.readDeviceAccountsStrict()).map(a => [a.rootId, a.userId])).toEqual([
      [B.rootId, B.userId],
    ]);
    expect(await listPendingErases()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers the accounts left, and keeps the last account record that names one", async () => {
    await phoneWithTwoAccounts();
    const outcome = await forgetUnsignedAccount(A.rootId);
    expect(outcome.kind === "forgotten" && outcome.remaining?.map(a => a.rootId)).toEqual([
      B.rootId,
    ]);
    expect(phone.__store.get(LAST_ACCOUNT_KEY)).toBe(JSON.stringify(B));
  });
});

/** Whether the phone store holds wallet data for `rootId`. */
async function PrefixedHasWallet(rootId: string): Promise<boolean> {
  const { PrefixedWalletStorage } = await import("@/infrastructure/sdk/PrefixedWalletStorage");
  return PrefixedWalletStorage.hasWalletData(rootId);
}

describe("2. the directories are a debt before the first delete", () => {
  it("killed before the directories went: still owed, and the retry finishes them", async () => {
    await phoneWithTwoAccounts();
    const killed = new Error("process killed");
    const deps: ForgetUnsignedAccountDeps = {
      ...appForgetUnsignedDeps(),
      settleDirectories: async () => {
        throw killed;
      },
    };
    await forgetUnsignedAccount(A.rootId, deps);
    // The root is gone, its directories are not yet, and they are owed.
    expect(storedDeviceRoots()).toEqual([B.rootId, CUT_SHORT]);
    expect(fs.__files.has(`${resolveProfileDirectory(A.userId)}db.sqlite`)).toBe(true);
    expect(await listPendingErases()).toEqual([A.userId]);

    await retryPendingAccountErases(() => false);
    expect(fs.__files.has(`${resolveProfileDirectory(A.userId)}db.sqlite`)).toBe(false);
    expect(fs.__files.has(`${mediaRootFor(A.userId)}attachments/a.jpg`)).toBe(false);
    expect(fs.__files.has(`${resolveProfileDirectory(B.userId)}db.sqlite`)).toBe(true);
    expect(await listPendingErases()).toEqual([]);
  });

  it("armed before the root's erase, settled after it", async () => {
    const calls: string[] = [];
    const deps: ForgetUnsignedAccountDeps = {
      readAccountIds: async () => [A, B],
      armDirectories: async userId => void calls.push(`arm ${userId}`),
      eraseRoot: async rootId => void calls.push(`erase ${rootId}`),
      settleDirectories: async userId => void calls.push(`settle ${userId}`),
      readAccountsAfter: async () => ({ accounts: [], rootIds: [] }),
      sweeps: [{ name: "s", run: async () => void calls.push("sweep") }],
      forgetLastAccountIfGone: async () => void calls.push("last account"),
      now: () => 1,
    };
    await forgetUnsignedAccount(A.rootId, deps);
    // MUTATION: the directories armed after the erase — a kill between them owes them to nobody.
    expect(calls).toEqual([
      `arm ${A.userId}`,
      `erase ${A.rootId}`,
      `settle ${A.userId}`,
      "sweep",
      "last account",
    ]);
  });

  it("a root erase that cannot start says so; the directories stay owed", async () => {
    const deps: ForgetUnsignedAccountDeps = {
      ...appForgetUnsignedDeps(),
      readAccountIds: async () => [A],
      armDirectories: async () => undefined,
      eraseRoot: async () => {
        throw new Error("ledger refused");
      },
      settleDirectories: jest.fn(),
    };
    expect(await forgetUnsignedAccount(A.rootId, deps)).toEqual({ kind: "failed", step: "root" });
    expect(deps.settleDirectories).not.toHaveBeenCalled();
  });
});

describe("3. a user id that cannot be read", () => {
  it("erases nothing, and says which step", async () => {
    await phoneWithTwoAccounts();
    const before = everything();
    secure.__failReads("refused", "anchat-device-account-profile-");
    try {
      // MUTATION: erased without the user id — the directories never armed.
      expect(await forgetUnsignedAccount(A.rootId)).toEqual({ kind: "failed", step: "user_id" });
    } finally {
      secure.__failReads(null);
    }
    expect(everything()).toEqual(before);
    // The control: the same Forget, readable, erases A.
    expect((await forgetUnsignedAccount(A.rootId)).kind).toBe("forgotten");
    expect(leftOf(everything(), A)).toEqual([]);
  });
});

describe("4. not the orphan-seed sweep", () => {
  it("an import cut short stays listed with its seed", async () => {
    await phoneWithTwoAccounts();
    await forgetUnsignedAccount(A.rootId);
    // MUTATION: the orphan-seed sweep run here — beside an import that may be writing.
    expect(storedDeviceRoots()).toContain(CUT_SHORT);
    expect(await SeedStorage.seedPresentStrict(CUT_SHORT)).toBe(true);
    // The device-key sweep neither: it opens every account's names; the erase removed this
    // account's key by its own address.
    expect(appForgetUnsignedDeps().sweeps.map(s => s.name)).toEqual([
      "picker-avatars",
      "group-keys",
    ]);
  });
});

describe("5. the last account", () => {
  it("with none left, the record goes", async () => {
    await account(A, 1);
    phone.__store.set(LAST_ACCOUNT_KEY, JSON.stringify(B));
    const outcome = await forgetUnsignedAccount(A.rootId);
    expect(outcome).toEqual({ kind: "forgotten", remaining: [] });
    // It named an account no longer here.
    expect(phone.__store.has(LAST_ACCOUNT_KEY)).toBe(false);
  });
});

describe("6. by the ids alone", () => {
  /** The roots whose history key is read while `run` runs. */
  async function historyReadsDuring(run: () => Promise<unknown>): Promise<string[]> {
    const read = deviceKey.historyKeyRead;
    const roots: string[] = [];
    deviceKey.historyKeyRead = async id => {
      roots.push(id);
      return read(id);
    };
    try {
      await run();
    } finally {
      deviceKey.historyKeyRead = read;
    }
    return roots;
  }

  it("opens no account's names but the forgotten one's own address, and none with it cached", async () => {
    await phoneWithTwoAccounts();
    // The control: the names are sealed, and the named list opens each account's.
    expect(await historyReadsDuring(() => SeedStorage.readDeviceAccountsStrict())).toEqual([
      expect.stringContaining(A.rootId),
      expect.stringContaining(B.rootId),
    ]);
    // MUTATION: a named read of the list anywhere on the Forget — the app lock's presence check,
    //   the device key's address, a sweep, the accounts left — opens B's names.
    const reads = await historyReadsDuring(() => forgetUnsignedAccount(A.rootId));
    expect(reads.filter(r => !r.includes(A.rootId))).toEqual([]);
    // Its address, read from its own entry (no cache here): once.
    expect(reads).toHaveLength(1);
  });

  it("with the forgotten account's address cached: no history key is read at all", async () => {
    await phoneWithTwoAccounts();
    phone.__store.set(
      `@anchat:wallet-addresses:v1:${A.rootId}`,
      JSON.stringify({ sol: "So1address1" }),
    );
    expect(await historyReadsDuring(() => forgetUnsignedAccount(A.rootId))).toEqual([]);
    expect(leftOf(everything(), A)).toEqual([]);
  });

  it("reads the accounts once after the erase, for every sweep and the accounts left", async () => {
    const reads: string[] = [];
    const deps: ForgetUnsignedAccountDeps = {
      readAccountIds: async () => [A, B],
      armDirectories: async () => undefined,
      eraseRoot: async () => void reads.push("erase"),
      settleDirectories: async () => undefined,
      readAccountsAfter: async () => {
        reads.push("read");
        return { accounts: [B], rootIds: [B.rootId] };
      },
      sweeps: [
        { name: "one", run: async known => void reads.push(`one ${(await known()).join()}`) },
        { name: "two", run: async known => void reads.push(`two ${(await known()).join()}`) },
      ],
      forgetLastAccountIfGone: async () => undefined,
      now: () => 1,
    };
    const outcome = await forgetUnsignedAccount(A.rootId, deps);
    // MUTATION: a read per sweep, or another for the accounts left.
    expect(reads).toEqual(["erase", "read", `one ${B.rootId}`, `two ${B.rootId}`]);
    expect(outcome).toEqual({ kind: "forgotten", remaining: [B] });
  });

  it("accounts left that cannot be read are untold, never none: the last account record stays", async () => {
    const deps: ForgetUnsignedAccountDeps = {
      ...appForgetUnsignedDeps(),
      readAccountIds: async () => [A],
      armDirectories: async () => undefined,
      eraseRoot: async () => undefined,
      settleDirectories: async () => undefined,
      readAccountsAfter: async () => {
        throw new Error("registry unreadable");
      },
      forgetLastAccountIfGone: jest.fn(),
    };
    // MUTATION: an unreadable list answered as none — the welcome shown, the last record dropped.
    expect(await forgetUnsignedAccount(A.rootId, deps)).toEqual({
      kind: "forgotten",
      remaining: null,
    });
    expect(deps.forgetLastAccountIfGone).not.toHaveBeenCalled();
  });
});
