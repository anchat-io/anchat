/**
 * What the share sheet left behind and nobody holds is deleted: at launch, on
 * every arrival and on an account erase (sweepShareInbox).
 *
 * On iOS the share extension writes into the App Group container, which the
 * legacy file-system API refuses to delete from: the container URI the app is
 * handed (`/var/...`) is not the path the legacy API knows the container by
 * (`/private/var/...`), so every delete was refused as not writable and every
 * shared file stayed on the phone. The legacy mock below refuses exactly that,
 * so a sweep that goes back to it fails here.
 *
 * Android's inbox is the module's directory in the app's cache, swept by the
 * legacy API as before.
 */

const CONTAINER = "file:///var/mobile/Containers/Shared/AppGroup/0F0E-GROUP/";
// The share extension names its files from the container URL the system gives it.
const PAYLOAD_CONTAINER = "file:///private/var/mobile/Containers/Shared/AppGroup/0F0E-GROUP/";
const ANDROID_INBOX = "file:///data/user/0/io.example/cache/ShareIntent/";

const mockPlatform = { OS: "ios" };
jest.mock("react-native", () => ({
  get Platform() {
    return mockPlatform;
  },
}));

const mockLog: { event: string; fields: unknown }[] = [];
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (event: string, fields: unknown) => mockLog.push({ event, fields }),
    warn: () => {},
    error: () => {},
    debug: () => {},
  },
}));

jest.mock("expo-constants", () => ({
  __esModule: true,
  default: { expoConfig: { extra: { shareAppGroup: "group.io.example.share" } } },
}));

/** One directory's entries by name; a name is a file or a directory. */
const mockFs = {
  container: new Map<string, "file" | "dir">(),
  android: new Map<string, "file" | "dir">(),
  containerExists: true,
  failDelete: new Set<string>(),
  vanishOnDelete: new Set<string>(),
  legacyDeleted: [] as string[],
};

// The real module maps both entries to one stub, so this mock is both.
jest.mock("expo-file-system/legacy", () => {
  const container = "file:///var/mobile/Containers/Shared/AppGroup/0F0E-GROUP/";
  const android = "file:///data/user/0/io.example/cache/ShareIntent/";
  const nameIn = (dir: string, uri: string) =>
    uri.startsWith(dir) ? uri.slice(dir.length).replace(/\/$/, "") : null;

  class File {
    uri: string;
    constructor(uri: string) {
      this.uri = uri;
    }
    get name() {
      return this.uri.replace(/\/$/, "").split("/").pop() as string;
    }
    get exists() {
      const name = nameIn(container, this.uri);
      return name !== null && mockFs.container.get(name) === "file";
    }
    delete() {
      const name = nameIn(container, this.uri) as string;
      if (mockFs.vanishOnDelete.has(name)) {
        mockFs.container.delete(name);
        throw new Error("path does not exist");
      }
      if (mockFs.failDelete.has(name)) throw new Error("unable to delete");
      mockFs.container.delete(name);
    }
  }
  class Directory {
    uri: string;
    constructor(uri: string) {
      this.uri = uri;
    }
    get exists() {
      return this.uri === container && mockFs.containerExists;
    }
    list() {
      return [...mockFs.container].map(([name, kind]) =>
        kind === "dir" ? new Directory(`${container}${name}/`) : new File(`${container}${name}`),
      );
    }
  }

  return {
    Directory,
    File,
    Paths: { appleSharedContainers: { "group.io.example.share": { uri: container } } },
    documentDirectory: "file:///data/user/0/io.example/files/",
    cacheDirectory: "file:///data/user/0/io.example/cache/",
    getInfoAsync: async (uri: string) => {
      if (uri === android) return { exists: true, isDirectory: true };
      const name = nameIn(android, uri);
      const kind = name === null ? undefined : mockFs.android.get(name);
      return kind ? { exists: true, isDirectory: kind === "dir" } : { exists: false };
    },
    readDirectoryAsync: async (uri: string) => {
      if (uri === container) return [...mockFs.container.keys()];
      return [...mockFs.android.keys()];
    },
    deleteAsync: async (uri: string) => {
      // What the legacy API does on a phone for anything in the App Group container.
      if (uri.startsWith(container)) {
        throw Object.assign(new Error("not writable"), { code: "ERR_FILE_NOT_WRITABLE" });
      }
      mockFs.legacyDeleted.push(uri);
      const name = nameIn(android, uri);
      if (name !== null) mockFs.android.delete(name);
    },
    moveAsync: async () => {},
    copyAsync: async () => {},
    makeDirectoryAsync: async () => {},
  };
});

