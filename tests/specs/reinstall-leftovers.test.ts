/**
 * The iPhone reinstall rule: what an app deleted and installed again finds of itself in the
 * Keychain is erased (`reinstallLeftovers.ts`).
 *
 * Deleting the app deletes its files and keeps its Keychain items. Installed again, the phone
 * store is made under the key item that stayed (the engine's mark), `Documents/profiles/` is
 * empty, and the list of roots still names every account the phone had. Every listed root —
 * created, typed or linked here alike — goes through the durable erase, its list entry last, and
 * the mark is cleared last. The real SeedStorage, the real erase (`purgeWalletArtifactsDurable`)
 * and its ledger, over the secure-store and phone-store stubs and an in-memory file system.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import * as FileSystem from "expo-file-system/legacy";

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { DEVICE_ROOTS_ITEM, forgetDeviceRootsCopy } from "@/data/crypto/mnemonic/deviceRoots";
import { retryPendingPurges } from "@/features/settings/services/walletArtifacts";
import { setAuthOrigin } from "@/features/auth/appLock/authOrigin";
import { getAppLockSettings, setAppLockSettings } from "@/features/auth/appLock/appLockSettings";
import { listPendingPurges } from "@/shared/purgeLedger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import {
  appReinstallRuleDeps,
  eraseReinstallLeftovers,
  type ReinstallRuleDeps,
} from "@/providers/reinstallLeftovers";
import { forgetDeviceRegistry, storedDeviceRoots } from "../helpers/deviceRegistry";

const phone = AsyncStorage as unknown as { __store: Map<string, string>; __marks: Set<string> };
const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failDeletes: (m: string | null, only?: string | null) => void;
  __failReads: (m: string | null, only?: string | null) => void;
};
const MARK = "made_under_kept_key";
const SEED = (r: string) => `anchat-seed-v5_${r}`;
const seed = (b: number) => new Uint8Array(64).fill(b);
const PROFILES = `${FileSystem.documentDirectory}profiles/`;

beforeAll(() => runRngHealthCheck());
beforeEach(async () => {
  phone.__store.clear();
  phone.__marks.clear();
  secure.__store.clear();
  forgetDeviceRegistry();
  secure.__failDeletes(null);
  secure.__failReads(null);
  await FileSystem.deleteAsync(PROFILES, { idempotent: true });
});
afterEach(() => jest.restoreAllMocks());

/** The phone before the app was deleted: three accounts, made three ways, and one import cut short. */
async function phoneThatHadAccounts(): Promise<void> {
  for (const [rootId, b] of [
    ["created-a", 1],
    ["typed-b", 2],
    ["linked-c", 3],
  ] as const) {
    await SeedStorage.saveSeed(rootId, seed(b));
    await SeedStorage.registerDeviceAccount({ rootId, userId: `u-${rootId}` });
    // Its App Lock and its session slot, as a signed-in account leaves them.
    await setAuthOrigin(rootId, "mnemonic");
    await setAppLockSettings(rootId, { ...(await getAppLockSettings(rootId)), method: "pin" });
    secure.__store.set(`net_sdk_${rootId}_refreshToken`, "refresh-token");
  }
  await SeedStorage.saveSeed("cut-short-d", seed(4));
}

/** The secure-store items whose name holds `root`. */
const namingRoot = (root: string) => [...secure.__store.keys()].filter(k => k.includes(root));

/** Deleted and installed again: the files and the phone store gone, the Keychain kept, marked. */
function reinstalled(): void {
  phone.__store.clear();
  phone.__marks.add(MARK);
  forgetDeviceRootsCopy();
}

const ROOTS = ["created-a", "typed-b", "linked-c", "cut-short-d"];

async function expectErased(): Promise<void> {
  expect(storedDeviceRoots()).toEqual([]);
  // Nothing of any listed root is left in the secure store: no seed, no key, no profile item, no
  // App Lock item (applock.*), no session slot of the SDK (net_sdk_*).
  // MUTATION: the lock and the session slot not cleared — an erased root's PIN and refresh token
  // outlive it.
  for (const r of ROOTS) expect([r, namingRoot(r)]).toEqual([r, []]);
  for (const r of ROOTS) expect(secure.__store.has(SEED(r))).toBe(false);
  expect(
    [...secure.__store.keys()].filter(k => k.startsWith("anchat-device-account-profile-")),
  ).toEqual([]);
  expect(phone.__marks.has(MARK)).toBe(false);
  expect(await SeedStorage.readDeviceAccountsStrict()).toEqual([]);
}

