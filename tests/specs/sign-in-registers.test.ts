/**
 * Every sign-in registers its account before its session is published.
 *
 * The syncs that run once an account is signed in (its tier, its names and avatar) only UPDATE a
 * registry entry; they never create one. So a sign-in that publishes a session without writing
 * the entry leaves an account signed in that the registry does not list, and the next launch's
 * sweeps erase its files as "no longer on this phone". Held here:
 *
 *   1. the registration: a root with no profile item becomes an account and the sweeps spare it;
 *      only the entry's existence is strict, so a Keystore that lags the unlock or stays locked
 *      (Android) never fails a sign-in, with or without an entry; a create not written throws;
 *   2. an existing entry costs one phone-store write and no Keystore work when seen; timed;
 *   3. a stored signed-in session is an account on this phone for the sweeps, and its missing
 *      entry is healed after the restore;
 *   4. the signup registers before its finalize: killed between, or after, the account survives
 *      the next two launches; the last account record is never removed while it names a root
 *      listed with its seed;
 *   5. a typed restore whose registration fails is undone ("sign-in-failed");
 *   6. ONE way to publish a signed-in session (`publishSignedIn`), registering first, called by the
 *      four sign-in handlers.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import * as FileSystem from "expo-file-system/legacy";
import * as deviceKey from "anchat-device-key";

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { forgetDeviceRootsCopy } from "@/data/crypto/mnemonic/deviceRoots";
import {
  healSignedInEntry,
  publishSignedIn,
  registerSignedInAccount,
} from "@/features/auth/services/registerSignedInAccount";
import { forgetLastAccountIfGone } from "@/features/auth/services/lastAccount";
import { sweepOrphanSeeds } from "@/features/settings/services/walletArtifacts";
import {
  readAccountIdsOnDevice,
  sweepFilesOfUnknownAccounts,
} from "@/features/settings/services/eraseAccountFiles";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { forgetDeviceRegistry, storedDeviceRoots } from "../helpers/deviceRegistry";

const ROOT = join(__dirname, "..", "..");
const phone = AsyncStorage as unknown as { __store: Map<string, string> };
const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failWrites: (m: string | null, only?: string | null) => void;
  __failReads: (m: string | null, only?: string | null) => void;
};
const keys = deviceKey as unknown as {
  __setUnlockPending: (p: boolean) => void;
  __keystoreLocked: (on: boolean) => void;
  __resetHistory: () => void;
};
const PROFILE = (r: string) => `anchat-device-account-profile-${r}`;
const seed = (b: number) => new Uint8Array(64).fill(b);

beforeAll(() => runRngHealthCheck());
beforeEach(() => {
  phone.__store.clear();
  secure.__store.clear();
  forgetDeviceRegistry();
  secure.__failWrites(null);
  secure.__failReads(null);
  keys.__resetHistory();
});
afterEach(() => {
  keys.__resetHistory();
  jest.restoreAllMocks();
});

/** One launch's sweeps of what belongs to accounts no longer on this phone. */
async function launchSweeps(): Promise<string[]> {
  const purged: string[] = [];
  await sweepFilesOfUnknownAccounts(async () => (await readAccountIdsOnDevice()).userIds);
  await sweepOrphanSeeds(async () => (await readAccountIdsOnDevice()).rootIds, {
    listRoots: () => SeedStorage.listDeviceRoots(),
    isLive: () => false,
    purge: async r => void purged.push(r),
  });
  return purged;
}

