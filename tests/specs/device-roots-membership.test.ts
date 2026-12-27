/**
 * Which accounts are on this phone is kept beside their keys.
 *
 * The secure store cannot be listed, and the only list of what it holds (the account registry and
 * the seed markers) used to live in the phone store: a phone store lost or made again left the
 * accounts' seeds and keys with nothing naming them, and the launch sweeps erased the accounts'
 * files as "no longer here". The list of roots is now ONE secure-store item (`deviceRoots.ts`),
 * read and written only through `SeedStorage`. Held here:
 *
 *   1. membership survives a phone store wiped or made new (missing, zero bytes: read as empty);
 *   2. the safe side: attributes naming a root the list lacks are a list lost — the strict reads
 *      throw and the sweeps erase nothing;
 *   3. the migration of the old list, with no mark, cut at each step, ends in the same state;
 *   4. the orders: listed first (`saveSeed`, `registerDeviceAccount`), unlisted last (the erase), under
 *      a crash at each write;
 *   5. an import cut short is still cleared by the orphan-seed sweep; the old seed markers fold in;
 *   6. read once per process, in parallel with the phone store, and said with its time;
 *   7. every reader goes through SeedStorage.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";

import { SeedStorage, DeviceRootsLostError } from "@/data/crypto/mnemonic/SeedStorage";
import { DEVICE_ROOTS_ITEM, forgetDeviceRootsCopy } from "@/data/crypto/mnemonic/deviceRoots";
import {
  purgeWalletArtifacts,
  purgeWalletArtifactsDurable,
  retryPendingPurges,
  sweepOrphanSeeds,
} from "@/features/settings/services/walletArtifacts";
import {
  readAccountIdsOnDevice,
  sweepFilesOfUnknownAccounts,
} from "@/features/settings/services/eraseAccountFiles";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { isLiveImport } from "@/shared/liveImports";
import { logger } from "@/infrastructure/logger";
import { forgetDeviceRegistry, storedDeviceRoots } from "../helpers/deviceRegistry";

const ROOT = join(__dirname, "..", "..");
const LEGACY = "anchat-device-accounts-v5";
const ATTRS = "anchat-device-attributes-v1";
const PROFILE = (r: string) => `anchat-device-account-profile-${r}`;
const SEED = (r: string) => `anchat-seed-v5_${r}`;

const phone = AsyncStorage as unknown as {
  __store: Map<string, string>;
  __opened: { tablesNew: boolean | null };
};
const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failWrites: (m: string | null, only?: string | null) => void;
  __failDeletes: (m: string | null, only?: string | null) => void;
  __failReads: (m: string | null, only?: string | null) => void;
};
const seed = (b: number) => new Uint8Array(64).fill(b);

/** Wipes the phone store as a reset or a lost file would: every row gone, the secure store kept. */
const wipePhoneStore = () => phone.__store.clear();

beforeAll(() => runRngHealthCheck());
beforeEach(() => {
  phone.__store.clear();
  phone.__opened.tablesNew = null;
  secure.__store.clear();
  forgetDeviceRegistry();
  secure.__failWrites(null);
  secure.__failDeletes(null);
  secure.__failReads(null);
});
afterEach(() => jest.restoreAllMocks());

async function register(rootId: string, extra: Record<string, unknown> = {}) {
  await SeedStorage.saveSeed(rootId, seed(rootId.length));
  await SeedStorage.registerDeviceAccount({ rootId, userId: `u-${rootId}`, ...extra });
}

/** The secure-store items whose name holds `root`: what of it is still on the phone. */
const namingRoot = (root: string) => [...secure.__store.keys()].filter(k => k.includes(root));

const ids = async () => (await SeedStorage.readDeviceAccountIdsStrict()).map(a => a.rootId);