describe("the rule", () => {
  it("no mark: nothing is read, nothing erased", async () => {
    await phoneThatHadAccounts();
    phone.__store.clear();
    forgetDeviceRootsCopy();
    // MUTATION: run without the mark — a phone store lost beside its accounts erases them all.
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("none");
    expect(storedDeviceRoots()).toEqual(ROOTS);
  });

  it("marked, with profiles/ holding an account's database: not a reinstall — nothing erased, mark cleared", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    await FileSystem.makeDirectoryAsync(`${PROFILES}u-created-a/`, { intermediates: true });
    await FileSystem.writeAsStringAsync(`${PROFILES}u-created-a/db.sqlite`, "sealed");
    // MUTATION: profiles/ not asked — a store remade beside the databases erases every account.
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("not_reinstall");
    expect(storedDeviceRoots()).toEqual(ROOTS);
    expect(await SeedStorage.hasSeed("created-a")).toBe(true);
    expect(phone.__marks.has(MARK)).toBe(false);
  });

  it("a reinstall: every listed root is erased alike, each unlisted last, the mark cleared last", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    const events: string[] = [];
    const set = SecureStore.setItemAsync;
    const del = SecureStore.deleteItemAsync;
    jest.spyOn(SecureStore, "setItemAsync").mockImplementation(async (k, v, o) => {
      if (k === DEVICE_ROOTS_ITEM) events.push(`unlist ${JSON.stringify(JSON.parse(v))}`);
      return set(k, v, o);
    });
    jest.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async (k, o) => {
      if (k.startsWith("anchat-seed-v5_") && !k.endsWith("-migrating")) {
        events.push(`seed ${k.slice("anchat-seed-v5_".length)}`);
      }
      return del(k, o);
    });
    const clear = phone.__marks.delete.bind(phone.__marks);
    jest.spyOn(phone.__marks, "delete").mockImplementation(k => {
      events.push("mark cleared");
      return clear(k);
    });

    // MUTATION: a "typed here" fact — an account created here is kept, its keys for good.
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    expect(events).toEqual([
      "seed created-a",
      'unlist ["typed-b","linked-c","cut-short-d"]',
      "seed typed-b",
      'unlist ["linked-c","cut-short-d"]',
      "seed linked-c",
      'unlist ["cut-short-d"]',
      "seed cut-short-d",
      "unlist []",
      "mark cleared",
    ]);
    await expectErased();
    // Nothing owed: every erase finished.
    expect(await listPendingPurges()).toEqual([]);
  });

  it("a list that cannot be read keeps the mark for the next launch and erases nothing; said by name", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    secure.__failReads("locked", DEVICE_ROOTS_ITEM);
    const warn = jest.spyOn(logger, "warn");
    // MUTATION: read as none — the mark cleared over leftovers nobody erased.
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("unread");
    expect(warn).toHaveBeenCalledWith("reinstall.roots_unread", expect.any(Object));
    expect(phone.__marks.has(MARK)).toBe(true);
    secure.__failReads(null);
    expect(storedDeviceRoots()).toEqual(ROOTS);
    // The next launch, unlocked: it runs to the end.
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    await expectErased();
  });

  it("never throws: a failing mark read is said, and the launch goes on", async () => {
    const deps: ReinstallRuleDeps = {
      ...appReinstallRuleDeps(),
      marked: async () => {
        throw new Error("phone store refused");
      },
    };
    expect(await eraseReinstallLeftovers(deps)).toBe("unread");
  });
});

describe("a kill after each step, then a relaunch: the same end state", () => {
  /** Deps whose `step`th call of `purge` never returns: the process killed there. */
  function killedAt(step: number): ReinstallRuleDeps {
    const real = appReinstallRuleDeps();
    let calls = 0;
    return {
      ...real,
      purge: async (rootId, now) => {
        calls += 1;
        if (calls === step) return new Promise<void>(() => undefined);
        return real.purge(rootId, now);
      },
    };
  }

  it.each([1, 2, 3, 4])("killed at root %i", async step => {
    await phoneThatHadAccounts();
    reinstalled();
    const killed = eraseReinstallLeftovers(killedAt(step));
    await new Promise(r => setTimeout(r, 20));
    void killed;
    // Relaunch: a new process, the mark still there.
    forgetDeviceRootsCopy();
    expect(phone.__marks.has(MARK)).toBe(true);
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    await expectErased();
  });

  it("killed before the mark is cleared: the relaunch finds nothing listed and clears it", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    const deps: ReinstallRuleDeps = {
      ...appReinstallRuleDeps(),
      clearMark: () => new Promise<void>(() => undefined),
    };
    void eraseReinstallLeftovers(deps);
    await new Promise(r => setTimeout(r, 50));
    expect(storedDeviceRoots()).toEqual([]);
    expect(phone.__marks.has(MARK)).toBe(true);
    forgetDeviceRootsCopy();
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    await expectErased();
  });
});

