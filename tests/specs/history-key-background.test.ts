/**
 * The history vault closes when the app goes to the background, and is read again when it comes
 * back. A process the OS suspends (iOS) or freezes (Android) after it left the screen cannot hear
 * the phone lock, so its keys must be gone before that: the screen-off is not enough when it never
 * reaches the app.
 *
 * Background, never inactive (an iPhone's Control Centre, Face ID, system sheets). Work set going
 * before the app left finishes: the outbox's drain at leaving holds the vault in the background
 * time the OS granted, and a seal or an open of media waits for the return instead of failing. A
 * render keeps what it showed while the vault opens again; a vault that turns out locked says so.
 *
 * The REAL vault, wiring, native mapping, settle loop, media gate (on the node file system) and
 * outbox guard; the native module is the stub (`tests/stubs/anchat-device-key.js`), AppState a
 * switch. The last section reads the sources that cannot run here.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as deviceKey from "anchat-device-key";

const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = { refuse: false, begins: 0, held: new Set<string>() };
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    if (mockBackground.refuse) throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => void mockBackground.held.delete(id),
  backgroundSecondsRemaining: async () => null,
}));
jest.mock("expo-file-system/legacy", () => require("../helpers/nodeFs").nodeFs());
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as FileSystem from "expo-file-system/legacy";
import { logger } from "@/infrastructure/logger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryLockedError,
  HistoryVault,
  INBOX_PREFIX,
  encodeInboxPublic,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
  type HistoryKeySource,
  type HistoryLockReason,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { openAtRestLayout } from "@/infrastructure/db/atRestLayout";
import { holdHistoryOpen } from "@/infrastructure/db/historyBackgroundHold";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { mediaRootFor, setMediaAccount } from "@/shared/mediaPaths";
import {
  dropMediaKey,
  holdDerivedMediaKey,
  holdMediaKeyLocked,
  openPlainMedia,
  PlainMediaError,
  readSealedMedia,
  sealMediaFile,
} from "@/shared/plainMedia";
import { shownPreviewOf, type ConversationSummary } from "@/presentation/hooks/useSummaries";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";

const ROOT = "root-bg";
const ACCOUNT = "acct-bg";

const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __holdHistoryReads: () => () => void;
  __historyCalls: () => { reads: number; probes: number };
  __historyKeys: () => Map<string, string>;
  __resetHistory: () => void;
};

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
const settle = () => new Promise(r => setImmediate(r));
const said = (event: string) =>
  jest.mocked(logger.info).mock.calls.filter(([e]) => e === event).length;

/** The app's state changes, every listener told, as React Native does. */
async function appGoes(next: "active" | "inactive" | "background"): Promise<void> {
  mockAppState.currentState = next;
  for (const fn of [...mockAppState.listeners]) fn(next);
  await flush();
}

function heldBytes(vault: HistoryVault): Uint8Array[] {
  const keys = (vault as unknown as { keys: Record<string, Uint8Array> | null }).keys;
  if (!keys) throw new Error("the vault holds no keys");
  return [keys.historyKey, keys.inboxX25519Secret, keys.inboxMlkemSeed, keys.mediaKey];
}
const allZero = (bytes: Uint8Array[]) => bytes.every(b => b.every(x => x === 0));

interface Wired {
  vault: HistoryVault;
  /** Every close the wiring heard, by reason (what the composition root maps). */
  closes: HistoryLockReason[];
  /** The infra's HISTORY_LOCKED, as the composition root emits it: only for "device". */
  lockedTopic: () => number;
  unwire: () => void;
}
let current: Wired | null = null;

/**
 * A vault over the native mapping, registered, wired and open; the media key held for ACCOUNT as
 * the composition root holds it (`mediaLocked`: "reopening" for the background, "locked" else).
 */