describe("1. membership survives the phone store", () => {
  it("a phone store wiped (reset, lost, made new) keeps every account listed", async () => {
    await register("root-a", { tier: "VIP" });
    await register("root-b");
    wipePhoneStore();
    // The next process: nothing in memory.
    forgetDeviceRootsCopy();
    // MUTATION: membership read from the phone store — a wiped store lists nobody, and the
    // launch sweeps erase both accounts' files.
    expect(await ids()).toEqual(["root-a", "root-b"]);
    const known = await readAccountIdsOnDevice();
    expect(known.userIds).toEqual(new Set(["u-root-a", "u-root-b"]));
    // The attributes went with the store: the tier is no longer cached, nothing else changed.
    expect((await SeedStorage.readDeviceAccountsStrict())[0].tier).toBeUndefined();
  });

  it("a phone store read as empty (its file missing or zero bytes) erases no listed account's files", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("expo-file-system/legacy");
    await register("root-a");
    const dir = `${fs.documentDirectory}profiles/u-root-a/`;
    await fs.makeDirectoryAsync(dir, { intermediates: true });
    await fs.writeAsStringAsync(`${dir}db.sqlite`, "sealed");
    await fs.makeDirectoryAsync(`${fs.documentDirectory}profiles/u-gone/`, { intermediates: true });
    // The store opens empty: every row read as absent.
    wipePhoneStore();
    forgetDeviceRootsCopy();
    await sweepFilesOfUnknownAccounts(async () => (await readAccountIdsOnDevice()).userIds);
    // MUTATION: membership from the phone store — the account's database erased as unknown.
    expect((await fs.getInfoAsync(`${dir}db.sqlite`)).exists).toBe(true);
    // What no listed account owns still goes.
    expect((await fs.getInfoAsync(`${fs.documentDirectory}profiles/u-gone/`)).exists).toBe(false);
  });

  it("a store made new is said once, by name, when the list names roots", async () => {
    // A launch of its own: the process's first read of the list.
    await jest.isolateModulesAsync(async () => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const freshSecure = require("expo-secure-store").__store as Map<string, string>;
      const freshPhone = require("@react-native-async-storage/async-storage").default as {
        __opened: { tablesNew: boolean | null };
      };
      const fresh =
        require("@/data/crypto/mnemonic/SeedStorage") as typeof import("@/data/crypto/mnemonic/SeedStorage");
      const said = jest.spyOn(require("@/infrastructure/logger").logger, "warn");
      /* eslint-enable @typescript-eslint/no-require-imports */
      freshSecure.set(DEVICE_ROOTS_ITEM, JSON.stringify(["root-a"]));
      freshSecure.set(PROFILE("root-a"), JSON.stringify({ userId: "u-a" }));
      freshPhone.__opened.tablesNew = true;
      await fresh.SeedStorage.readDeviceAccountIdsStrict();
      await fresh.SeedStorage.readDeviceAccountIdsStrict();
      // MUTATION: unsaid — a store made new under accounts looks like any launch in the log.
      expect(said.mock.calls.filter(c => c[0] === "device_account.store_new_with_roots")).toEqual([
        ["device_account.store_new_with_roots", { roots: 1 }],
      ]);
    });
  });
});

