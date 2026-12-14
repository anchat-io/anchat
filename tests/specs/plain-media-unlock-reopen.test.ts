/**
 * One open per refusal and one per unlock: the copy opened at the unlock is the copy kept.
 *
 * A holder whose open the lock refused (`locked`) opens again when the media key is held. That
 * reopening used to hang on the state itself: leaving `locked` for `ready` ran the open again,
 * and its cleanup released the copy just opened while the image was reading it. On an Android
 * phone every avatar on screen failed ENOENT at each unlock, was taken for a bad file, and its
 * good sealed cache was cleared and downloaded again.
 *
 * The REAL hook (react-dom/client with a stub container, as plain-media-hook.test.ts) over the
 * real gate and the real disk; the lock is the gate's own (`holdMediaKeyLocked`).
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import * as React from "react";
import * as FileSystem from "expo-file-system/legacy";

import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import { holdMediaKey, holdMediaKeyLocked, writeSealedMedia } from "@/shared/plainMedia";
import { usePlainMediaState, type PlainMediaState } from "@/presentation/hooks/usePlainMedia";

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

const ACCOUNT = "unlock-reopen";
const KEY = new Uint8Array(32).fill(6);
const plainDir = `${realPath(FileSystem.cacheDirectory as string)}plain/`;
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);
const sealed = `${mediaRootFor(ACCOUNT)}avatars/friend.jpg`;
const debug = logger.debug as jest.Mock;
const lockedOpens = () => debug.mock.calls.filter(([e]) => e === "media.plain_open_locked").length;

let root: { render(el: React.ReactElement): void; unmount(): void };
let seen: PlainMediaState;
/** Every state a render was handed, with whether its copy was on disk at that render. */
const renders: Array<{ state: PlainMediaState; onDisk: boolean | null }> = [];
function Probe(props: { uri: string }): null {
  seen = usePlainMediaState(props.uri);
  renders.push({
    state: seen,
    onDisk: seen.kind === "ready" ? existsSync(realPath(seen.uri)) : null,
  });
  return null;
}
const settle = () =>
  act(async () => {
    for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 5));
  });
const show = async () => {
  await act(async () => root.render(React.createElement(Probe, { uri: sealed })));
  await settle();
};

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  debug.mockReset();
  renders.length = 0;
  setMediaAccount(ACCOUNT);
  holdMediaKey(ACCOUNT, KEY);
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(`${mediaRootFor(ACCOUNT)}avatars/`), { recursive: true });
  await writeSealedMedia(sealed, Buffer.from("a friend's face"));
  holdMediaKeyLocked(ACCOUNT);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  await settle();
});

it("a refusal is one open: the state is locked and the open is not run again for it", async () => {
  await show();
  expect(seen.kind).toBe("locked");
  // MUTATION: the open depends on the state turning `locked` — every refusal opens twice.
  expect(lockedOpens()).toBe(1);
  expect(plainFiles()).toEqual([]);
});

it("the copy opened at the unlock is the copy kept, on disk at every render", async () => {
  await show();
  await act(async () => holdMediaKey(ACCOUNT, KEY));
  await settle();
  expect(seen.kind).toBe("ready");
  const ready = renders.filter(r => r.state.kind === "ready");
  const copies = new Set(ready.map(r => (r.state.kind === "ready" ? r.state.uri : null)));
  // MUTATION: the open depends on the state leaving `locked` — the copy is released under its
  // image and a second one made: two copies, one of them gone while it was shown.
  expect(copies.size).toBe(1);
  expect(ready.every(r => r.onDisk)).toBe(true);
  expect(plainFiles()).toHaveLength(1);
});

it("a key held while the refusal settles is not lost: the open runs again and is ready", async () => {
  // The unlock lands between the gate's refusal and the state being set.
  debug.mockImplementation((event: string) => {
    if (event === "media.plain_open_locked") holdMediaKey(ACCOUNT, KEY);
  });
  await show();
  // MUTATION: only an epoch move seen after the state was set reopens — it stays locked.
  expect(seen.kind).toBe("ready");
  expect(plainFiles()).toHaveLength(1);
});