async function wiredOpenVault(): Promise<Wired> {
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Buffer.from(key).toString("base64"));
  const inbox = mintInboxKey(key);
  const vault = new HistoryVault(ROOT, inbox.publicKey, inbox.secretSealed, nativeHistoryKeySource);
  registerHistoryVault(vault);
  expect(await vault.unlock()).toBe("open");
  const closes: HistoryLockReason[] = [];
  let lockedTopic = 0;
  const offTopic = vault.onLocked(reason => {
    if (reason === "device") lockedTopic += 1;
  });
  const unwire = wireHistoryVault(vault, {
    holdMediaKey: mediaKey => holdDerivedMediaKey(ACCOUNT, mediaKey),
    mediaLocked: reason => {
      closes.push(reason);
      holdMediaKeyLocked(ACCOUNT, reason === "background" ? "reopening" : "locked");
    },
    drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
    keyRefused: () => {
      throw new Error("no key is refused here");
    },
  });
  current = {
    vault,
    closes,
    lockedTopic: () => lockedTopic,
    unwire: () => {
      offTopic();
      unwire();
    },
  };
  return current;
}

beforeAll(() => runRngHealthCheck());
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  stub.__resetHistory();
  mockAppState.currentState = "active";
  mockBackground.refuse = false;
  setMediaAccount(ACCOUNT);
  await FileSystem.deleteAsync(mediaRootFor(ACCOUNT), { idempotent: true });
  for (const dir of ["attachments", "avatars"]) {
    await FileSystem.makeDirectoryAsync(`${mediaRootFor(ACCOUNT)}${dir}`, { intermediates: true });
  }
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
});

afterEach(async () => {
  await appGoes("active");
  current?.unwire();
  current = null;
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  dropMediaKey(ACCOUNT);
  await flush();
});

// ─────────────────────────────────────────────────────────────────────────────
describe("background closes, active reopens", () => {
  it("background zeroes the keys at once; the return reads the key and opens", async () => {
    const { vault, closes } = await wiredOpenVault();
    const bytes = heldBytes(vault);
    await appGoes("background");
    expect(vault.isOpen()).toBe(false);
    expect(allZero(bytes)).toBe(true);
    expect(said("atrest.background_locked")).toBe(1);
    expect(closes).toEqual(["background"]);
    expect(vault.isReopening()).toBe(true);

    const reads = stub.__historyCalls().reads;
    await appGoes("active");
    expect(stub.__historyCalls().reads).toBe(reads + 1);
    expect(vault.isOpen()).toBe(true);
    expect(vault.isReopening()).toBe(false);
  });

  it("inactive does not close (Control Centre, Face ID, system sheets)", async () => {
    const { vault } = await wiredOpenVault();
    await appGoes("inactive");
    expect(vault.isOpen()).toBe(true);
    await appGoes("active");
    expect(vault.isOpen()).toBe(true);
    expect(said("atrest.background_locked")).toBe(0);
  });

  it("an unlock heard while the app is behind opens nothing; the return does", async () => {
    const { vault } = await wiredOpenVault();
    await appGoes("background");
    stub.__screen(false);
    stub.__keyguard(true);
    stub.__screen(true);
    stub.__userPresent();
    await flush();
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.vault_unlock_deferred")).toBeGreaterThan(0);
    await appGoes("active");
    expect(vault.isOpen()).toBe(true);
  });

  it("a frozen process the screen-off never reached: closed from the background, opened only at the unlock", async () => {
    const { vault, closes, lockedTopic } = await wiredOpenVault();
    await appGoes("background");
    // Frozen: the screen goes off and the phone locks, and no broadcast reaches the app.
    stub.__keyguard(true);
    expect(vault.isOpen()).toBe(false);
    // Thawed with the app brought to the front over the keyguard (a call's screen): the read
    // says locked, and the vault that was only reopening is a lock now.
    await appGoes("active");
    expect(vault.isOpen()).toBe(false);
    expect(vault.isReopening()).toBe(false);
    expect(closes).toEqual(["background", "device"]);
    expect(lockedTopic()).toBe(1);
    stub.__userPresent();
    await flush();
    expect(vault.isOpen()).toBe(true);
  });
});

