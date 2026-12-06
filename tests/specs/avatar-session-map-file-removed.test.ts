/**
 * `media.plain_open_failed` — SealedFileIoError "open the input failed: No
 * such file or directory", logged while group screens opened.
 *
 * The avatar session map holds PATHS and the render path trusts a held path without reading
 * the disk (the fast path of UserAvatar's effect, `sessionAvatarUri`). The persistent cache
 * index deleted files (an erased conversation's picture, an eviction, a forgotten entry) and
 * never told the map, so the next draw of that avatar opened a sealed file that was gone, and
 * only the three-attempt retry brought the picture back. Now every deletion of the index is
 * announced and the map drops the path in the same breath.
 */
jest.mock("@/infrastructure/logger", () => ({ logger: { warn: jest.fn() } }));
jest.mock("@/shared/plainMedia", () => ({
  ...jest.requireActual("@/shared/plainMedia"),
  ...jest.requireActual("../helpers/cacheIndexCodec").identitySeal,
}));
jest.mock("@/infrastructure/infraSingleton", () => ({
  tryGetLocalFirstInfra: () => ({ rpc: { getConnectionState: () => "connected" } }),
}));
jest.mock("@/services/AttachmentService", () => ({ downloadUserAvatar: jest.fn() }));
const mockDeleted: string[] = [];
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
  getInfoAsync: async (uri: string) => ({ exists: true, size: uri.includes("one") ? 100 : 1 }),
  deleteAsync: async (uri: string) => {
    mockDeleted.push(uri);
  },
}));
const mockStore: Record<string, string> = {};
jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: async (k: string) => (k in mockStore ? mockStore[k] : null),
    setItem: async (k: string, v: string) => {
      mockStore[k] = v;
    },
    removeItem: async (k: string) => {
      delete mockStore[k];
    },
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AccountScopedMap } from "@/shared/accountScopedMap";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import persistentCache from "@/shared/persistentCache";
import { registerSoleCopyReader } from "@/shared/soleCopyGuard";
import { sessionAvatarUri, sessionAvatarUriCache } from "@/ui/UserAvatar/avatarFetch";

const A = "removed-a";
const file = (name: string) => `${mediaRootFor(A)}avatars/${name}.jpg`;
const entry = (uri: string) => ({
  uri,
  timestamp: 1,
  fileSize: 1,
  cid: "c",
  type: "image" as const,
});

beforeAll(() => registerSoleCopyReader(async () => new Set<string>()));
beforeEach(async () => {
  mockDeleted.length = 0;
  setMediaAccount(A);
  await persistentCache.setAccount(A);
  await persistentCache.clearAll();
  sessionAvatarUriCache.clear();
});

async function held(key: string, uri: string) {
  await persistentCache.set(key, entry(uri));
  sessionAvatarUriCache.set(key, uri);
  expect(sessionAvatarUri(key)).toBe(uri);
}

describe("a file the index deletes leaves the session map", () => {
  it("a forgotten entry (an erased conversation's picture, clearCachedAvatar)", async () => {
    // MUTATION: no announceRemoved in deleteFor — the map keeps handing out the deleted path.
    await held("avatar_c1_QmG", file("g"));
    await held("avatar_c2_QmH", file("h"));
    await persistentCache.delete("avatar_c1_QmG");
    expect(mockDeleted).toContain(file("g"));
    expect(sessionAvatarUri("avatar_c1_QmG")).toBeNull();
    expect(sessionAvatarUri("avatar_c2_QmH")).toBe(file("h"));
  });

  it("an eviction", async () => {
    // MUTATION: no announceRemoved in prune.
    await held("k1", file("one"));
    await persistentCache.set("k1", { ...entry(file("one")), fileSize: 100 });
    await persistentCache.prune(10, "avatars");
    expect(mockDeleted).toContain(file("one"));
    expect(sessionAvatarUri("k1")).toBeNull();
  });

  it("an erase of the whole index", async () => {
    // MUTATION: no announceRemoved in clearAll.
    await held("k2", file("two"));
    await persistentCache.clearAll();
    expect(sessionAvatarUri("k2")).toBeNull();
  });

  it("every key holding the same path is dropped, and a key holding another is kept", () => {
    // MUTATION: deleteValue stops at the first match.
    const map = new AccountScopedMap<string>();
    setMediaAccount("map-a");
    map.set("x", "p");
    map.set("y", "p");
    map.set("z", "q");
    expect(map.deleteValue("p")).toBe(2);
    expect([map.get("x"), map.get("y"), map.get("z")]).toEqual([undefined, undefined, "q"]);
  });
});

describe("the failure is told by kind when it still happens", () => {
  const hook = readFileSync(
    join(__dirname, "../../src/presentation/hooks/usePlainMedia.ts"),
    "utf8",
  );
  it("logs the area of the file and the error's name, never its path", () => {
    // MUTATION: drop `area` — the next device log cannot tell an avatar from an attachment.
    expect(hook).toContain("area: mediaAreaOf(uri)");
    expect(hook).toContain("errorName:");
    expect(hook).not.toMatch(/logger\.error\("media\.plain_open_failed"[^;]*\buri\b[^,)]/s);
  });

  it("mediaAreaOf names the directory under the account, and nothing else", () => {
    const { mediaAreaOf } = require("@/shared/plainMedia");
    expect(mediaAreaOf(`${mediaRootFor(A)}avatars/x.jpg`)).toBe("avatars");
    expect(mediaAreaOf(`${mediaRootFor(A)}attachments/c/x.bin`)).toBe("attachments");
    expect(mediaAreaOf("file:///elsewhere/x.jpg")).toBeNull();
  });
});
