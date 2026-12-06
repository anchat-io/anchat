/**
 * A mounted component holds its decrypted file for exactly as long as it is
 * mounted: `usePlainMediaState` is what every image, player
 * and viewer reads through, so this is where "released on unmount" and "released
 * when the path changes" are held.
 *
 * The REAL hook (react-dom/client with a stub container, as
 * bubble-sender-follows-profile.test.ts) over the real gate and the real disk.
 */
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import * as React from "react";
import * as FileSystem from "expo-file-system/legacy";

import { holdNextInfo, realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import { holdMediaKey, writeSealedMedia } from "@/shared/plainMedia";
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

const PLAIN = Buffer.from("the picture, in the clear");
const plainDir = `${realPath(FileSystem.cacheDirectory as string)}plain/`;
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);
const media = (name: string) => `${mediaRootFor("alice")}${name}`;

let root: { render(el: React.ReactElement): void; unmount(): void };
let seen: PlainMediaState;
const states: string[] = [];
/** Every state a render was handed, in order, with the path that render asked for. */
const renders: Array<{ asked: string | null; state: PlainMediaState }> = [];

function Probe(props: { uri: string | null }): null {
  seen = usePlainMediaState(props.uri);
  states.push(seen.kind);
  renders.push({ asked: props.uri, state: seen });
  return null;
}

// The decrypt is the native core's, on a worker thread: real time
// passes, not only turns of the loop.
const settle = () =>
  act(async () => {
    for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 5));
  });
const show = async (uri: string | null) => {
  await act(async () => root.render(React.createElement(Probe, { uri })));
  await settle();
};

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  states.length = 0;
  renders.length = 0;
  setMediaAccount("alice");
  holdMediaKey("alice", new Uint8Array(32).fill(2));
  await FileSystem.deleteAsync(mediaRootFor("alice"), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(mediaRootFor("alice")), { recursive: true });
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
});

it("is loading, then ready with the decrypted copy, and the copy is gone with the component", async () => {
  await writeSealedMedia(media("a.jpg"), PLAIN);
  await show(media("a.jpg"));
  expect(states[0]).toBe("loading");
  expect(seen.kind).toBe("ready");
  expect(plainFiles()).toHaveLength(1);

  await act(async () => root.unmount());
  await settle();
  // MUTATION: no release on unmount — the picture stays on disk after it left the screen.
  expect(plainFiles()).toEqual([]);
  root = createRoot(fakeContainer());
});

it("releases the old file when the path changes, and never answers for the old path", async () => {
  await writeSealedMedia(media("a.jpg"), PLAIN);
  await writeSealedMedia(media("b.jpg"), Buffer.from("another picture"));
  await show(media("a.jpg"));
  const first = seen.kind === "ready" ? seen.uri : null;
  const before = renders.length;
  await show(media("b.jpg"));
  // MUTATION: a state answers for the path it was made for, not the one asked
  // now — one render would draw a's picture where b's was asked for.
  for (const r of renders.slice(before)) {
    if (r.asked === media("b.jpg")) expect(r.state.kind === "ready" && r.state.uri).not.toBe(first);
  }
  expect(seen.kind).toBe("ready");
  expect(plainFiles()).toHaveLength(1);
  expect(seen.kind === "ready" && seen.uri).not.toBe(first);
  await show(null);
  expect(seen.kind).toBe("none");
  expect(plainFiles()).toEqual([]);
});

it("passes a URI that is not a media path through at once, with no file", async () => {
  await show("https://example.org/a.png");
  expect(states[0]).toBe("ready");
  expect(seen).toEqual({ kind: "ready", uri: "https://example.org/a.png" });
  expect(plainFiles()).toEqual([]);
});

it("says 'failed' with the gate's code — and leaves no plaintext — for a file that is not an envelope", async () => {
  writeFileSync(realPath(media("bad.jpg")), PLAIN);
  await show(media("bad.jpg"));
  // Told apart from loading: a screen can show its error state — with the core's
  // reason, so a file from an older build is told from a damaged one.
  expect(seen).toEqual({ kind: "failed", code: "media.unseal_failed", reason: "NotASealedFile" });
  expect(plainFiles()).toEqual([]);
});

it("a file that is not there is 'failed' by its own name, and never logged as an error", async () => {
  const error = jest.spyOn(logger, "error");
  await show(media("avatars/gone.jpg"));
  // Still `failed`: the holder's error path (UserAvatar's retry) fetches it again.
  expect(seen).toEqual({ kind: "failed", code: "media.file_missing", reason: null });
  // MUTATION: the error log kept for every code — one ERROR per holder of a missing file.
  expect(error.mock.calls.filter(([event]) => event === "media.plain_open_failed")).toEqual([]);
  error.mockRestore();
});

it("a component that unmounted before the file was ready leaves nothing behind", async () => {
  await writeSealedMedia(media("c.jpg"), PLAIN);
  // The open is held at its first step while the component leaves.
  let open!: () => void;
  const held = new Promise<void>(resolve => (open = resolve));
  holdNextInfo(held);
  await act(async () => root.render(React.createElement(Probe, { uri: media("c.jpg") })));
  expect(seen.kind).toBe("loading");
  await act(async () => root.unmount());
  open();
  // Wait for the fact, not for a time: the open writes a `.part` and renames it, and
  // under a loaded full run 200 ms of settle was sometimes not enough. Once
  // no write is in flight, whatever is left in plain/ is what the hook left.
  await act(async () => {
    while (plainFiles().some(f => f.endsWith(".part"))) {
      await new Promise(r => setTimeout(r, 5));
    }
  });
  await settle();
  // MUTATION: the late file is not released — it would sit in plain/ for nobody.
  expect(plainFiles()).toEqual([]);
  root = createRoot(fakeContainer());
});