async function profileDir(userId: string): Promise<string> {
  const dir = `${FileSystem.documentDirectory}profiles/${userId}/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  await FileSystem.writeAsStringAsync(`${dir}db.sqlite`, "sealed");
  return dir;
}
const exists = async (path: string) => (await FileSystem.getInfoAsync(path)).exists;

describe("1. the registration", () => {
  it("registers a root listed with its seed and no profile item, and the sweeps spare it", async () => {
    await SeedStorage.saveSeed("root-r", seed(7));
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([]);
    // The recovery's confirm: its ids, no names yet.
    await registerSignedInAccount({ rootId: "root-r", walletAddress: "So1R" }, { user_id: "u-r" });
    // MUTATION: the recovery path not registering — the next launch's sweeps erase the account.
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([
      expect.objectContaining({ rootId: "root-r", userId: "u-r" }),
    ]);
    expect(await SeedStorage.getActiveWallet()).toBe("root-r");
    const dir = await profileDir("u-r");
    phone.__store.delete("@anchat:last_account");
    expect(await launchSweeps()).toEqual([]);
    expect(await exists(dir)).toBe(true);
  });

  it.each([
    ["lags the unlock (HISTORY_UNLOCK_PENDING)", () => keys.__setUnlockPending(true)],
    ["stays locked (HISTORY_KEYSTORE_LOCKED)", () => keys.__keystoreLocked(true)],
  ])("a Keystore that %s never fails the sign-in, with or without an entry", async (_, lock) => {
    // With an entry, its names sealed before.
    await registerSignedInAccount(
      { rootId: "root-a", walletAddress: "So1A" },
      { user_id: "u-a", username: "ann" },
    );
    const item = secure.__store.get(PROFILE("root-a"));
    lock();
    // MUTATION: the names rewritten on every sign-in — this throws on Android until the unlock.
    await registerSignedInAccount(
      { rootId: "root-a", walletAddress: "So1A" },
      { user_id: "u-a", username: "ann" },
    );
    // The item is never rewritten for an entry that is there.
    expect(secure.__store.get(PROFILE("root-a"))).toBe(item);
    // Without an entry: its ids, strictly; its names wait for the unlock.
    await registerSignedInAccount(
      { rootId: "root-b", walletAddress: "So1B" },
      { user_id: "u-b", username: "bob" },
    );
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([
      expect.objectContaining({ rootId: "root-a", userId: "u-a" }),
      expect.objectContaining({ rootId: "root-b", userId: "u-b" }),
    ]);
    keys.__resetHistory();
  });

  it("a create that is not written throws, and nothing is listed as an account", async () => {
    await SeedStorage.saveSeed("root-f", seed(8));
    secure.__failWrites("refused", PROFILE("root-f"));
    // MUTATION: the failure swallowed — the sign-in publishes a session for an unlisted account.
    await expect(
      registerSignedInAccount({ rootId: "root-f", walletAddress: "So1F" }, { user_id: "u-f" }),
    ).rejects.toThrow("refused");
    secure.__failWrites(null);
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([]);
  });

  it("a sign-in with no root id or no user id is refused, never registered quietly", async () => {
    await expect(
      registerSignedInAccount({ rootId: null, walletAddress: "So1" }, { user_id: "u" }),
    ).rejects.toThrow(/no root id/);
    await expect(
      registerSignedInAccount({ rootId: "root-x", walletAddress: "So1" }, {}),
    ).rejects.toThrow(/no user id/);
  });

  it("a failed publish publishes nothing", async () => {
    secure.__failWrites("refused", PROFILE("root-p"));
    const before = authStore.getState().status;
    await expect(
      publishSignedIn(
        { userId: "u-p", rootId: "root-p", walletAddress: "So1P", chainType: "solana" },
        {},
      ),
    ).rejects.toThrow("refused");
    expect(authStore.getState().status).toBe(before);
  });
});

describe("2. an entry that is there costs one write, no Keystore work when seen, and is timed", () => {
  it("writes the last account alone, reads no item when seen, and says how long it took", async () => {
    await registerSignedInAccount({ rootId: "root-e", walletAddress: "So1E" }, { user_id: "u-e" });
    forgetDeviceRootsCopy();
    await SeedStorage.readDeviceAccountIdsStrict(); // the launch's read: the list in memory
    const phoneWrites = jest.spyOn(AsyncStorage, "setItem");
    const secureWrites = jest.spyOn(SecureStore, "setItemAsync");
    const secureReads = jest.spyOn(SecureStore, "getItemAsync");
    const info = jest.spyOn(logger, "info");
    // The resume of a known account: the caller read its entry a moment ago.
    await registerSignedInAccount(
      { rootId: "root-e", walletAddress: "So1E", seenUserId: "u-e" },
      { user_id: "u-e" },
    );
    // MUTATION: the attributes, the active wallet or the item rewritten for an entry that is there.
    expect(phoneWrites.mock.calls.map(c => c[0])).toEqual(["@anchat:last_account"]);
    expect(secureWrites).not.toHaveBeenCalled();
    // MUTATION: the item read again on a resume — Keystore work on every account switch.
    expect(secureReads).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("auth.sign_in_registered", {
      ms: expect.any(Number),
      entry: "existing",
    });
  });
});

describe("3. a stored signed-in session is an account on this phone", () => {
  it("survives the launch sweeps with no entry and not the last account, and its entry is healed", async () => {
    // Signed in by a build whose registration was lost: listed with its seed, no profile item.
    await SeedStorage.saveSeed("root-s", seed(5));
    const session = {
      status: "authenticated",
      userId: "u-s",
      rootId: "root-s",
      walletAddress: "So1S",
      chainType: "solana",
    };
    phone.__store.set("@anchat:auth_state", JSON.stringify(session));
    phone.__store.set("@anchat:last_account", JSON.stringify({ userId: "u-o", rootId: "root-o" }));
    const dir = await profileDir("u-s");
    // MUTATION: the stored session not read — the account the launch restores is erased.
    expect(await launchSweeps()).toEqual([]);
    expect(await exists(dir)).toBe(true);
    expect((await readAccountIdsOnDevice()).userIds).toEqual(new Set(["u-s", "u-o"]));
    // After the restore: healed with its ids.
    await healSignedInEntry(session as never);
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toEqual([
      expect.objectContaining({ rootId: "root-s", userId: "u-s" }),
    ]);
  });

  it("a stored session that does not parse stops the sweeps: could not tell", async () => {
    phone.__store.set("@anchat:auth_state", "{not json");
    await expect(readAccountIdsOnDevice()).rejects.toThrow();
  });
});

describe("4. the signup registers before its finalize", () => {
  it.each([
    ["after the registration, before the finalize", false],
    ["after the finalize, before the session", true],
  ])("killed %s: the account survives the next two launches", async (_, finalized) => {
    await SeedStorage.saveSeed("root-n", seed(3));
    await registerSignedInAccount({ rootId: "root-n", walletAddress: "So1N" }, { user_id: "u-n" });
    // The finalize is the server's: nothing of it is on this phone either way.
    void finalized;
    const dir = await profileDir("u-n");
    for (let launch = 0; launch < 2; launch += 1) {
      forgetDeviceRootsCopy();
      expect(await launchSweeps()).toEqual([]);
      expect(await exists(dir)).toBe(true);
      expect(storedDeviceRoots()).toEqual(["root-n"]);
    }
  });

  it("the signup's handler registers before it calls user.finalize", () => {
    const flow = readFileSync(join(ROOT, "src/features/auth/hooks/useAuthFlow.ts"), "utf8");
    const body = flow.slice(flow.indexOf("const handleMnemonicConfirmed = useCallback"));
    const handler = body.slice(
      0,
      body.indexOf("finalizeSignupRef.current = handleMnemonicConfirmed"),
    );
    // MUTATION: registered after the finalize — a kill between leaves an account the sweeps erase.
    expect(handler.indexOf("await registerSignedInAccount(")).toBeGreaterThan(-1);
    expect(handler.indexOf("await registerSignedInAccount(")).toBeLessThan(
      handler.indexOf('"user.finalize"'),
    );
  });

  it("the last account record stays while it names a root listed with its seed", async () => {
    await SeedStorage.saveSeed("root-l", seed(4));
    phone.__store.set("@anchat:last_account", JSON.stringify({ userId: "u-l", rootId: "root-l" }));
    // MUTATION: removed with no listed account — the next launch sweeps the account's files.
    expect(await forgetLastAccountIfGone()).toBe("kept");
    // A registry that cannot be read is not "gone": the record stays, the read throws.
    forgetDeviceRootsCopy();
    secure.__failReads("locked", "anchat-device-roots-v1");
    await expect(forgetLastAccountIfGone()).rejects.toThrow("locked");
    secure.__failReads(null);
    expect(phone.__store.has("@anchat:last_account")).toBe(true);
    // A root not on this phone any more: removed.
    phone.__store.set("@anchat:last_account", JSON.stringify({ userId: "u-g", rootId: "root-g" }));
    expect(await forgetLastAccountIfGone()).toBe("removed");
  });
});

describe("5 and 6. one way to publish a signed-in session", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
    });
  }
  /** The source with its comments stripped. */
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("publishSignedIn is the one writer of an authenticated session, and registers first", () => {
    const writers = walk(join(ROOT, "src")).filter(f =>
      /status:\s*"authenticated"/.test(code(readFileSync(f, "utf8"))),
    );
    // MUTATION: a session written anywhere else — it may skip the registration.
    expect(writers.map(f => relative(ROOT, f))).toEqual([
      "src/features/auth/services/registerSignedInAccount.ts",
    ]);
    const src = code(readFileSync(writers[0], "utf8"));
    const fn = src.slice(src.indexOf("export async function publishSignedIn("));
    expect(fn.indexOf("await registerSignedInAccount(")).toBeGreaterThan(-1);
    expect(fn.indexOf("await registerSignedInAccount(")).toBeLessThan(
      fn.indexOf("authStore.setState("),
    );
    expect(src.match(/status:\s*"authenticated"/g)).toHaveLength(1);
  });

  it("the four sign-in handlers publish through it", () => {
    const flow = code(readFileSync(join(ROOT, "src/features/auth/hooks/useAuthFlow.ts"), "utf8"));
    // The wallet sign-in (a typed restore and a QR link end in it), the recovery's confirm, the
    // signup's finalize, the resume of a known account.
    expect(flow.match(/await publishSignedIn\(/g)).toHaveLength(4);
    for (const handler of [
      "const handleAuthenticate = useCallback(",
      "const handleRecoveryConfirmed = useCallback(",
      "const handleMnemonicConfirmed = useCallback(",
      "const resumeKnownAccount = useCallback(",
    ]) {
      const start = flow.indexOf(handler);
      const next = flow.indexOf("useCallback(", start + handler.length);
      expect([handler, flow.slice(start, next).includes("await publishSignedIn(")]).toEqual([
        handler,
        true,
      ]);
    }
  });

  it("a typed restore whose registration fails is undone and retried clean", () => {
    const flow = code(readFileSync(join(ROOT, "src/features/auth/hooks/useAuthFlow.ts"), "utf8"));
    // MUTATION: the failure left as is — the attempt is not undone, a retry starts over it.
    expect(flow).toMatch(/catch \(err\) \{\s*registrationFailed = true;\s*throw err;\s*\}/);
    expect(flow).toContain(
      'if (typedPhrase && (!lookedUp || registrationFailed)) return "sign-in-failed";',
    );
  });

  it("the syncs that run once signed in only update an entry; nothing else creates one", () => {
    for (const file of [
      "src/providers/useDeviceAccountTierSync.ts",
      "src/providers/useDeviceAccountAvatarSync.ts",
    ]) {
      expect(readFileSync(join(ROOT, file), "utf8")).toContain("SeedStorage.updateDeviceAccount(");
    }
    const creators = walk(join(ROOT, "src"))
      .filter(f => /SeedStorage\.registerDeviceAccount\(/.test(readFileSync(f, "utf8")))
      .map(f => relative(ROOT, f));
    expect(creators).toEqual(["src/features/auth/services/registerSignedInAccount.ts"]);
    expect(readFileSync(join(ROOT, "src/data/crypto/mnemonic/SeedStorage.ts"), "utf8")).not.toMatch(
      /static async addDeviceAccount\(/,
    );
  });
});