describe("2. the safe side: a list lost is repaired from what is proved here, never read as none", () => {
  /** An account, an import cut short (a seed, no profile), and an entry of nothing at all. */
  async function lostList() {
    await register("root-a");
    await register("orphan-b");
    await SecureStore.deleteItemAsync(PROFILE("orphan-b"));
    // An attributes entry whose root holds nothing here any more.
    const attrs = JSON.parse(phone.__store.get(ATTRS)!);
    phone.__store.set(ATTRS, JSON.stringify({ ...attrs, "gone-c": { tier: "VIP" } }));
  }

  it("a list lost is rebuilt from the roots whose profile item or seed is here; a stale entry goes", async () => {
    await lostList();
    secure.__store.delete(DEVICE_ROOTS_ITEM);
    forgetDeviceRootsCopy();
    const warn = jest.spyOn(logger, "warn");
    // MUTATION: the list read as empty — every account is "no longer here" and the sweeps erase.
    expect(await ids()).toEqual(["root-a"]);
    expect(storedDeviceRoots()?.sort()).toEqual(["orphan-b", "root-a"]);
    // Nothing of gone-c but its tier: dropped. Nothing else erased.
    expect(Object.keys(JSON.parse(phone.__store.get(ATTRS)!)).sort()).toEqual([
      "orphan-b",
      "root-a",
    ]);
    expect(await SeedStorage.hasSeed("root-a")).toBe(true);
    expect(await SeedStorage.hasSeed("orphan-b")).toBe(true);
    expect(warn).toHaveBeenCalledWith("device_account.roots_repaired", {
      relisted: 2,
      dropped: 1,
      unparseable: false,
    });
  });

  it("a list item that is not a list is rebuilt the same way", async () => {
    await lostList();
    secure.__store.set(DEVICE_ROOTS_ITEM, "{not a list");
    forgetDeviceRootsCopy();
    expect(await ids()).toEqual(["root-a"]);
    expect(storedDeviceRoots()?.sort()).toEqual(["orphan-b", "root-a"]);
  });

  it("a probe that cannot read keeps the throw: nothing relisted, nothing dropped, sweeps erase nothing", async () => {
    await lostList();
    secure.__store.delete(DEVICE_ROOTS_ITEM);
    forgetDeviceRootsCopy();
    const before = phone.__store.get(ATTRS);
    secure.__failReads("locked", PROFILE("root-a"));
    // MUTATION: a failed probe read as absent — the account's entry dropped, its files swept.
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toBeInstanceOf(
      DeviceRootsLostError,
    );
    await expect(readAccountIdsOnDevice()).rejects.toThrow("roots_lost");
    expect(storedDeviceRoots()).toBeNull();
    expect(phone.__store.get(ATTRS)).toBe(before);
    expect(await SeedStorage.listDeviceAccounts()).toEqual([]);
    const purged: string[] = [];
    await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds, {
      listRoots: () => SeedStorage.listDeviceRoots(),
      isLive: isLiveImport,
      purge: async r => void purged.push(r),
    });
    expect(purged).toEqual([]);
    secure.__failReads(null);
    // Readable again: repaired.
    expect(await ids()).toEqual(["root-a"]);
  });

  it("a list item not a list, with no attributes to rebuild it from, keeps the throw", async () => {
    secure.__store.set(DEVICE_ROOTS_ITEM, "{not a list");
    forgetDeviceRootsCopy();
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toBeInstanceOf(
      DeviceRootsLostError,
    );
    expect(secure.__store.get(DEVICE_ROOTS_ITEM)).toBe("{not a list");
  });

  it("a list that cannot be read is a throw, never none", async () => {
    await register("root-a");
    forgetDeviceRootsCopy();
    secure.__failReads("locked", DEVICE_ROOTS_ITEM);
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toThrow("locked");
    await expect(SeedStorage.listSeedRootIds()).rejects.toThrow("locked");
    secure.__failReads(null);
    // Not kept: the next read asks again.
    expect(await ids()).toEqual(["root-a"]);
  });

  it("writers at once never leave an attribute naming an unlisted root (a tier sync beside an erase)", async () => {
    await register("root-a");
    await register("root-b");
    // The erase of root-a and the tier syncs of both, all started together.
    await Promise.all([
      purgeWalletArtifacts("root-a"),
      SeedStorage.updateDeviceAccount({ rootId: "root-b", tier: "VIP" as never }),
      SeedStorage.setDeviceAccountWaiting("root-b", { kind: "join" }),
      SeedStorage.clearDeviceAccountAvatar("root-b"),
    ]);
    const attrs = JSON.parse(phone.__store.get(ATTRS)!);
    // MUTATION: no lane — a write from a stale read puts root-a back in the attributes.
    for (const root of Object.keys(attrs)) expect(storedDeviceRoots()).toContain(root);
    expect(storedDeviceRoots()).toEqual(["root-b"]);
    expect(attrs["root-b"]).toEqual({ tier: "VIP", waiting: { kind: "join" } });
    expect(await ids()).toEqual(["root-b"]);
  });

  it.each([
    [
      "a tier sync",
      () =>
        SeedStorage.updateDeviceAccount({
          rootId: "root-a",
          userId: "u-root-a",
          tier: "VIP" as never,
        }),
    ],
    [
      "an avatar sync",
      () =>
        SeedStorage.updateDeviceAccount({
          rootId: "root-a",
          userId: "u-root-a",
          avatarUrl: "bafy-x",
        }),
    ],
    ["an avatar clear", () => SeedStorage.clearDeviceAccountAvatar("root-a")],
    [
      "a wait recorded",
      () => SeedStorage.setDeviceAccountWaiting("root-a", { kind: "join" }).catch(() => undefined),
    ],
  ])(
    "%s landing after the erase writes nothing, and the repair finds nothing to relist",
    async (_, write) => {
      await register("root-a");
      await register("root-b");
      await purgeWalletArtifacts("root-a");
      const info = jest.spyOn(logger, "info");
      const warn = jest.spyOn(logger, "warn");
      const before = {
        attrs: phone.__store.get(ATTRS),
        secure: [...secure.__store.keys()].sort(),
      };
      await write();
      // MUTATION: the update allowed to create — a profile-only entry of a root with no seed.
      expect(phone.__store.get(ATTRS)).toBe(before.attrs);
      expect([...secure.__store.keys()].sort()).toEqual(before.secure);
      expect(namingRoot("root-a")).toEqual([]);
      expect(info.mock.calls.some(c => c[0] === "device_account.update_refused")).toBe(true);
      // The next process reads the registry: nothing to repair.
      forgetDeviceRootsCopy();
      expect(await ids()).toEqual(["root-b"]);
      expect(warn.mock.calls.some(c => c[0] === "device_account.roots_repaired")).toBe(false);
      expect(storedDeviceRoots()).toEqual(["root-b"]);
    },
  );

  it("an update landing mid-erase (after its registry entry went, before the unlist) writes nothing", async () => {
    await register("root-a");
    await SeedStorage.removeDeviceAccount("root-a");
    await SeedStorage.updateDeviceAccount({
      rootId: "root-a",
      userId: "u-root-a",
      tier: "VIP" as never,
    });
    expect(JSON.parse(phone.__store.get(ATTRS)!)).toEqual({});
    expect(secure.__store.has(PROFILE("root-a"))).toBe(false);
    await SeedStorage.forgetDeviceRoot("root-a");
    expect(storedDeviceRoots()).toEqual([]);
  });

  it("a write that lands between an erase's removal and its unlisting is removed with the root", async () => {
    await register("root-a");
    await SeedStorage.removeDeviceAccount("root-a");
    // A tier sync that lands after the removal, before the erase unlists the root.
    await SeedStorage.registerDeviceAccount({
      rootId: "root-a",
      userId: "u-root-a",
      tier: "VIP" as never,
    });
    await SeedStorage.forgetDeviceRoot("root-a");
    // MUTATION: unlisted alone — the late write's attributes and profile name a root the list lacks.
    expect(storedDeviceRoots()).toEqual([]);
    expect(JSON.parse(phone.__store.get(ATTRS)!)).toEqual({});
    expect(secure.__store.has(PROFILE("root-a"))).toBe(false);
  });
});

