/**
 * Decrypted media does not stay on disk while the app is in the
 * background (Android, where `plain/` has no protection class).
 *
 * The real gate over the real disk, as `plain-media.test.ts`. On the way into
 * the background every copy goes, the ones mounted views hold included, but a
 * picture shown in the background (a call's picture-in-picture) and the hand-offs
 * another app may be reading; the holders are told to open again on the return.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import * as FileSystem from "expo-file-system/legacy";

import { holdNextList, realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import {
  handOffCopy,
  holdMediaKey,
  keepPlainMediaWhilePlaying,
  plainCopyStillLive,
  onPlainMediaReturn,
  openPlainMedia,
  plainMediaReturnEpoch,
  plainMediaReturned,
  sweepPlainMedia,
  sweepPlainMediaForBackground,
  writeSealedMedia,
} from "@/shared/plainMedia";

const WRAP = new Uint8Array(32).fill(5);
const ACCOUNT = "bg";
const PLAIN = Buffer.from("a photograph, in the clear, left open when the phone was put away");
const plainDir = `${realPath(FileSystem.cacheDirectory as string)}plain/`;
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);
const sealedUri = (name: string) => `${mediaRootFor(ACCOUNT)}${name}`;

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  setMediaAccount(ACCOUNT);
  holdMediaKey(ACCOUNT, WRAP);
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(mediaRootFor(ACCOUNT)), { recursive: true });
});

it("takes the copies mounted views hold, and tells them to open again on the return", async () => {
  const uri = sealedUri("attachment-bg1.jpg");
  await writeSealedMedia(uri, PLAIN);
  const shown = await openPlainMedia(uri);
  writeFileSync(`${plainDir}stale.jpg`, PLAIN);
  const heard: number[] = [];
  const off = onPlainMediaReturn(() => heard.push(plainMediaReturnEpoch()));
  try {
    const result = await sweepPlainMediaForBackground();
    // MUTATION: the background sweep spares the live file — the photo stays on disk.
    expect(plainFiles()).toEqual([]);
    expect(result).toEqual(
      expect.objectContaining({ evicted: 1, removed: 2, keptShownInBackground: 0 }),
    );
    const before = plainMediaReturnEpoch();
    plainMediaReturned();
    expect(heard).toEqual([before + 1]);
    // A second return with nothing taken tells nobody.
    plainMediaReturned();
    expect(heard).toHaveLength(1);
    // The view's late release deletes nothing of a new open's.
    const again = await openPlainMedia(uri);
    await shown.release();
    expect(existsSync(realPath(again.uri))).toBe(true);
    await again.release();
  } finally {
    off();
  }
});

it("spares a picture shown in the background and the hand-offs another app may read", async () => {
  const uri = sealedUri("attachment-bg2.jpg");
  await writeSealedMedia(uri, PLAIN);
  const pip = await openPlainMedia(uri, { shownInBackground: true });
  const copy = await handOffCopy(uri, "Shared.jpg");
  copy.leaveToSweep();
  const result = await sweepPlainMediaForBackground();
  expect(result.keptShownInBackground).toBe(1);
  expect(existsSync(realPath(pip.uri))).toBe(true);
  expect(existsSync(realPath(copy.uri))).toBe(true);
  await pip.release();
  // The return's sweep ends the hand-off that was given up.
  await sweepPlainMedia();
  expect(plainFiles()).toEqual([]);
});

it("keeps a memo's copy through the sweep only while it plays", async () => {
  const uri = sealedUri("voice-bg.m4a");
  await writeSealedMedia(uri, PLAIN);
  const memo = await openPlainMedia(uri);
  // Playing: the lock's sweep leaves the file under the player.
  const release = keepPlainMediaWhilePlaying(uri);
  let result = await sweepPlainMediaForBackground();
  // MUTATION: the playing hold ignored — the memo's file deleted under the player, it stops on unlock.
  expect(result.keptShownInBackground).toBe(1);
  expect(existsSync(realPath(memo.uri))).toBe(true);
  // Stopped: the next sweep takes it like any other file.
  release();
  release(); // twice is once
  result = await sweepPlainMediaForBackground();
  // MUTATION: the hold outlives the playback — a memo heard once stays decrypted on a locked phone.
  expect(result.evicted).toBe(1);
  expect(existsSync(realPath(memo.uri))).toBe(false);
  await memo.release();
});

it("a copy kept while playing is still the live copy at the return; an evicted one is not", async () => {
  const uri = sealedUri("voice-bg2.m4a");
  await writeSealedMedia(uri, PLAIN);
  const memo = await openPlainMedia(uri);
  const release = keepPlainMediaWhilePlaying(uri);
  await sweepPlainMediaForBackground();
  // MUTATION: a kept copy reported gone — the view shows "loading", the player is made anew, the memo stops.
  expect(plainCopyStillLive(uri, memo.uri)).toBe(true);
  // The view releases its own hold at the return before opening again: the playing
  // hold keeps the file (MUTATION: the hold is not a ref — the file is deleted under the player).
  await memo.release();
  expect(existsSync(realPath(memo.uri))).toBe(true);
  release();
  await new Promise(r => setTimeout(r, 20));
  expect(existsSync(realPath(memo.uri))).toBe(false);
  // Evicted: no longer the live copy.
  const other = await openPlainMedia(uri);
  await sweepPlainMediaForBackground();
  expect(plainCopyStillLive(uri, other.uri)).toBe(false);
  await other.release();
});

it("a playing hold on a path with no decrypted copy keeps nothing", async () => {
  const release = keepPlainMediaWhilePlaying(sealedUri("never-opened.m4a"));
  release();
  const result = await sweepPlainMediaForBackground();
  expect(result.keptShownInBackground).toBe(0);
});

it("a copy a decrypt is still writing is deleted when the decrypt ends", async () => {
  const uri = sealedUri("attachment-bg3.jpg");
  await writeSealedMedia(uri, PLAIN);
  const opening = openPlainMedia(uri);
  const result = await sweepPlainMediaForBackground();
  expect(result.evicted).toBe(1);
  const media = await opening;
  // Settles after the holder's own wait on the decrypt.
  await new Promise(r => setTimeout(r, 20));
  expect(existsSync(realPath(media.uri))).toBe(false);
  await media.release();
  plainMediaReturned();
});

describe("a copy opened while the sweep awaits the disk is judged by the same rule", () => {
  /** Run the background sweep with its directory listing held while `meanwhile` runs. */
  async function sweepWhile<T>(meanwhile: () => Promise<T>): Promise<T> {
    // A directory to list: the sweep returns before listing when there is none.
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(`${plainDir}stale.jpg`, PLAIN);
    let list!: () => void;
    holdNextList(new Promise<void>(resolve => (list = resolve)));
    const sweeping = sweepPlainMediaForBackground();
    await new Promise(r => setTimeout(r, 10));
    const value = await meanwhile();
    list();
    await sweeping;
    return value;
  }

  it("an ordinary copy is taken from its holder, not deleted under it while still live", async () => {
    const uri = sealedUri("attachment-mid.jpg");
    await writeSealedMedia(uri, PLAIN);
    const opened = await sweepWhile(() => openPlainMedia(uri));
    // MUTATION: the held copies read once, before the awaits — the file is deleted while the
    // gate still calls it the live copy, and a failed read of it clears an avatar's cache.
    expect(existsSync(realPath(opened.uri))).toBe(false);
    expect(plainCopyStillLive(uri, opened.uri)).toBe(false);
    await opened.release();
  });

  it("a copy shown in the background, opened meanwhile, is kept", async () => {
    const uri = sealedUri("attachment-pip.jpg");
    await writeSealedMedia(uri, PLAIN);
    const opened = await sweepWhile(() => openPlainMedia(uri, { shownInBackground: true }));
    expect(existsSync(realPath(opened.uri))).toBe(true);
    expect(plainCopyStillLive(uri, opened.uri)).toBe(true);
    await opened.release();
  });
});
