/**
 * A reader is never handed a file of another account.
 *
 * After account B was imported on a phone that held account A, B drew contact
 * xr1's avatar from `cache/accounts/<A>/…`: A's sealed file, which B cannot open.
 * Three stores answered with A's path, all keyed by ids both accounts hold:
 *   1. the process-wide session map of resolved avatar files;
 *   2. the single-flight map of avatar downloads (B joined A's download);
 *   3. the persistent cache index, still A's during the window between the media
 *      account switching and the index being bound.
 * Each is account-scoped by construction, and every hand-out asks whether the
 * path is a file of the open account. A write that lands after an await (a
 * download settling, an index init resuming) is for the account that began it
 * and never touches the account open by then.
 */
const mockWarn = jest.fn();
jest.mock("@/infrastructure/logger", () => ({
  logger: { warn: (...a: unknown[]) => mockWarn(...a) },
}));
jest.mock("@/infrastructure/infraSingleton", () => ({
  tryGetLocalFirstInfra: () => ({ rpc: { getConnectionState: () => "connected" } }),
}));
const mockDownload = jest.fn();
jest.mock("@/services/AttachmentService", () => ({
  downloadUserAvatar: (...args: unknown[]) => mockDownload(...args),
}));
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  getInfoAsync: async (uri: string) => {
    const held = mockInfoGates.get(uri);
    if (held) {
      held.arrived();
      await held.gate;
    }
    return { exists: !mockMissing.has(uri), size: 1 };
  },
  deleteAsync: async (uri: string) => {
    mockDeleted.push(uri);
    await mockDeleteGate;
  },
}));
const mockStore: Record<string, string> = {};
// A read of a key held until the test lets it go: an init that resumes late.
const mockGetGates = new Map<string, Promise<void>>();
const mockGetCalls: string[] = [];
// A file check held the same way: an init half-way through its entries.
// Files reported as gone, and the files deleted.
const mockMissing = new Set<string>();
const mockDeleted: string[] = [];
const mockInfoGates = new Map<string, { arrived: () => void; gate: Promise<void> }>();
// A delete held the same way.
let mockDeleteGate: Promise<void> | null = null;
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => {
      mockGetCalls.push(k);
      // The value is read as the call is made; the gate holds only the first
      // call for the key, so a later call is a fresh read.
      const value = k in mockStore ? mockStore[k] : null;
      const gate = mockGetGates.get(k);
      mockGetGates.delete(k);
      await gate;
      return value;
    },
    setItem: async (k: string, v: string) => {
      mockStore[k] = v;
    },
    removeItem: async (k: string) => {
      delete mockStore[k];
    },
  },
}));
jest.mock("@/shared/plainMedia", () => ({
  ...jest.requireActual("@/shared/plainMedia"),
  ...jest.requireActual("../helpers/cacheIndexCodec").identitySeal,
}));
const mockCacheFromDataUri = jest.fn();
jest.mock("@/shared/avatarCache", () => ({
  ...jest.requireActual("@/shared/avatarCache"),
  cacheAvatarFromDataUri: (...args: unknown[]) => mockCacheFromDataUri(...args),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AccountScopedMap } from "@/shared/accountScopedMap";
import { getCachedAvatarUri } from "@/shared/avatarCache";
import { openAccountFileOrMiss, resetForeignAccountPathLog } from "@/shared/foreignAccountPath";
import {
  isOpenAccountFile,
  mediaRootFor,
  pickerAvatarDirFor,
  pickerRootIdOf,
  releaseAccountMemory,
  releaseMediaAccount,
  setMediaAccount,
} from "@/shared/mediaPaths";
import persistentCache from "@/shared/persistentCache";
import { storedIndex } from "../helpers/cacheIndexCodec";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";
import {
  inFlightAvatarFetches,
  loadUserAvatarFile,
  sessionAvatarUri,
  sessionAvatarUriCache,
  userAvatarCacheKey,
} from "@/ui/UserAvatar/avatarFetch";

const A = "account-a";
const B = "account-b";
const XR1_KEY = userAvatarCacheKey("xr1", "QmXr1");
const fileOf = (account: string) => `${mediaRootFor(account)}avatars/xr1.jpg`;
const indexKey = (account: string) => `@anchat:attachment_cache:${account}`;
const entryAt = (uri: string, cid = "c") => ({
  uri,
  timestamp: 1,
  fileSize: 1,
  cid,
  type: "image" as const,
});
const indexOf = (entries: Record<string, ReturnType<typeof entryAt>>) =>
  storedIndex({ version: 1, entries });

/** The in-place account switch: the open media account moves from one to the next. */
function switchTo(account: string) {
  setMediaAccount(account);
}

/** Holds the next read of `key` until the returned function is called. */
function holdRead(key: string): () => void {
  let release!: () => void;
  mockGetGates.set(key, new Promise<void>(r => (release = r)));
  return () => {
    mockGetGates.delete(key);
    release();
  };
}

beforeEach(() => {
  mockDownload.mockReset();
  mockCacheFromDataUri.mockReset();
  mockWarn.mockReset();
  mockGetCalls.length = 0;
  mockGetGates.clear();
  mockInfoGates.clear();
  mockMissing.clear();
  mockDeleted.length = 0;
  mockDeleteGate = null;
  for (const k of Object.keys(mockStore)) delete mockStore[k];
  resetForeignAccountPathLog();
  setMediaAccount(A);
  sessionAvatarUriCache.clear();
  inFlightAvatarFetches.clear();
});
afterEach(() => {
  releaseMediaAccount(A);
  releaseMediaAccount(B);
});

describe("the session map", () => {
  it("B asks for the key A filled and gets nothing of A's", () => {
    sessionAvatarUriCache.set(XR1_KEY, fileOf(A));
    expect(sessionAvatarUri(XR1_KEY)).toBe(fileOf(A));

    switchTo(B);

    expect(sessionAvatarUri(XR1_KEY)).toBeNull();
    expect(sessionAvatarUriCache.get(XR1_KEY)).toBeUndefined();
    expect(sessionAvatarUriCache.has(XR1_KEY)).toBe(false);
    expect(sessionAvatarUriCache.size).toBe(0);
  });

  it("each account's entry is its own, and is gone once the account is replaced", () => {
    sessionAvatarUriCache.set(XR1_KEY, fileOf(A));
    switchTo(B);
    sessionAvatarUriCache.set(XR1_KEY, fileOf(B));
    expect(sessionAvatarUri(XR1_KEY)).toBe(fileOf(B));
    // A returns: what it held was dropped when B replaced it, not kept for it.
    switchTo(A);
    expect(sessionAvatarUriCache.get(XR1_KEY)).toBeUndefined();
  });

  it("a path outside the open account is a miss, logged once with the cache's name", () => {
    sessionAvatarUriCache.set(XR1_KEY, fileOf(B)); // a writer that stored B's file under A
    expect(sessionAvatarUri(XR1_KEY)).toBeNull();
    expect(sessionAvatarUri(XR1_KEY)).toBeNull();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith("media.foreign_account_path", {
      cache: "sessionAvatarUriCache",
    });
  });

  it("with no account open (the login picker) a read is a miss and does not throw", () => {
    releaseMediaAccount(A);
    expect(sessionAvatarUri(XR1_KEY)).toBeNull();
    expect(sessionAvatarUriCache.has(XR1_KEY)).toBe(false);
    expect(() => sessionAvatarUriCache.set(XR1_KEY, fileOf(A))).toThrow(/no account is open/);
  });
});

describe("an account's entries are dropped when it leaves, however it leaves", () => {
  const store = new AccountScopedMap<string>();
  beforeEach(() => store.clear());

  it("an in-place switch drops the outgoing account's entries", () => {
    store.set("k", "a");
    switchTo(B);
    switchTo(A);
    expect(store.has("k")).toBe(false);
  });

  it("the same id again, or the first account opening, drops nothing", () => {
    store.set("k", "a");
    setMediaAccount(A);
    expect(store.get("k")).toBe("a");
    releaseMediaAccount(A);
    setMediaAccount(null);
    setMediaAccount(A); // from nothing: there is no outgoing account
    expect(store.get("k")).toBeUndefined(); // released above
  });

  it("releasing an account that is not the open one changes nothing", () => {
    store.set("k", "a");
    releaseMediaAccount(B);
    expect(store.get("k")).toBe("a");
  });

  it("releasing the open one, and an erase of it, drop its entries", () => {
    store.set("k", "a");
    releaseMediaAccount(A);
    setMediaAccount(A);
    expect(store.has("k")).toBe(false);

    store.set("k", "a");
    releaseAccountMemory(A); // eraseAccountFiles' call
    expect(store.has("k")).toBe(false);
  });
});

describe("the single-flight map", () => {
  it("B does not join A's download of the same avatar", async () => {
    let releaseA!: (v: { decryptedData: Uint8Array }) => void;
    mockDownload.mockReturnValueOnce(new Promise(r => (releaseA = r)));
    mockCacheFromDataUri.mockImplementation(async () => fileOf(A));
    const forA = loadUserAvatarFile("QmXr1", "k", "xr1");

    switchTo(B);
    mockDownload.mockResolvedValueOnce({ decryptedData: new Uint8Array([2]) });
    mockCacheFromDataUri.mockImplementation(async () => fileOf(B));
    const forB = loadUserAvatarFile("QmXr1", "k", "xr1");

    await expect(forB).resolves.toEqual({ kind: "ready", uri: fileOf(B) });
    expect(mockDownload).toHaveBeenCalledTimes(2);
    releaseA({ decryptedData: new Uint8Array([1]) });
    await forA;
  });

  it("A's download settling after the switch leaves B's entry for the key in place", async () => {
    let releaseA!: (v: { decryptedData: Uint8Array }) => void;
    mockDownload.mockReturnValueOnce(new Promise(r => (releaseA = r)));
    mockCacheFromDataUri.mockImplementation(async () => fileOf(A));
    const forA = loadUserAvatarFile("QmXr1", "k", "xr1");

    switchTo(B);
    let releaseB!: (v: { decryptedData: Uint8Array }) => void;
    mockDownload.mockReturnValueOnce(new Promise(r => (releaseB = r)));
    mockCacheFromDataUri.mockImplementation(async () => fileOf(B));
    const forB = loadUserAvatarFile("QmXr1", "k", "xr1");
    expect(inFlightAvatarFetches.size).toBe(1);

    releaseA({ decryptedData: new Uint8Array([1]) });
    await forA;
    // B's own download is still the one registered, and a third caller joins it.
    expect(inFlightAvatarFetches.size).toBe(1);
    const joined = loadUserAvatarFile("QmXr1", "k", "xr1");
    expect(mockDownload).toHaveBeenCalledTimes(2);

    releaseB({ decryptedData: new Uint8Array([2]) });
    await expect(joined).resolves.toEqual({ kind: "ready", uri: fileOf(B) });
    await forB;
    expect(inFlightAvatarFetches.size).toBe(0);
  });

  it("A's late settle writes nothing into B's session map, B's own entry stays", async () => {
    let releaseA!: (v: { decryptedData: Uint8Array }) => void;
    mockDownload.mockReturnValueOnce(new Promise(r => (releaseA = r)));
    mockCacheFromDataUri.mockImplementation(async () => fileOf(A));
    const forA = loadUserAvatarFile("QmXr1", "k", "xr1");

    switchTo(B);
    sessionAvatarUriCache.set(XR1_KEY, fileOf(B)); // B resolved it itself
    releaseA({ decryptedData: new Uint8Array([1]) });
    await forA;

    expect(sessionAvatarUriCache.get(XR1_KEY)).toBe(fileOf(B));
    // And with B holding nothing, A's settle leaves nothing for B to read.
    sessionAvatarUriCache.delete(XR1_KEY);
    expect(sessionAvatarUri(XR1_KEY)).toBeNull();
  });

  it("setIn stores only while its account is the open one", () => {
    expect(sessionAvatarUriCache.setIn(A, XR1_KEY, fileOf(A))).toBe(true);
    switchTo(B);
    expect(sessionAvatarUriCache.setIn(A, XR1_KEY, fileOf(A))).toBe(false);
    expect(sessionAvatarUriCache.setIn(null, XR1_KEY, fileOf(A))).toBe(false);
    expect(sessionAvatarUriCache.size).toBe(0);
    switchTo(A);
    expect(sessionAvatarUriCache.size).toBe(0); // nothing parked for A either
  });

  it("with no account open a download is no_account, started nowhere, never a throw", async () => {
    releaseMediaAccount(A);
    await expect(loadUserAvatarFile("QmXr1", "k", "xr1")).resolves.toEqual({
      kind: "no_account",
    });
    expect(mockDownload).not.toHaveBeenCalled();
    expect(inFlightAvatarFetches.size).toBe(0);
  });
});

describe("the persistent cache during the bind window", () => {
  const AVATAR_URL = XR1_KEY;

  it("the index is the new account's the moment the bind is called, not once it settles", async () => {
    await persistentCache.setAccount(A);
    await persistentCache.set(AVATAR_URL, entryAt(fileOf(A)));
    await expect(getCachedAvatarUri(AVATAR_URL)).resolves.toBe(fileOf(A));

    switchTo(B);
    const bind = persistentCache.setAccount(B); // not awaited: the window
    await expect(getCachedAvatarUri(AVATAR_URL)).resolves.toBeNull();
    await bind;
    await expect(getCachedAvatarUri(AVATAR_URL)).resolves.toBeNull();

    // A's index was flushed under A's key: coming back finds it.
    switchTo(A);
    await persistentCache.setAccount(A);
    await expect(getCachedAvatarUri(AVATAR_URL)).resolves.toBe(fileOf(A));
  });

  it("get is the one hand-out: another account's file is a miss even from a stored index", async () => {
    // An index on disk that names A's file under B's key (a writer of an older build).
    mockStore[indexKey("s6b")] = indexOf({ k: entryAt(fileOf("s6a")) });
    switchTo("s6b");
    await persistentCache.setAccount("s6b");
    // The load drops it from the index: not B's file.
    await expect(persistentCache.getAll()).resolves.toEqual(new Map());
    // An index bound to an account that is not the open media account hands nothing out.
    switchTo("s6c");
    await persistentCache.setAccount("s6c");
    await persistentCache.set("k", entryAt(fileOf("s6c")));
    await expect(persistentCache.get("k")).resolves.toMatchObject({ cid: "c" });
    switchTo("s6d");
    await expect(persistentCache.get("k")).resolves.toBeNull();
    expect(mockWarn).toHaveBeenCalledWith("media.foreign_account_path", {
      cache: "persistentCache",
    });
  });
});

describe("an init that resumes after the account moved fills nothing of the next account's", () => {
  const ONE = "s1a";
  const TWO = "s1b";

  it("the late init, half-way through its entries, does not fill, clear or truncate the next account's index", async () => {
    mockStore[indexKey(ONE)] = indexOf({ a: entryAt(fileOf(ONE)) });
    mockStore[indexKey(TWO)] = indexOf({ b: entryAt(fileOf(TWO)) });
    const twoBefore = mockStore[indexKey(TWO)];
    await persistentCache.setAccount(ONE);
    let releaseCheck!: () => void;
    let arrived!: () => void;
    const reachedCheck = new Promise<void>(r => (arrived = r));
    mockInfoGates.set(fileOf(ONE), {
      arrived,
      gate: new Promise<void>(r => (releaseCheck = r)),
    });
    const lateInit = persistentCache.initialize();
    await reachedCheck; // the init is half-way through its entries

    switchTo(TWO);
    void persistentCache.setAccount(TWO);
    expect([...(await persistentCache.getAll()).keys()]).toEqual(["b"]);

    releaseCheck();
    await lateInit;

    expect([...(await persistentCache.getAll()).keys()]).toEqual(["b"]);
    expect(mockStore[indexKey(TWO)]).toBe(twoBefore);
    expect(persistentCache.isInitialized()).toBe(true);
  });

  it("the late init failing does not clear the next account's index", async () => {
    mockStore[indexKey(ONE)] = "{ not json";
    mockStore[indexKey(TWO)] = indexOf({ b: entryAt(fileOf(TWO)) });
    await persistentCache.setAccount(ONE);
    const releaseOne = holdRead(indexKey(ONE));
    const lateInit = persistentCache.initialize();

    switchTo(TWO);
    void persistentCache.setAccount(TWO);
    await persistentCache.getAll();
    releaseOne();
    await lateInit;

    expect([...(await persistentCache.getAll()).keys()]).toEqual(["b"]);
  });

  it("the late init resuming does not clear the next account's pending init", async () => {
    mockStore[indexKey(ONE)] = indexOf({ a: entryAt(fileOf(ONE)) });
    mockStore[indexKey(TWO)] = indexOf({ b: entryAt(fileOf(TWO)) });
    await persistentCache.setAccount(ONE);
    const releaseOne = holdRead(indexKey(ONE));
    const lateInit = persistentCache.initialize();

    switchTo(TWO);
    void persistentCache.setAccount(TWO);
    const releaseTwo = holdRead(indexKey(TWO));
    const first = persistentCache.getAll(); // starts TWO's init, held
    await Promise.resolve();
    releaseOne();
    await lateInit; // ONE's init resumes and ends while TWO's is pending
    const second = persistentCache.getAll(); // must join TWO's init, not start a second
    releaseTwo();
    await Promise.all([first, second]);

    expect(mockGetCalls.filter(k => k === indexKey(TWO))).toHaveLength(1);
  });
});

describe("a write that outlives an await is for the account that began it", () => {
  it("a set caught by a switch is refused and persists nothing for either account", async () => {
    mockStore[indexKey("s2a")] = indexOf({});
    mockStore[indexKey("s2b")] = indexOf({ keep: entryAt(fileOf("s2b")) });
    const twoBefore = mockStore[indexKey("s2b")];
    await persistentCache.setAccount("s2a");
    const release = holdRead(indexKey("s2a"));
    const pending = persistentCache.set("k", entryAt(fileOf("s2a")));
    const outcome = expect(pending).rejects.toThrow(/account changed/);

    switchTo("s2b");
    void persistentCache.setAccount("s2b");
    release();
    await outcome;

    expect(mockStore[indexKey("s2b")]).toBe(twoBefore);
    expect(mockStore[indexKey("s2a")]).toBe(indexOf({}));
  });

  it("set refuses another account's file, and accepts the library kinds", async () => {
    await persistentCache.setAccount("s2c");
    await expect(persistentCache.set("k", entryAt(fileOf("s2d")))).rejects.toThrow(/outside/);
    await expect(persistentCache.set("k", entryAt("file:///elsewhere/x"))).rejects.toThrow(
      /outside/,
    );
    for (const dir of ["ImagePicker", "ImageManipulator", "DocumentPicker"]) {
      await expect(
        persistentCache.set(`lib-${dir}`, entryAt(`file:///cache/${dir}/x.jpg`)),
      ).resolves.toBeUndefined();
    }
  });

  it("set refuses VideoThumbnails: nothing indexes it, adoptThumbnail moves thumbnails into the account", async () => {
    await persistentCache.setAccount("s2v");
    await expect(
      persistentCache.set("k", entryAt("file:///cache/VideoThumbnails/x.jpg")),
    ).rejects.toThrow(/outside/);
  });

  it("a clearAll caught by a switch neither clears nor un-persists the next account's index", async () => {
    mockStore[indexKey("s2e")] = indexOf({ a: entryAt(fileOf("s2e")) });
    mockStore[indexKey("s2f")] = indexOf({ b: entryAt(fileOf("s2f")) });
    await persistentCache.setAccount("s2e");
    await persistentCache.getAll();
    let releaseDelete!: () => void;
    mockDeleteGate = new Promise<void>(r => (releaseDelete = r));
    const pending = persistentCache.clearAll();
    const outcome = expect(pending).rejects.toThrow(/account changed/);

    switchTo("s2f");
    void persistentCache.setAccount("s2f");
    await persistentCache.getAll();
    releaseDelete();
    await outcome;

    expect([...(await persistentCache.getAll()).keys()]).toEqual(["b"]);
    expect(mockStore[indexKey("s2f")]).toBeDefined();
  });

  it("a prune caught by a switch evicts nothing from the next account's map", async () => {
    const unregister = registerSoleCopyReader(async () => new Set());
    await persistentCache.setAccount("s2g");
    await persistentCache.set("old", { ...entryAt(fileOf("s2g")), fileSize: 1 });
    let releaseDelete!: () => void;
    mockDeleteGate = new Promise<void>(r => (releaseDelete = r));
    // The sizes are measured with getInfoAsync (1 byte each); a limit of 0 evicts.
    const pending = persistentCache.prune(0, "avatars");
    const outcome = expect(pending).rejects.toThrow(/account changed/);
    await Promise.resolve();

    switchTo("s2h");
    void persistentCache.setAccount("s2h");
    await persistentCache.set("mine", entryAt(fileOf("s2h")));
    releaseDelete();
    await outcome;

    expect([...(await persistentCache.getAll()).keys()]).toEqual(["mine"]);
    unregister();
  });
});

describe("a read that outlives a switch", () => {
  it("answers nothing of A's to B, and deletes nothing of B's", async () => {
    const aFile = fileOf("g1a");
    const bFile = fileOf("g1b");
    mockStore[indexKey("g1a")] = indexOf({ k: entryAt(aFile) });
    mockStore[indexKey("g1b")] = indexOf({ k: entryAt(bFile) });
    switchTo("g1a");
    await persistentCache.setAccount("g1a");
    await persistentCache.getAll();
    let arrived!: () => void;
    const reached = new Promise<void>(r => (arrived = r));
    let release!: () => void;
    mockInfoGates.set(aFile, { arrived, gate: new Promise<void>(r => (release = r)) });
    mockMissing.add(aFile); // the check will find A's file gone, and want to delete the entry
    const late = persistentCache.get("k");
    await reached;

    switchTo("g1b");
    void persistentCache.setAccount("g1b");
    await persistentCache.getAll();
    release();

    await expect(late).resolves.toBeNull();
    expect(mockDeleted).toEqual([]); // B's file survives
    expect([...(await persistentCache.getAll()).keys()]).toEqual(["k"]);
    await expect(persistentCache.get("k")).resolves.toMatchObject({ uri: bFile });
  });
});

describe("a read caught by a switch while its index loads", () => {
  it("is not answered from the next account's index", async () => {
    mockStore[indexKey("g2a")] = indexOf({ k: entryAt(fileOf("g2a")) });
    mockStore[indexKey("g2b")] = indexOf({ k: entryAt(fileOf("g2b")) });
    switchTo("g2a");
    await persistentCache.setAccount("g2a");
    const release = holdRead(indexKey("g2a"));
    const late = persistentCache.get("k"); // asked as g2a, its index still loading

    switchTo("g2b");
    void persistentCache.setAccount("g2b");
    await persistentCache.getAll(); // g2b's index is loaded and holds "k"
    release();

    await expect(late).resolves.toBeNull();
  });
});

describe("an A to B to A switch inside one init window", () => {
  it("does not let the old init overwrite the new A's map", async () => {
    const oldEntry = entryAt(fileOf("t1"), "old");
    const newEntry = entryAt(fileOf("t1"), "new");
    mockStore[indexKey("t1")] = indexOf({ old: oldEntry });
    mockStore[indexKey("t2")] = indexOf({});
    switchTo("t1");
    await persistentCache.setAccount("t1");
    const releaseOld = holdRead(indexKey("t1")); // the first init's read is held
    const oldInit = persistentCache.initialize();

    switchTo("t2");
    void persistentCache.setAccount("t2");
    switchTo("t1");
    void persistentCache.setAccount("t1"); // the same key again, a new bind
    mockStore[indexKey("t1")] = indexOf({ new: newEntry });
    expect([...(await persistentCache.getAll()).keys()]).toEqual(["new"]);

    releaseOld();
    await oldInit;

    expect([...(await persistentCache.getAll()).keys()]).toEqual(["new"]);
  });
});

describe("a stored index of another version", () => {
  it("is dropped: the init completes, the key is removed, nothing waits on itself", async () => {
    mockStore[indexKey("ver")] = JSON.stringify({
      version: 0,
      entries: { x: entryAt(fileOf("ver")) },
    });
    await persistentCache.setAccount("ver");
    await expect(persistentCache.getAll()).resolves.toEqual(new Map());
    expect(persistentCache.isInitialized()).toBe(true);
    expect(mockStore[indexKey("ver")]).toBeUndefined();
    await expect(persistentCache.set("k", entryAt(fileOf("ver")))).resolves.toBeUndefined();
  });
});

describe("the login picker's own copies", () => {
  const ROOT = "ab12cd";
  const pickerFile = `${pickerAvatarDirFor(ROOT)}avatar.jpg`;

  it("are not an open account's files, and are named explicitly as the picker's", () => {
    expect(isOpenAccountFile(pickerFile)).toBe(false);
    expect(pickerRootIdOf(pickerFile)).toBe(ROOT);
  });

  it("are no entry of any account's map, with an account open or none", () => {
    expect(sessionAvatarUri(pickerFile)).toBeNull();
    releaseMediaAccount(A);
    expect(sessionAvatarUri(pickerFile)).toBeNull();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  // Source reading, on purpose: UserAvatar is a React Native component and this
  // suite renders nothing (jest.config.cjs: node, react-native stubbed to
  // StyleSheet). What can be pinned is that a local-path avatar never reaches the
  // account's readers: the effect returns before them for a non-external url, and
  // the view draws it by `SealedImage uri={avatarUrl}`.
  it("are drawn by UserAvatar's local-path branch, which asks none of the account's readers", () => {
    const view = readFileSync(
      join(__dirname, "..", "..", "src/ui/UserAvatar/UserAvatar.tsx"),
      "utf8",
    );
    const marker = "// Show image directly from URI (for local file paths)";
    expect(view).toContain(marker);
    expect(view.slice(view.indexOf(marker), view.indexOf(marker) + 200)).toContain(
      "uri={avatarUrl}",
    );
    expect(view).toMatch(
      /const isExternal = isExternalUrl\(avatarUrl\);\s+if \(!isExternal\) \{\s+setImageLoading\(false\);\s+return;/,
    );
  });
});

describe("the composition root's bind", () => {
  // Source reading, on purpose: createLocalFirstInfra assembles the whole account
  // stack (database, rpc, sync) and cannot run here. The behaviour of the bind
  // itself is the "bind window" case above; this pins that the root calls it
  // synchronously, beside the media account, and no longer through an import.
  it("binds the index beside the media account, ahead of it, without a dynamic import", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const bind = root.indexOf("void persistentCache.setAccount(opts.currentUserId)");
    const media = root.indexOf("setMediaAccount(opts.currentUserId ?? null)");
    expect(bind).toBeGreaterThan(0);
    expect(media).toBeGreaterThan(bind);
    expect(root).not.toContain('import("@/shared/persistentCache")');
  });
});

describe("the link-preview card", () => {
  // Source reading, on purpose: the card is a React Native component. It used to
  // keep four account-scoped stores and a cached file per image URL; now
  // the picture is the message's own bytes, so there is no store to
  // scope and no file to guard.
  it("keeps no store and reads no file: the picture is the message's own bytes", () => {
    const card = readFileSync(
      join(__dirname, "..", "..", "src/ui/LinkPreviewCard/LinkPreviewCard.tsx"),
      "utf8",
    );
    // MUTATION: a per-URL cache (or a file read) comes back into the card.
    expect(card).not.toMatch(/AccountScopedMap|openAccountFileOrMiss|persistentCache/);
    expect(card).toContain("const imageUri = thumbDataUri(preview);");
  });
});

describe("the guard", () => {
  it("passes the open account's files and nothing else", () => {
    expect(openAccountFileOrMiss("guard-a", fileOf(A))).toBe(fileOf(A));
    expect(openAccountFileOrMiss("guard-b", fileOf(B))).toBeNull();
    expect(openAccountFileOrMiss("guard-c", `${mediaRootFor(A)}../${B}/x`)).toBeNull();
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it("names a cache once, not per read, until the log is reset", () => {
    openAccountFileOrMiss("guard-once", "file:///elsewhere/x");
    openAccountFileOrMiss("guard-once", "file:///elsewhere/y");
    expect(mockWarn.mock.calls.filter(c => c[1]?.cache === "guard-once")).toHaveLength(1);
    resetForeignAccountPathLog();
    openAccountFileOrMiss("guard-once", "file:///elsewhere/z");
    expect(mockWarn.mock.calls.filter(c => c[1]?.cache === "guard-once")).toHaveLength(2);
  });
});