describe("3. the old list migrates with no mark, and a cut repeats harmlessly", () => {
  const OLD = [
    { rootId: "root-a", tier: "VIP", waiting: { kind: "join" } },
    { rootId: "root-b", userId: "u-b" },
  ];
  /** The end state every path reaches. */
  async function expectMigrated() {
    const read = await SeedStorage.readDeviceAccountIdsStrict();
    expect(phone.__store.has(LEGACY)).toBe(false);
    expect(storedDeviceRoots()).toEqual(["root-a", "root-b"]);
    expect(JSON.parse(phone.__store.get(ATTRS)!)).toEqual({
      "root-a": { tier: "VIP", waiting: { kind: "join" } },
      "root-b": {},
    });
    expect(read).toEqual([
      { rootId: "root-a", tier: "VIP", waiting: { kind: "join" } },
      { rootId: "root-b", userId: "u-b" },
    ]);
    expect(phone.__store.has("anchat-seed-afu-v1_root-a")).toBe(false);
  }

  beforeEach(() => {
    phone.__store.set(LEGACY, JSON.stringify(OLD));
    phone.__store.set("anchat-seed-afu-v1_root-a", "true");
  });

  it("uncut: listed, profile items made, attributes written, the old list removed last", async () => {
    // MUTATION: an entry with no profile item left without one — it reads as an import cut short.
    await expectMigrated();
  });

  it("cut at the list's write: nothing else moved; the next read completes it", async () => {
    secure.__failWrites("killed", DEVICE_ROOTS_ITEM);
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toThrow("killed");
    expect(JSON.parse(phone.__store.get(LEGACY)!)).toEqual(OLD);
    expect(phone.__store.has(ATTRS)).toBe(false);
    secure.__failWrites(null);
    await expectMigrated();
  });

  it("cut at a profile item's write: the old list stays; the next read completes it", async () => {
    secure.__failWrites("killed", PROFILE("root-b"));
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toThrow("killed");
    expect(JSON.parse(phone.__store.get(LEGACY)!)).toEqual(OLD);
    secure.__failWrites(null);
    await expectMigrated();
  });

  it("cut at the attributes' write: the old list stays; the next read completes it", async () => {
    const real = (AsyncStorage as unknown as { setItem: (k: string, v: string) => Promise<void> })
      .setItem;
    jest.spyOn(AsyncStorage, "setItem").mockImplementationOnce(async () => {
      throw new Error("killed");
    });
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toThrow("killed");
    expect(JSON.parse(phone.__store.get(LEGACY)!)).toEqual(OLD);
    expect(storedDeviceRoots()).toEqual(["root-a", "root-b"]);
    expect(real).toBeDefined();
    await expectMigrated();
  });

  it("cut at the old list's removal: the attributes are written; the next read completes it", async () => {
    jest.spyOn(AsyncStorage, "multiRemove").mockImplementationOnce(async () => {
      throw new Error("killed");
    });
    await expect(SeedStorage.readDeviceAccountIdsStrict()).rejects.toThrow("killed");
    expect(phone.__store.has(LEGACY)).toBe(true);
    await expectMigrated();
  });

  it("an entry without a root id is dropped and said once; the rest migrates", async () => {
    const warn = jest.spyOn(logger, "warn");
    phone.__store.set(LEGACY, JSON.stringify([...OLD, { userId: "u-none" }, { rootId: "" }, null]));
    // MUTATION: thrown — every launch fails the registry's read on the same entry, for good.
    await expectMigrated();
    await SeedStorage.readDeviceAccountIdsStrict();
    expect(warn.mock.calls.filter(([m]) => m === "device_account.legacy_entry_dropped")).toEqual([
      ["device_account.legacy_entry_dropped", { count: 3 }],
    ]);
  });

  it("two readers at launch share one migration", async () => {
    const [a, b] = await Promise.all([
      SeedStorage.readDeviceAccountIdsStrict(),
      SeedStorage.readDeviceAccountsStrict(),
    ]);
    expect(a.map(x => x.rootId)).toEqual(["root-a", "root-b"]);
    expect(b.map(x => x.rootId)).toEqual(["root-a", "root-b"]);
    await expectMigrated();
  });
});