describe("a Keychain delete the phone refuses", () => {
  it("stays owed in the ledger, the mark is cleared, and the retry finishes it", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    secure.__failDeletes("locked", SEED("typed-b"));
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    // MUTATION: the mark kept over a debt — the rule runs again at every launch.
    expect(phone.__marks.has(MARK)).toBe(false);
    expect(await listPendingPurges()).toEqual(["typed-b"]);
    // Still listed: its seed survived, and the list is the only way to find it.
    expect(storedDeviceRoots()).toEqual(["typed-b"]);
    secure.__failDeletes(null);
    await retryPendingPurges();
    expect(await listPendingPurges()).toEqual([]);
    expect(storedDeviceRoots()).toEqual([]);
    expect(await SeedStorage.hasSeed("typed-b")).toBe(false);
  });

  it("a typed import of a root with an owed purge cancels the debt before it writes", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    secure.__failDeletes("locked", SEED("typed-b"));
    await eraseReinstallLeftovers(appReinstallRuleDeps());
    secure.__failDeletes(null);
    expect(await listPendingPurges()).toEqual(["typed-b"]);
    // The person types typed-b's 12 words on the reinstalled phone.
    await SeedStorage.saveSeed("typed-b", seed(2));
    // MUTATION: the debt left — the retry erases the seed just typed.
    expect(await listPendingPurges()).toEqual([]);
    await retryPendingPurges();
    expect(await SeedStorage.hasSeed("typed-b")).toBe(true);
    expect(storedDeviceRoots()).toEqual(["typed-b"]);
  });
});

describe("the erase the rule runs is the durable one every Forget uses", () => {
  it("arms the ledger before each root's erase: a refused delete is owed, never lost", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    // Every delete of linked-c's wrap key refused: its erase cannot finish now.
    secure.__failDeletes("locked", "prekey-wrap-linked-c");
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    // MUTATION: a plain erase — the refused delete is forgotten, the wrap key stays for good.
    expect(await listPendingPurges()).toEqual(["linked-c"]);
    secure.__failDeletes(null);
    await retryPendingPurges();
    expect(await listPendingPurges()).toEqual([]);
    await expectErased();
  });

  it("a process killed inside a root's erase finishes at the next launch", async () => {
    await phoneThatHadAccounts();
    reinstalled();
    // Killed at the wrap key's delete of typed-b: that delete never answers.
    const del = SecureStore.deleteItemAsync;
    jest.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async (k, o) => {
      if (k.includes("prekey-wrap-typed-b")) return new Promise<void>(() => undefined);
      return del(k, o);
    });
    void eraseReinstallLeftovers(appReinstallRuleDeps());
    await new Promise(r => setTimeout(r, 50));
    jest.restoreAllMocks();
    expect(phone.__marks.has(MARK)).toBe(true);
    // The next launch: the mark is still there, the rule runs again from the start.
    forgetDeviceRootsCopy();
    expect(await eraseReinstallLeftovers(appReinstallRuleDeps())).toBe("erased");
    await retryPendingPurges();
    await expectErased();
  });

  it("is never asked on Android: an Android app's secure store goes with the app", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock("react-native", () => ({
        ...jest.requireActual("react-native"),
        Platform: { OS: "android" },
      }));
      /* eslint-disable @typescript-eslint/no-require-imports */
      const freshPhone = require("@react-native-async-storage/async-storage").default as {
        __marks: Set<string>;
      };
      const rule =
        require("@/providers/reinstallLeftovers") as typeof import("@/providers/reinstallLeftovers");
      /* eslint-enable @typescript-eslint/no-require-imports */
      freshPhone.__marks.add(MARK);
      // MUTATION: asked on Android — a restored backup erases every account the phone holds.
      expect(await rule.appReinstallRuleDeps().marked()).toBe(false);
      expect(await rule.eraseReinstallLeftovers(rule.appReinstallRuleDeps())).toBe("none");
    });
    jest.dontMock("react-native");
  });
});
