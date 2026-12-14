/**
 * `expo-file-system/legacy` over the real disk, under one directory per Jest
 * worker.
 *
 * The keyed-open specs need the database FILE to be a real file — a child process
 * opens it, and the spec reads its first bytes — and the media specs need a
 * directory they can list after the code under test has run. `memoryFs` (a Map)
 * serves neither. Only the calls the code under test makes are here.
 *
 *   jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
 *
 * The root is fixed per worker process, not per call: a spec that re-requires
 * modules (a "relaunch") must find the same files.
 */
import { mkdirSync, rmSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(tmpdir(), `anchat-nodefs-${process.pid}`);

const toPath = (uri: string) => uri.replace(/^file:\/\//, "");

/** A read held open until a spec lets it go (a decrypt caught half-way). */
let heldRead: Promise<void> | null = null;

/** Spec-side: the next `readAsStringAsync` waits for `until` before it reads. */
export function holdNextRead(until: Promise<void>): void {
  heldRead = until;
}

/**
 * A stat held open until a spec lets it go: the first step of the gate's open,
 * now that the decrypt itself is the native core's, file to file.
 */
let heldInfo: Promise<void> | null = null;

/** Spec-side: the next `getInfoAsync` waits for `until` before it answers. */
export function holdNextInfo(until: Promise<void>): void {
  heldInfo = until;
}

/** A delete held open until a spec lets it go (something lands while a sweep awaits it). */
let heldDelete: Promise<void> | null = null;

/** Spec-side: the next `deleteAsync` waits for `until` before it deletes. */
export function holdNextDelete(until: Promise<void>): void {
  heldDelete = until;
}

/** A directory listing held open until a spec lets it go (a copy opened while a sweep lists). */
let heldList: Promise<void> | null = null;

/** Spec-side: the next `readDirectoryAsync` waits for `until` before it lists. */
export function holdNextList(until: Promise<void>): void {
  heldList = until;
}

export function nodeFs() {
  mkdirSync(join(ROOT, "docs"), { recursive: true });
  mkdirSync(join(ROOT, "cache"), { recursive: true });
  return {
    documentDirectory: `file://${join(ROOT, "docs")}/`,
    cacheDirectory: `file://${join(ROOT, "cache")}/`,
    EncodingType: { Base64: "base64", UTF8: "utf8" },
    getInfoAsync: async (uri: string) => {
      if (heldInfo) {
        const wait = heldInfo;
        heldInfo = null;
        await wait;
      }
      try {
        const st = fs.statSync(toPath(uri));
        return {
          exists: true,
          isDirectory: st.isDirectory(),
          size: st.size,
          // Seconds, as the platform's.
          modificationTime: st.mtimeMs / 1000,
          uri,
        };
      } catch {
        return { exists: false, isDirectory: false, uri };
      }
    },
    makeDirectoryAsync: async (uri: string) => void mkdirSync(toPath(uri), { recursive: true }),
    deleteAsync: async (uri: string, opts?: { idempotent?: boolean }) => {
      if (heldDelete) {
        const wait = heldDelete;
        heldDelete = null;
        await wait;
      }
      if (!opts?.idempotent && !fs.existsSync(toPath(uri))) throw new Error("no such file");
      rmSync(toPath(uri), { recursive: true, force: true });
    },
    readAsStringAsync: async (
      uri: string,
      opts?: { encoding?: string; position?: number; length?: number },
    ) => {
      if (heldRead) {
        const wait = heldRead;
        heldRead = null;
        await wait;
      }
      const all = fs.readFileSync(toPath(uri));
      const from = opts?.position ?? 0;
      const part =
        opts?.length === undefined ? all.subarray(from) : all.subarray(from, from + opts.length);
      return opts?.encoding === "base64" ? part.toString("base64") : part.toString("utf8");
    },
    writeAsStringAsync: async (uri: string, data: string, opts?: { encoding?: string }) => {
      fs.writeFileSync(
        toPath(uri),
        opts?.encoding === "base64" ? Buffer.from(data, "base64") : data,
      );
    },
    copyAsync: async ({ from, to }: { from: string; to: string }) =>
      void fs.copyFileSync(toPath(from), toPath(to)),
    moveAsync: async ({ from, to }: { from: string; to: string }) =>
      void fs.renameSync(toPath(from), toPath(to)),
    readDirectoryAsync: async (uri: string) => {
      if (heldList) {
        const wait = heldList;
        heldList = null;
        await wait;
      }
      return fs.readdirSync(toPath(uri));
    },
  };
}

/** Spec-side: the real path of a `file://` URI, and the worker's root (for cleanup). */
export const realPath = toPath;
export function removeNodeFsRoot(): void {
  rmSync(ROOT, { recursive: true, force: true });
}
