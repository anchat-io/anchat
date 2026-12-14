/**
 * An avatar whose decrypted copy was taken is opened again, never downloaded again.
 *
 * After the vault's close deleted the decrypted copies (`plainMediaVaultsClosed`), an avatar
 * still held its old path: expo-image failed ENOENT on `cache/plain/…`, UserAvatar took that for a
 * bad cache, "cleared the stale encrypted user avatar cache" — the good sealed copy — and
 * downloaded it again, for every avatar on screen at every return. The copy being gone is not the
 * sealed file being bad: `SealedImage` opens it again from the sealed file and its `onError` (the
 * avatar's retry, which clears and downloads) never hears it. A copy that is still the live one
 * and does not read goes where it always went.
 *
 * The REAL hook SealedImage reads its copy through (`useShownPlainCopy`, react-dom/client with a
 * stub container, as plain-media-hook.test.ts) and the gate over the real disk; the image's read
 * failing is the call SealedImage makes from expo-image's `onError`.
 *
 * MUTATIONS, each fails a case below:
 *   - the failure of a copy that is gone judged as any other (the old retry: a download
 *     counted, the sealed copy cleared);
 *   - the hook not opened again for the holder's reopening (`reopen` not in its deps): no new
 *     copy, the image stays on the dead path.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import * as FileSystem from "expo-file-system/legacy";

import { holdNextList, realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import {
  holdMediaKey,
  openPlainMedia,
  sweepPlainMedia,
  sweepPlainMediaForBackground,
  writeSealedMedia,
} from "@/shared/plainMedia";
import { useShownPlainCopy, type ShownPlainCopy } from "@/presentation/hooks/usePlainMedia";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;
function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

const ACCOUNT = "avatar-gone";
const AVATAR = Buffer.from("a friend's face, sealed at rest, decrypted while it is on screen");
const plainDir = `${realPath(FileSystem.cacheDirectory as string)}plain/`;
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);
const sealed = `${mediaRootFor(ACCOUNT)}avatars/friend.jpg`;
const settle = () =>
  act(async () => {
    for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 5));
  });
let copy: ShownPlainCopy;
function Probe(props: { uri: string }): null {
  copy = useShownPlainCopy(props.uri);
  return null;
}
/** The path the image is handed. */
const shownPath = () => (copy.state.kind === "ready" ? copy.state.uri : null);
/** What SealedImage does with expo-image's `onError` for a decrypted copy: the copy it read. */
const imageFails = (readCopy: string | null = shownPath()) =>
  act(async () => {
    copy.readFailed(readCopy as string, () => {
      downloads += 1;
    });
  });

let root: { render(el: React.ReactElement): void; unmount(): void };
/** What UserAvatar's error path does: spend a retry, clear the sealed cache, download again. */
let downloads = 0;

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  downloads = 0;
  setMediaAccount(ACCOUNT);
  holdMediaKey(ACCOUNT, new Uint8Array(32).fill(4));
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(`${mediaRootFor(ACCOUNT)}avatars/`), { recursive: true });
  await writeSealedMedia(sealed, AVATAR);
  root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(Probe, { uri: sealed })));
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
  await settle();
});

it("the copy taken by the close: opened once more, nothing downloaded, the sealed copy untouched", async () => {
  const sealedBytes = readFileSync(realPath(sealed));
  const first = shownPath();
  expect(first).not.toBeNull();
  expect(plainFiles()).toHaveLength(1);

  // The vault's close takes the copy from under the mounted avatar.
  await sweepPlainMediaForBackground();
  expect(plainFiles()).toEqual([]);
  await imageFails();
  await settle();

  expect(downloads).toBe(0);
  // One open: one new copy, the image handed it.
  expect(plainFiles()).toHaveLength(1);
  const second = shownPath();
  expect(second).not.toBeNull();
  expect(second).not.toBe(first);
  expect(existsSync(realPath(second as string))).toBe(true);
  // The sealed copy is the same file, the same bytes.
  expect(readFileSync(realPath(sealed)).equals(sealedBytes)).toBe(true);
});

it("a live copy that does not read still goes to the error path", async () => {
  await imageFails();
  await settle();
  expect(downloads).toBe(1);
});

it("UserAvatar draws its sealed file through SealedImage, which reads it through the hook", () => {
  const read = (path: string) => readFileSync(join(__dirname, "../../src", path), "utf8");
  expect(read("ui/UserAvatar/UserAvatar.tsx")).toMatch(/<SealedImage\s+uri=\{effectiveLocalUri\}/);
  const image = read("ui/SealedImage/SealedImage.tsx");
  expect(image).toContain("const copy = useShownPlainCopy(uri);");
  expect(image).toMatch(/copy\.readFailed\(readCopy, \(\) => onError\?\.\(event\)\)/);
  // MUTATION: keyed by the read epoch alone — one view outlives its copy, and a late failure of
  // the copy it read before is judged against the one shown now.
  expect(image).toContain("key={`${readCopy}#${readRetry.readEpoch}`}");
});

it("a failure of a copy no longer shown is dropped: nothing downloaded, the copy shown kept", async () => {
  const first = shownPath();
  await sweepPlainMediaForBackground();
  await imageFails();
  await settle();
  const second = shownPath();
  expect(second).not.toBe(first);

  // The late error of the first view arrives now, after the holder moved to the second copy.
  // MUTATION: judged against the copy shown now — the live second copy is taken for a bad file
  // and the sealed avatar cache is cleared and downloaded again.
  await imageFails(first);
  await settle();
  expect(downloads).toBe(0);
  expect(shownPath()).toBe(second);
  expect(plainFiles()).toHaveLength(1);
});

it("a copy opened while the return's sweep lists the directory is not deleted under its holder", async () => {
  const other = `${mediaRootFor(ACCOUNT)}avatars/another.jpg`;
  await writeSealedMedia(other, Buffer.from("another face"));
  // The sweep has started and is listing the directory when another avatar opens its copy.
  let list!: () => void;
  holdNextList(new Promise<void>(resolve => (list = resolve)));
  const sweeping = sweepPlainMedia();
  await new Promise(r => setTimeout(r, 10));
  const opened = await openPlainMedia(other);
  list();
  await sweeping;
  // MUTATION: the live names taken once, before the listing — the new copy is deleted while
  // live, and its image fails ENOENT on a copy the gate still calls live.
  expect(existsSync(realPath(opened.uri))).toBe(true);
  expect(existsSync(realPath(shownPath() as string))).toBe(true);
  await opened.release();
});