describe("work set going before the app left", () => {
  it("the outbox's drain holds the vault in its background time, and the close follows it", async () => {
    const { vault } = await wiredOpenVault();
    const rounds: ((r: { drained: boolean; due: number; waiting: number }) => void)[] = [];
    const flusher = {
      onQueued: () => () => undefined,
      kick: jest.fn(),
      checkConnection: jest.fn(),
      drainDue: () => new Promise(finish => rounds.push(finish)),
    };
    const guard = new OutboxLifecycleGuard(flusher as never);
    guard.start();
    try {
      await appGoes("background");
      await settle();
      // A message sent just before Home opens its planned event from the history: still open.
      expect(vault.isOpen()).toBe(true);
      expect(said("atrest.background_close_held")).toBe(1);
      expect(rounds).toHaveLength(1);
      rounds[0]({ drained: true, due: 0, waiting: 0 });
      await settle();
      await flush();
      expect(vault.isOpen()).toBe(false);
      expect(mockBackground.held.size).toBe(0);
    } finally {
      guard.stop();
    }
  });

  it("a drain the OS gives no time holds nothing: the vault closes at once", async () => {
    const { vault } = await wiredOpenVault();
    mockBackground.refuse = true;
    const flusher = {
      onQueued: () => () => undefined,
      kick: jest.fn(),
      checkConnection: jest.fn(),
      drainDue: () => new Promise(() => undefined),
    };
    const guard = new OutboxLifecycleGuard(flusher as never);
    guard.start();
    try {
      await appGoes("background");
      await settle();
      await flush();
      expect(vault.isOpen()).toBe(false);
    } finally {
      guard.stop();
    }
  });

  it("a hold never outlasts the device's lock, and a return before its end closes nothing", async () => {
    const { vault } = await wiredOpenVault();
    const release = holdHistoryOpen("spec");
    await appGoes("background");
    expect(vault.isOpen()).toBe(true);
    await appGoes("active");
    release();
    await flush();
    expect(vault.isOpen()).toBe(true);

    const again = holdHistoryOpen("spec");
    await appGoes("background");
    expect(vault.isOpen()).toBe(true);
    stub.__screen(false);
    expect(vault.isOpen()).toBe(false);
    again();
    stub.__screen(true);
    await flush();
  });

  it("a photo picked while the app is behind is sealed when it is back, and opens", async () => {
    await wiredOpenVault();
    // The picker took the app to the background; its result lands before the app's return.
    await appGoes("background");
    const picked = `${FileSystem.cacheDirectory}picked.jpg`;
    await FileSystem.writeAsStringAsync(picked, Buffer.from("a photo").toString("base64"), {
      encoding: "base64",
    });
    const target = `${mediaRootFor(ACCOUNT)}attachments/a1.jpg`;
    let done = false;
    const sealing = sealMediaFile(picked, target).then(r => {
      done = true;
      return r;
    });
    await settle();
    expect(done).toBe(false);

    await appGoes("active");
    await settle();
    const info = await sealing;
    expect(info.plainBytes).toBe(7);
    expect(Buffer.from(await readSealedMedia(target)).toString()).toBe("a photo");
  });

  it("a seal waiting for the return ends as `media.locked` when the device locks instead", async () => {
    await wiredOpenVault();
    await appGoes("background");
    const picked = `${FileSystem.cacheDirectory}picked2.jpg`;
    await FileSystem.writeAsStringAsync(picked, "eA==", { encoding: "base64" });
    const sealing = sealMediaFile(picked, `${mediaRootFor(ACCOUNT)}attachments/a2.jpg`);
    stub.__screen(false);
    await expect(sealing).rejects.toMatchObject({ code: "media.locked" });
    expect((await sealing.catch(e => e)) instanceof PlainMediaError).toBe(true);
    stub.__screen(true);
    await flush();
  });
});