import { shareSourceRoot, sweepShareInbox } from "@/features/share/shareFileOps";
import type { SharedFile } from "@/features/share/shareIntake";

function shared(path: string): SharedFile {
  return {
    path,
    fileName: "IMG_0001.jpg",
    mimeType: "image/jpeg",
    size: 9,
    width: null,
    height: null,
    duration: null,
  };
}

beforeEach(() => {
  mockPlatform.OS = "ios";
  mockLog.length = 0;
  mockFs.containerExists = true;
  mockFs.failDelete.clear();
  mockFs.vanishOnDelete.clear();
  mockFs.legacyDeleted.length = 0;
  mockFs.container = new Map<string, "file" | "dir">([
    ["A1.jpg", "file"],
    ["B2.mov", "file"],
    ["C3.pdf", "file"],
    [".com.apple.mobile_container_manager.metadata.plist", "file"],
    ["notifications", "dir"],
  ]);
  mockFs.android = new Map<string, "file" | "dir">([
    ["A1.jpg", "file"],
    ["B2.mov", "file"],
    ["leftover", "dir"],
  ]);
});

describe("iOS: the App Group inbox", () => {
  it("the inbox is the App Group container the share extension writes to", () => {
    expect(shareSourceRoot()).toBe(CONTAINER);
  });

  it("a launch sweep deletes every shared file nobody holds, and says only how many", async () => {
    await expect(sweepShareInbox([])).resolves.toBe(3);
    expect([...mockFs.container.keys()].sort()).toEqual(
      [".com.apple.mobile_container_manager.metadata.plist", "notifications"].sort(),
    );
    expect(mockLog).toEqual([{ event: "share.inbox_swept", fields: { deleted: 3 } }]);
    expect(JSON.stringify(mockLog)).not.toMatch(/A1|B2|C3|file:|AppGroup/);
  });

  it("never goes through the legacy API, which refuses the container", async () => {
    await sweepShareInbox([]);
    expect(mockFs.legacyDeleted).toEqual([]);
  });

  it("an arrival keeps the payload being handed over, however its path spells the container", async () => {
    const payload = [shared(`${PAYLOAD_CONTAINER}A1.jpg`), shared(`${CONTAINER}C3.pdf`)];
    await expect(sweepShareInbox(payload)).resolves.toBe(1);
    expect(mockFs.container.has("A1.jpg")).toBe(true);
    expect(mockFs.container.has("C3.pdf")).toBe(true);
    expect(mockFs.container.has("B2.mov")).toBe(false);
  });

  it("leaves the notification directory and the container's hidden metadata alone", async () => {
    await sweepShareInbox([]);
    expect(mockFs.container.get("notifications")).toBe("dir");
    expect(mockFs.container.has(".com.apple.mobile_container_manager.metadata.plist")).toBe(true);
  });

  it("an empty inbox deletes nothing and logs nothing", async () => {
    mockFs.container = new Map([["notifications", "dir"]]);
    await expect(sweepShareInbox([])).resolves.toBe(0);
    expect(mockLog).toEqual([]);
  });

  it("a missing container deletes nothing", async () => {
    mockFs.containerExists = false;
    await expect(sweepShareInbox([])).resolves.toBe(0);
    expect(mockLog).toEqual([]);
  });

  it("a file gone before its delete is not counted and stops nothing", async () => {
    mockFs.vanishOnDelete.add("A1.jpg");
    await expect(sweepShareInbox([])).resolves.toBe(2);
    expect(mockLog).toEqual([{ event: "share.inbox_swept", fields: { deleted: 2 } }]);
  });

  it("a file that cannot be deleted is a failure for the caller to log", async () => {
    mockFs.failDelete.add("B2.mov");
    await expect(sweepShareInbox([])).rejects.toThrow("unable to delete");
  });
});

describe("Android: the module's directory in the cache, as before", () => {
  beforeEach(() => {
    mockPlatform.OS = "android";
  });

  it("deletes every entry nobody holds through the legacy API, directories too", async () => {
    expect(shareSourceRoot()).toBe(ANDROID_INBOX);
    await expect(sweepShareInbox([shared(`${ANDROID_INBOX}A1.jpg`)])).resolves.toBe(2);
    expect(mockFs.legacyDeleted.sort()).toEqual(
      [`${ANDROID_INBOX}B2.mov`, `${ANDROID_INBOX}leftover`].sort(),
    );
    expect(mockFs.android.has("A1.jpg")).toBe(true);
    expect(mockLog).toEqual([{ event: "share.inbox_swept", fields: { deleted: 2 } }]);
  });

  it("never touches the App Group container", async () => {
    await sweepShareInbox([]);
    expect(mockFs.container.size).toBe(5);
  });
});