describe("4. listed first, unlisted last", () => {
  /** The secure store's writes and deletes, in order, by item name. */
  function recordSecure(): string[] {
    const log: string[] = [];
    const set = SecureStore.setItemAsync;
    const del = SecureStore.deleteItemAsync;
    jest.spyOn(SecureStore, "setItemAsync").mockImplementation(async (k, v, o) => {
      log.push(`set ${k}`);
      return set(k, v, o);
    });
    jest.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async (k, o) => {
      log.push(`delete ${k}`);
      return del(k, o);
    });
    return log;
  }

  it("saveSeed lists the root before the first key of it is written", async () => {
    const log = recordSecure();
    await SeedStorage.saveSeed("root-a", seed(1));
    const listed = log.indexOf(`set ${DEVICE_ROOTS_ITEM}`);
    // MUTATION: listed after — a crash between leaves a seed nothing names.
    expect(listed).toBe(0);
    expect(log.indexOf(`set ${SEED("root-a")}`)).toBeGreaterThan(listed);
  });

  it("a saveSeed cut before its seed item (the derived keys written) is cleared by the next sweep", async () => {
    await register("root-b");
    secure.__failWrites("killed", SEED("root-a"));
    await expect(SeedStorage.saveSeed("root-a", seed(1))).rejects.toThrow();
    secure.__failWrites(null);
    expect(storedDeviceRoots()).toEqual(["root-b", "root-a"]);
    expect(await ids()).toEqual(["root-b"]);
    // The keys derived from the seed are written before the seed item: they are here.
    expect(namingRoot("root-a").length).toBeGreaterThan(0);
    // MUTATION: candidates only with a seed — the derived keys of a save cut short stay for good.
    await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
    expect(namingRoot("root-a")).toEqual([]);
    expect(storedDeviceRoots()).toEqual(["root-b"]);
    expect(await ids()).toEqual(["root-b"]);
  });

  it("registerDeviceAccount: the list, then the attributes, then the profile item", async () => {
    await SeedStorage.saveSeed("root-a", seed(1));
    const order: string[] = [];
    const set = AsyncStorage.setItem;
    jest.spyOn(AsyncStorage, "setItem").mockImplementation(async (k, v) => {
      if (k === ATTRS) order.push("attributes");
      return set(k, v);
    });
    const sset = SecureStore.setItemAsync;
    jest.spyOn(SecureStore, "setItemAsync").mockImplementation(async (k, v, o) => {
      if (k.startsWith("anchat-device-account-profile-")) order.push("profile");
      if (k === DEVICE_ROOTS_ITEM) order.push("list");
      return sset(k, v, o);
    });
    await SeedStorage.registerDeviceAccount({ rootId: "root-b", userId: "u-b" });
    // MUTATION: the profile item before the attributes.
    expect(order).toEqual(["list", "attributes", "profile"]);
    order.length = 0;
    // Cut at the profile item: listed, attributes written, no profile — an import cut short.
    secure.__failWrites("killed", PROFILE("root-a"));
    // The registration throws: the sign-in that asked fails, and publishes no session.
    await expect(
      SeedStorage.registerDeviceAccount({ rootId: "root-a", userId: "u-a", tier: "VIP" as never }),
    ).rejects.toThrow("killed");
    secure.__failWrites(null);
    // The profile item was asked last, and refused.
    expect(order).toEqual(["attributes", "profile"]);
    expect(await ids()).toEqual(["root-b"]);
    jest.restoreAllMocks();
    // The orphan sweep clears it, as any import that never landed: attributes, keys, the list.
    await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
    expect(storedDeviceRoots()).toEqual(["root-b"]);
    expect(Object.keys(JSON.parse(phone.__store.get(ATTRS)!))).toEqual(["root-b"]);
    expect(namingRoot("root-a")).toEqual([]);
  });

  it("the erase deletes the seed, then the registry entry, and unlists the root LAST", async () => {
    await register("root-a");
    await register("root-b");
    const log = recordSecure();
    await purgeWalletArtifacts("root-a");
    const unlisted = log.lastIndexOf(`set ${DEVICE_ROOTS_ITEM}`);
    const seedGone = log.indexOf(`delete ${SEED("root-a")}`);
    const profileGone = log.indexOf(`delete ${PROFILE("root-a")}`);
    // MUTATION: unlisted before the erase finished — what a failed step left is never found.
    expect(unlisted).toBe(log.length - 1);
    // The seed first (the most sensitive), the registry entry after it, the list last.
    expect(seedGone).toBeGreaterThanOrEqual(0);
    expect(seedGone).toBeLessThan(profileGone);
    expect(profileGone).toBeLessThan(unlisted);
    expect(storedDeviceRoots()).toEqual(["root-b"]);
    expect(JSON.parse(phone.__store.get(ATTRS)!)).toEqual({ "root-b": {} });
    expect(await ids()).toEqual(["root-b"]);
  });

  it("an erase with a step refused keeps the root listed; the retry unlists it", async () => {
    await register("root-a");
    secure.__failDeletes("locked", SEED("root-a"));
    await expect(purgeWalletArtifacts("root-a")).rejects.toThrow("seed+mnemonic");
    // MUTATION: unlisted anyway — the seed that survived is named by nothing, for good.
    expect(storedDeviceRoots()).toEqual(["root-a"]);
    expect(await SeedStorage.listSeedRootIds()).toEqual(["root-a"]);
    secure.__failDeletes(null);
    await purgeWalletArtifacts("root-a");
    expect(storedDeviceRoots()).toEqual([]);
  });
});