describe("a call is not affected", () => {
  it("the picture-in-picture window's picture, opened behind, waits for the return, never refused", async () => {
    await wiredOpenVault();
    const sealed = `${mediaRootFor(ACCOUNT)}avatars/peer.jpg`;
    const src = `${FileSystem.cacheDirectory}peer.jpg`;
    await FileSystem.writeAsStringAsync(src, Buffer.from("face").toString("base64"), {
      encoding: "base64",
    });
    await sealMediaFile(src, sealed);

    // The call goes to picture-in-picture: the app is behind, the call goes on.
    await appGoes("background");
    let failed: unknown = null;
    const opening = openPlainMedia(sealed, { shownInBackground: true }).catch(err => {
      failed = err;
      return null;
    });
    await settle();
    expect(failed).toBeNull();
    await appGoes("active");
    const media = await opening;
    expect(failed).toBeNull();
    expect(media).not.toBeNull();
    expect(readFileSync(realPath(media!.uri)).toString()).toBe("face");
    await media!.release();
  });

  it("nothing under src/calling reads the history vault or the history key", () => {
    const dir = join(__dirname, "../../src/calling");
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap(n => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : [p];
      });
    const offenders = walk(dir)
      .filter(p => /\.(ts|tsx)$/.test(p))
      .filter(p =>
        /historyVault|historyKeyNative|historyKeyRead|nativeHistoryKeySource|HistoryLocked/.test(
          readFileSync(p, "utf8"),
        ),
      );
    expect(offenders).toEqual([]);
  });
});

describe("what waits for the return", () => {
  it("held mail that arrives while the app is behind opens on the return", async () => {
    const { vault } = await wiredOpenVault();
    let released = 0;
    vault.onUnlocked(() => {
      released += 1;
    });
    await appGoes("background");
    const sealed = vault.sealText("arrived while away");
    expect(sealed.startsWith(INBOX_PREFIX)).toBe(true);
    expect(() => vault.openText(sealed, "kept delivery")).toThrow(HistoryLockedError);
    stub.__userPresent();
    await flush();
    expect(released).toBe(0);

    await appGoes("active");
    expect(released).toBe(1);
    expect(vault.openText(sealed, "kept delivery")).toBe("arrived while away");
  });
});

