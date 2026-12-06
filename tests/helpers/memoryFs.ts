/**
 * An in-memory `expo-file-system/legacy` for the specs that need files to really
 * exist, be listed, moved and deleted (the login picker's avatar
 * copies). A directory must exist before a file is written into it and a move
 * needs its source, as on a device — a store that forgave a missing directory
 * would pass a write the phone refuses.
 *
 *   jest.mock("expo-file-system/legacy", () => require("../helpers/memoryFs").memoryFs());
 */

export interface MemoryFs {
  cacheDirectory: string;
  documentDirectory: string;
  EncodingType: { Base64: "base64"; UTF8: "utf8" };
  getInfoAsync: jest.Mock;
  makeDirectoryAsync: jest.Mock;
  writeAsStringAsync: jest.Mock;
  readAsStringAsync: jest.Mock;
  deleteAsync: jest.Mock;
  moveAsync: jest.Mock;
  readDirectoryAsync: jest.Mock;
  /** Test-only. Path → base64 content. */
  __files: Map<string, string>;
  __dirs: Set<string>;
  /** Test-only. A path whose delete throws. */
  __refuseDelete: Set<string>;
  /** Test-only. A path prefix any info/list/write on which throws. */
  __unreadable: { prefix: string | null };
  /** Test-only. Every write throws this (null = behave). */
  __failWrites: { message: string | null };
  __reset: () => void;
}

export function memoryFs(): MemoryFs {
  const files = new Map<string, string>();
  const dirs = new Set<string>(["file:///docs/", "file:///cache/"]);
  const refuseDelete = new Set<string>();
  const unreadable: { prefix: string | null } = { prefix: null };
  const failWrites: { message: string | null } = { message: null };

  const parentOf = (path: string): string => {
    const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
    return trimmed.slice(0, trimmed.lastIndexOf("/") + 1);
  };
  const guard = (path: string) => {
    if (unreadable.prefix && path.startsWith(unreadable.prefix)) {
      throw new Error("file system unavailable");
    }
  };

  const fs: MemoryFs = {
    cacheDirectory: "file:///cache/",
    documentDirectory: "file:///docs/",
    EncodingType: { Base64: "base64", UTF8: "utf8" },
    __files: files,
    __dirs: dirs,
    __refuseDelete: refuseDelete,
    __unreadable: unreadable,
    __failWrites: failWrites,
    __reset: () => {
      files.clear();
      dirs.clear();
      dirs.add("file:///docs/");
      dirs.add("file:///cache/");
      refuseDelete.clear();
      unreadable.prefix = null;
      failWrites.message = null;
    },
    getInfoAsync: jest.fn(async (path: string) => {
      guard(path);
      const asDir = path.endsWith("/") ? path : `${path}/`;
      if (dirs.has(asDir)) return { exists: true, isDirectory: true, uri: path };
      if (files.has(path)) {
        return {
          exists: true,
          isDirectory: false,
          uri: path,
          size: Buffer.from(files.get(path) as string, "base64").length,
        };
      }
      return { exists: false, isDirectory: false, uri: path };
    }),
    makeDirectoryAsync: jest.fn(async (dir: string) => {
      let at = dir.endsWith("/") ? dir : `${dir}/`;
      while (at.length > "file:///".length) {
        dirs.add(at);
        at = parentOf(at);
      }
    }),
    writeAsStringAsync: jest.fn(async (path: string, content: string) => {
      guard(path);
      if (failWrites.message) throw new Error(failWrites.message);
      if (!dirs.has(parentOf(path))) throw new Error(`no directory for ${path}`);
      files.set(path, content);
    }),
    readAsStringAsync: jest.fn(async (path: string) => {
      guard(path);
      if (!files.has(path)) throw new Error(`no file ${path}`);
      return files.get(path) as string;
    }),
    deleteAsync: jest.fn(async (path: string) => {
      if (refuseDelete.has(path)) throw new Error("delete refused");
      files.delete(path);
      const asDir = path.endsWith("/") ? path : `${path}/`;
      for (const f of [...files.keys()]) if (f.startsWith(asDir)) files.delete(f);
      for (const d of [...dirs]) if (d.startsWith(asDir)) dirs.delete(d);
    }),
    moveAsync: jest.fn(async ({ from, to }: { from: string; to: string }) => {
      if (!files.has(from)) throw new Error(`no file ${from}`);
      if (files.has(to)) throw new Error(`${to} exists`);
      files.set(to, files.get(from) as string);
      files.delete(from);
    }),
    readDirectoryAsync: jest.fn(async (dir: string) => {
      guard(dir);
      const asDir = dir.endsWith("/") ? dir : `${dir}/`;
      if (!dirs.has(asDir)) throw new Error(`no directory ${dir}`);
      const names = new Set<string>();
      for (const f of files.keys()) {
        if (f.startsWith(asDir)) names.add(f.slice(asDir.length).split("/")[0]);
      }
      for (const d of dirs) {
        if (d !== asDir && d.startsWith(asDir)) names.add(d.slice(asDir.length).split("/")[0]);
      }
      return [...names];
    }),
  };
  return fs;
}