describe("5. imports and erases cut short, and the old seed markers", () => {
  it("an import that never registered is still cleared by the orphan-seed sweep", async () => {
    await register("root-a");
    await SeedStorage.saveSeed("orphan-b", seed(9));
    await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
    expect(storedDeviceRoots()).toEqual(["root-a"]);
    expect(await SeedStorage.hasSeed("orphan-b")).toBe(false);
    expect(namingRoot("orphan-b")).toEqual([]);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "an erase killed after its secure-store delete %i ends, at the next launch, as an uncut one",
    async kill => {
      await register("root-a");
      await register("root-b");
      // The process dies at the kill-th delete: it never answers, and nothing after it runs.
      let deletes = 0;
      const del = SecureStore.deleteItemAsync;
      jest.spyOn(SecureStore, "deleteItemAsync").mockImplementation(async (k, o) => {
        deletes += 1;
        if (deletes > kill) return new Promise<void>(() => undefined);
        return del(k, o);
      });
      void purgeWalletArtifactsDurable("root-a", Date.now());
      await new Promise(r => setTimeout(r, 30));
      jest.restoreAllMocks();
      // The next launch: the sweep (an orphan, seed or no seed) and the ledger's retry.
      forgetDeviceRootsCopy();
      await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds);
      await retryPendingPurges();
      // MUTATION: candidates only with a seed — a root killed after its seed went keeps its keys.
      expect(namingRoot("root-a")).toEqual([]);
      expect(storedDeviceRoots()).toEqual(["root-b"]);
      expect(await ids()).toEqual(["root-b"]);
    },
  );

  it("an old build's seed marker is folded into the list and removed; one without a seed is dropped", async () => {
    await SeedStorage.saveSeed("old-a", seed(3));
    // As an older build left it: no list item, a marker in the phone store.
    secure.__store.delete(DEVICE_ROOTS_ITEM);
    forgetDeviceRootsCopy();
    phone.__store.set("anchat-seed-afu-v1_old-a", "true");
    phone.__store.set("anchat-seed-afu-v1_gone", "true");
    expect(await SeedStorage.listSeedRootIds()).toEqual(["old-a"]);
    expect(storedDeviceRoots()).toEqual(["old-a"]);
    expect([...phone.__store.keys()].filter(k => k.startsWith("anchat-seed-afu"))).toEqual([]);
  });

  it("the registry as written: null before any root, [] once every root left", async () => {
    expect(await SeedStorage.readDeviceAccountsIfWritten()).toBeNull();
    await register("root-a");
    await purgeWalletArtifacts("root-a");
    expect(await SeedStorage.readDeviceAccountsIfWritten()).toEqual([]);
  });
});