describe("no flash on the return, and a real lock still shows", () => {
  const row = (id: string, preview: string | null, locked = false) =>
    ({
      conversation: { conversation_id: id },
      lastMessageDecrypted: preview,
      decryptionFailed: false,
      previewLocked: locked,
    }) as unknown as ConversationSummary;

  it("a read while reopening is named so; the list keeps the preview it showed", async () => {
    const { vault } = await wiredOpenVault();
    const sealed = vault.sealText("hello");
    await appGoes("background");
    let err: unknown = null;
    try {
      vault.openText(sealed, "own copy");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HistoryLockedError);
    expect((err as HistoryLockedError).reopening).toBe(true);

    const shown = [row("c1", "hello"), row("c2", null, true)];
    expect(shownPreviewOf(shown, "c1")).toEqual({
      lastMessageDecrypted: "hello",
      decryptionFailed: false,
      previewLocked: false,
    });
    // A row that already showed locked stays locked; one never shown has nothing to keep.
    expect(shownPreviewOf(shown, "c2")?.previewLocked).toBe(true);
    expect(shownPreviewOf(shown, "c3")).toBeNull();
  });

  it("the media key waits while reopening, and the chat's text is kept (closes say why)", async () => {
    const { closes, lockedTopic } = await wiredOpenVault();
    await appGoes("background");
    expect(closes).toEqual(["background"]);
    // No HISTORY_LOCKED for the background: nothing re-renders "locked".
    expect(lockedTopic()).toBe(0);
  });

  it("a device that is really locked: the error says locked, and the list hears it", async () => {
    const { vault, lockedTopic } = await wiredOpenVault();
    const sealed = vault.sealText("hello");
    await appGoes("background");
    stub.__screen(false);
    expect(vault.isReopening()).toBe(false);
    expect(lockedTopic()).toBe(1);
    let err: unknown = null;
    try {
      vault.openText(sealed, "own copy");
    } catch (e) {
      err = e;
    }
    expect((err as HistoryLockedError).reopening).toBe(false);
    stub.__screen(true);
    await flush();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("reads that a lock overtakes", () => {
  it("a stale read's key bytes are zeroed, never kept", async () => {
    let answer!: (key: Uint8Array) => void;
    const key = new Uint8Array(randomBytes(32));
    const inbox = mintInboxKey(key);
    const handed = key.slice();
    const source: HistoryKeySource = {
      read: () => new Promise(resolve => (answer = resolve)),
      store: async () => undefined,
      delete: async () => undefined,
    };
    const vault = new HistoryVault("root-stale", inbox.publicKey, inbox.secretSealed, source);
    const reading = vault.unlock();
    vault.lock();
    answer(handed);
    await expect(reading).resolves.toBe("locked");
    expect(vault.isOpen()).toBe(false);
    expect(handed.every(b => b === 0)).toBe(true);
  });

  it("a stack's open whose read the screen-off overtook ends closed (not yet registered)", async () => {
    // Another stack is up, so the device's lock events are heard.
    await wiredOpenVault();
    const key = new Uint8Array(randomBytes(32));
    const minted = mintInboxKey(key);
    const pub = encodeInboxPublic(minted.publicKey);
    let answer!: (key: Uint8Array) => void;
    const source: HistoryKeySource = {
      read: () => new Promise(resolve => (answer = resolve)),
      store: async () => undefined,
      delete: async () => undefined,
    };
    const db = {
      getFresh: async <T>() =>
        ({
          layout: 2,
          inbox_x25519_pub: pub.x25519,
          inbox_mlkem_pub: pub.mlkem,
          inbox_secret_sealed: minted.secretSealed,
        }) as unknown as T,
      execute: async () => undefined,
    };
    const opening = openAtRestLayout(db, "root-build", source);
    await flush();
    stub.__screen(false);
    answer(key.slice());
    const vault = await opening;
    expect(vault.isOpen()).toBe(false);
    stub.__screen(true);
    await flush();
    forgetHistoryVault("root-build");
  });

  it("a stack opened behind (a push woke the process) leaves its vault closed", async () => {
    mockAppState.currentState = "background";
    const key = new Uint8Array(randomBytes(32));
    stub.__historyKeys().set("root-headless", Buffer.from(key).toString("base64"));
    const minted = mintInboxKey(key);
    const pub = encodeInboxPublic(minted.publicKey);
    const db = {
      getFresh: async <T>() =>
        ({
          layout: 2,
          inbox_x25519_pub: pub.x25519,
          inbox_mlkem_pub: pub.mlkem,
          inbox_secret_sealed: minted.secretSealed,
        }) as unknown as T,
      execute: async () => undefined,
    };
    const reads = stub.__historyCalls().reads;
    const vault = await openAtRestLayout(db, "root-headless", nativeHistoryKeySource);
    expect(vault.isOpen()).toBe(false);
    expect(stub.__historyCalls().reads).toBe(reads);
    forgetHistoryVault("root-headless");
  });

  it("a transient reader gets nothing with the screen off, nor from a read it overtook", async () => {
    stub.__historyKeys().set("wallet", Buffer.from(randomBytes(32)).toString("base64"));
    stub.__screen(false);
    await expect(nativeHistoryKeySource.read("wallet")).rejects.toBeInstanceOf(HistoryLockedError);
    stub.__screen(true);

    const release = stub.__holdHistoryReads();
    const reading = nativeHistoryKeySource.read("wallet");
    await flush();
    stub.__screen(false);
    release();
    await expect(reading).rejects.toBeInstanceOf(HistoryLockedError);
    stub.__screen(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("the sources", () => {
  const read = (p: string) => readFileSync(join(__dirname, "../..", p), "utf8");
  const kt = read(
    "modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
  );

  it("Android: a screensaver is a lock, its end the keyguard's answer, and no key during it", () => {
    const receiver = kt.slice(kt.indexOf("override fun onReceive"), kt.indexOf("val filter"));
    expect(receiver).toMatch(
      /Intent\.ACTION_DREAMING_STARTED -> \{\s*dreaming = true\s*emitLock\(true\)\s*\}/,
    );
    expect(receiver).toMatch(
      /Intent\.ACTION_DREAMING_STOPPED -> \{\s*dreaming = false\s*val keyguard = [^\n]+\n\s*emitLock\(keyguard\.isDeviceLocked\)\s*\}/,
    );
    expect(kt).toMatch(/addAction\(Intent\.ACTION_DREAMING_STARTED\)/);
    expect(kt).toMatch(/addAction\(Intent\.ACTION_DREAMING_STOPPED\)/);
    const gate = kt.slice(kt.indexOf("private fun requireScreenOn() {"));
    expect(gate.slice(0, gate.indexOf("\n  }\n"))).toMatch(
      /if \(dreaming\) throw DeviceKeyException\("HISTORY_LOCKED"/,
    );
  });

  it("Android: the screen is asked again after the Keystore answered, the bytes zeroed", () => {
    const readFn = kt.slice(kt.indexOf('AsyncFunction("historyKeyRead")'));
    const body = readFn.slice(0, readFn.indexOf("\n    }\n"));
    expect(body).toMatch(
      /try \{[^}]*requireScreenOn\(\)\s*\n\s*Base64\.encodeToString\(opened, Base64\.NO_WRAP\)\s*\} finally \{\s*opened\.fill\(0\)/,
    );
    const probe = kt.slice(kt.indexOf('AsyncFunction("historyKeyProbe")'));
    const probeBody = probe.slice(0, probe.indexOf("\n    }\n"));
    expect(probeBody).toMatch(
      /opened\.fill\(0\)\s*\n\s*requireScreenOn\(\)\s*\n\s*return@AsyncFunction true/,
    );
    expect(probeBody).toMatch(/deviceUnlockedForKeystore\(\)\.also \{ requireScreenOn\(\) \}/);
  });

  it("the composition root: the background keeps the chat's text and says no HISTORY_LOCKED", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    const wiring = root.slice(root.indexOf("mediaLocked: reason => {"));
    expect(wiring.slice(0, wiring.indexOf("},\n"))).toMatch(
      /if \(reason === "background"\) \{\s*holdMediaKeyLocked\(mediaAccount, "reopening"\);\s*return;\s*\}\s*holdMediaKeyLocked\(mediaAccount\);\s*void import\("@\/presentation\/hooks\/useMessages"\)\.then\(m => m\.clearMessageCaches\(\)\)/,
    );
    expect(root).toMatch(
      /vault\.onLocked\(reason => \{\s*if \(reason === "device"\) emitter\.emit\(HISTORY_LOCKED, \{ rootId: vault\.rootId \}\);/,
    );
  });

  it("the chat list keeps a reopening row's preview and reads again at a lock", () => {
    const src = read("src/presentation/hooks/useSummaries.ts");
    expect(src).toMatch(/return err\.reopening \? PREVIEW_REOPENING : PREVIEW_LOCKED;/);
    expect(src).toMatch(
      /if \(decrypted === PREVIEW_REOPENING\) \{\s*const kept = shownPreviewOf\(summariesRef\.current, s\.conversation\.conversation_id\);\s*if \(kept\) \{\s*Object\.assign\(s, kept\);\s*return;/,
    );
    expect(src).toMatch(/infra\.emitter\.on\(HISTORY_LOCKED_TOPIC, debouncedReload\)/);
    expect(src).toContain("offLocked();");
  });
});
