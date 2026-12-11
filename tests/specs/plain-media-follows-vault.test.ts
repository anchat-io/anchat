/**
 * Decrypted media on Android follows the history vault, not the app's state.
 *
 * Every move to the background deleted every decrypted picture and avatar, also during a photo
 * picker while the vault was deliberately held open and the chat still mounted (twenty files in
 * one pick): coming back, every picture on screen had to be decrypted again, and an avatar that
 * took its missing copy for a bad cache downloaded itself again. Now the copies live exactly as
 * long as the vault is open: they go when it closes (the screen off, a lock, the user leaving),
 * within the close, and never during a held excursion. The exceptions are the existing ones: a
 * picture shown in the background, a memo playing.
 *
 * The REAL vault, wiring, excursion, gate and sweep hook over the real disk; the native key
 * module is the stub, AppState a switch, the OS's background time a mock.
 *
 * MUTATIONS, each fails a case below:
 *   - the sweep left on the `AppState` edge (the hook sweeps on `→ background`): the picker case
 *     finds its copy swept;
 *   - the sweep not called from the close: the screen-off and leave cases find a copy on disk;
 *   - the excursion's end not a leave: the screen-off case hears no leave.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import * as React from "react";

const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
const mockPlatform = { OS: "android", select: (o: Record<string, unknown>) => o.android };
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
  get Platform() {
    return mockPlatform;
  },
}));
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => "bg-1",
  endBackgroundTime: () => undefined,
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as deviceKey from "anchat-device-key";
import * as FileSystem from "expo-file-system/legacy";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import {
  beginAppExcursion,
  endAppExcursion,
  onAppStanding,
  type AppStandingEdge,
} from "@/infrastructure/lifecycle/appExcursion";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import {
  holdMediaKey,
  openPlainMedia,
  plainMediaReturnEpoch,
  writeSealedMedia,
  type PlainMedia,
} from "@/shared/plainMedia";
import { usePlainMediaSweep } from "@/features/settings/hooks/usePlainMediaSweep";

const ROOT = "root-follows-vault";
const ACCOUNT = "follows";
const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};
const PICTURE = Buffer.from("a photograph in a chat, decrypted while it is on screen");
const plainDir = `${realPath(FileSystem.cacheDirectory as string)}plain/`;
const plainFiles = () => (existsSync(plainDir) ? readdirSync(plainDir) : []);
const sweeps = () =>
  (logger.info as jest.Mock).mock.calls.filter(
    ([event]) => event === "media.plain_background_sweep",
  );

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
function SweepHook(): null {
  usePlainMediaSweep();
  return null;
}

// The decrypt and the sweep touch the real disk: real time passes, not only turns of the loop.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5));
};
async function appGoes(next: "active" | "background"): Promise<void> {
  mockAppState.currentState = next;
  for (const fn of [...mockAppState.listeners]) fn(next);
  await settle();
}

let root: { render(el: React.ReactElement): void; unmount(): void };
let unwire: (() => void) | null = null;
let vault: HistoryVault;
let edges: AppStandingEdge[] = [];
let offStanding: (() => void) | null = null;
let shown: PlainMedia;

async function wiredOpenVault(): Promise<HistoryVault> {
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Uint8Array.from(key));
  const inbox = mintInboxKey(key);
  const opened = new HistoryVault(
    ROOT,
    inbox.publicKey,
    inbox.secretSealed,
    nativeHistoryKeySource,
  );
  registerHistoryVault(opened);
  await opened.unlock();
  unwire = wireHistoryVault(opened, {
    holdMediaKey: () => undefined,
    mediaLocked: () => undefined,
    drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
    keyRefused: () => undefined,
  });
  return opened;
}

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  stub.__resetHistory();
  mockAppState.currentState = "active";
  mockPlatform.OS = "android";
  setMediaAccount(ACCOUNT);
  holdMediaKey(ACCOUNT, new Uint8Array(32).fill(9));
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  await FileSystem.deleteAsync(`${FileSystem.cacheDirectory}plain/`, { idempotent: true });
  mkdirSync(realPath(mediaRootFor(ACCOUNT)), { recursive: true });
  // The app's root: the launch sweep, and the return's.
  root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(SweepHook)));
  await settle();
  vault = await wiredOpenVault();
  edges = [];
  offStanding = onAppStanding(edge => edges.push(edge));
  // A picture on screen in the chat.
  const uri = `${mediaRootFor(ACCOUNT)}attachment-on-screen.jpg`;
  await writeSealedMedia(uri, PICTURE);
  shown = await openPlainMedia(uri);
  expect(plainFiles()).toHaveLength(1);
  (logger.info as jest.Mock).mockClear();
});

afterEach(async () => {
  endAppExcursion("spec");
  stub.__screen(true);
  await appGoes("active");
  await shown.release();
  offStanding?.();
  offStanding = null;
  await act(async () => root.unmount());
  unwire?.();
  unwire = null;
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  clearReopenWork();
  await settle();
});

describe("a held excursion keeps the vault, and the pictures on screen with it", () => {
  it("picker: behind and back — no sweep, no leave, no return, the copy still there", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    expect(vault.isOpen()).toBe(true);
    expect(plainFiles()).toHaveLength(1);
    await appGoes("active");
    expect(sweeps()).toEqual([]);
    expect(edges).toEqual([]);
    expect(existsSync(realPath(shown.uri))).toBe(true);
  });
});

describe("the vault closed means no decrypted copy on disk", () => {
  it("picker, then the screen off: one leave, one sweep, at the close", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    stub.__screen(false);
    await settle();
    expect(vault.isOpen()).toBe(false);
    expect(plainFiles()).toEqual([]);
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0][1]).toEqual(expect.objectContaining({ evicted: 1, reason: "device" }));
    expect(edges).toEqual(["leave"]);
  });

  it("a plain leave: closed and swept at once", async () => {
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
    expect(plainFiles()).toEqual([]);
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0][1]).toEqual(expect.objectContaining({ reason: "background" }));
  });

  it("the screen off with the app in front: swept at the lock", async () => {
    stub.__screen(false);
    await settle();
    expect(vault.isOpen()).toBe(false);
    expect(plainFiles()).toEqual([]);
    expect(sweeps()).toHaveLength(1);
  });

  it("a close with no vault open but a live copy left sweeps it", async () => {
    // MUTATION: swept only when a vault was open — a copy a failed sweep left stays on disk.
    // The vault closed by itself (not through a close that swept): the copy is still held.
    vault.lock("background");
    expect(vault.isOpen()).toBe(false);
    expect(plainFiles()).toHaveLength(1);
    stub.__screen(false);
    await settle();
    expect(plainFiles()).toEqual([]);
    expect(sweeps()).toHaveLength(1);
  });

  it("a close with no vault open and nothing held sweeps nothing again", async () => {
    await appGoes("background");
    expect(sweeps()).toHaveLength(1);
    stub.__screen(false);
    await settle();
    expect(sweeps()).toHaveLength(1);
  });

  it("a picture shown in the background (a call's picture-in-picture) is kept", async () => {
    const pipUri = `${mediaRootFor(ACCOUNT)}avatar-pip.jpg`;
    await writeSealedMedia(pipUri, PICTURE);
    const pip = await openPlainMedia(pipUri, { shownInBackground: true });
    await appGoes("background");
    expect(plainFiles()).toEqual([pip.uri.slice(pip.uri.lastIndexOf("/") + 1)]);
    await pip.release();
  });

  it("iOS keeps its copies (protected by the OS when locked)", async () => {
    mockPlatform.OS = "ios";
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
    expect(plainFiles()).toHaveLength(1);
    expect(sweeps()).toEqual([]);
  });
});

describe("no vault wired (the login picker): the leave is the close", () => {
  beforeEach(() => {
    unwire!();
    unwire = null;
  });

  it("behind with nothing held: the copy goes, and the return opens it again", async () => {
    await appGoes("background");
    // MUTATION: the leave not swept with no vault wired — the picker's avatar stays on disk.
    expect(plainFiles()).toEqual([]);
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0][1]).toEqual(expect.objectContaining({ reason: "background" }));
    const before = plainMediaReturnEpoch();
    await appGoes("active");
    expect(plainMediaReturnEpoch()).toBe(before + 1);
  });

  it("a held excursion keeps it", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    expect(plainFiles()).toHaveLength(1);
    expect(sweeps()).toEqual([]);
  });
});