describe("6. read once per process, beside the phone store, and timed", () => {
  it("asks the secure store for the list once, and says how long each ids read took", async () => {
    await register("root-a");
    forgetDeviceRootsCopy();
    const reads = jest.spyOn(SecureStore, "getItemAsync");
    const info = jest.spyOn(logger, "info");
    await SeedStorage.readDeviceAccountIdsStrict();
    await SeedStorage.readDeviceAccountIdsStrict();
    // MUTATION: no copy kept — every sweep at launch asks the secure store again.
    expect(reads.mock.calls.filter(c => c[0] === DEVICE_ROOTS_ITEM)).toHaveLength(1);
    const timed = info.mock.calls.filter(c => c[0] === "device_account.ids_read");
    expect(timed).toEqual([
      ["device_account.ids_read", { ms: expect.any(Number), accounts: 1, cached: false }],
      ["device_account.ids_read", { ms: expect.any(Number), accounts: 1, cached: true }],
    ]);
  });

  it("reads the list in parallel with the phone store, not after it", async () => {
    await register("root-a");
    forgetDeviceRootsCopy();
    const inFlight = { phone: false, list: false };
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    const multiGet = AsyncStorage.multiGet;
    jest.spyOn(AsyncStorage, "multiGet").mockImplementation(async ks => {
      inFlight.phone = true;
      await held;
      return multiGet(ks);
    });
    let releaseList!: () => void;
    const listHeld = new Promise<void>(r => (releaseList = r));
    const sget = SecureStore.getItemAsync;
    jest.spyOn(SecureStore, "getItemAsync").mockImplementation(async (k, o) => {
      if (k === DEVICE_ROOTS_ITEM) {
        inFlight.list = true;
        await listHeld;
      }
      return sget(k, o);
    });
    const read = SeedStorage.readDeviceAccountIdsStrict();
    await new Promise(r => setTimeout(r, 0));
    // Both asked while neither has answered: each read is held until released.
    // MUTATION: one after the other — the second is never asked while the first is held.
    expect(inFlight).toEqual({ phone: true, list: true });
    releaseList();
    release();
    expect((await read).map(a => a.rootId)).toEqual(["root-a"]);
  });
});

describe("7. every reader goes through SeedStorage", () => {
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }
  const sources = files(join(ROOT, "src")).map(p => ({
    path: relative(ROOT, p),
    text: readFileSync(p, "utf8"),
  }));

  it("only SeedStorage imports the list of roots", () => {
    const users = sources
      .filter(s => /mnemonic\/deviceRoots"|\.\/deviceRoots"/.test(s.text))
      .map(s => s.path);
    expect(users).toEqual(["src/data/crypto/mnemonic/SeedStorage.ts"]);
  });

  it("nothing outside SeedStorage reads or writes the registry's keys", () => {
    // The sign-out keep-lists and the carry-over's list of essential keys only NAME them.
    const allowed = new Set([
      "src/data/crypto/mnemonic/SeedStorage.ts",
      "src/data/crypto/mnemonic/deviceRoots.ts",
      "src/features/settings/services/logoutKeptStorage.ts",
      "src/features/settings/services/vanishUserService.ts",
      "src/infrastructure/phoneStore/retiredRead.ts",
    ]);
    const naming = sources
      .filter(s =>
        /anchat-device-accounts-v5|anchat-device-attributes-v1|anchat-device-roots-v1|anchat-device-account-profile-|anchat-seed-afu-v1_/.test(
          s.text,
        ),
      )
      .map(s => s.path)
      .filter(p => !allowed.has(p));
    // MUTATION: the account tap's raw removal of the old list back — membership bypassed.
    expect(naming).toEqual([]);
  });
});
