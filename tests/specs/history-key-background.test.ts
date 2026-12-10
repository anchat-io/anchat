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

/**
 * The OS's background time: `refuse` (the round's ask throws), `nullId` (no OS module: `null`),
 * `refuseAfter` (asks granted before it, refused from it on), `seconds` (what iOS says remains),
 * and `expire(id)`, iOS's expiry report.
 */
const mockBackground = {
  refuse: false,
  nullId: false,
  refuseAfter: Infinity,
  seconds: null as number | "foreground" | null,
  /** Every begin and end, in order. */
  calls: [] as string[],
  begins: 0,
  held: new Set<string>(),
  expiredListeners: new Set<(id: string) => void>(),
  expire(id: string) {
    this.held.delete(id);
    for (const cb of [...this.expiredListeners]) cb(id);
  },
};
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    if (mockBackground.refuse || mockBackground.begins >= mockBackground.refuseAfter) {
      throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    }
    if (mockBackground.nullId) return null;
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    mockBackground.calls.push(`begin:${id}`);
    return id;
  },
  endBackgroundTime: (id: string) => {
    mockBackground.calls.push(`end:${id}`);
    mockBackground.held.delete(id);
  },
  backgroundSecondsRemaining: async () => mockBackground.seconds,
  onBackgroundTimeExpired: (cb: (id: string) => void) => {
    mockBackground.expiredListeners.add(cb);
    return () => mockBackground.expiredListeners.delete(cb);
  },
}));
jest.mock("@/shared/hooks", () => ({ useAuthUser: () => ({ userId: "me" }) }));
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
import {
  UNAVAILABLE_RETRY_MS,
  UNAVAILABLE_SLOW_MS,
  wireHistoryVault,
} from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import { historyClosed } from "@/infrastructure/db/historyClosed";
import { openAtRestLayout } from "@/infrastructure/db/atRestLayout";
import { historyOpenHeld, holdHistoryOpen } from "@/infrastructure/db/historyBackgroundHold";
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
import {
  PREVIEW_LOCKED,
  PREVIEW_REOPENING,
  decryptLastMessage,
  rememberSummaryPreview,
  summaryPreviewCache,
  type ConversationSummary,
} from "@/presentation/hooks/useSummaries";
import { decryptedFromCache, rememberDecrypted } from "@/presentation/hooks/useMessages";
import {
  decryptedTextGeneration,
  dropDecryptedText,
  messagesWithoutText,
  onDecryptedTextDropped,
  pinsWithoutText,
  summariesWithoutText,
} from "@/presentation/hooks/decryptedText";
import { QuotedMessageReader } from "@/presentation/hooks/quotedMessages";
import type { PinnedMessageView } from "@/presentation/hooks/usePinnedMessages";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";
import { chatListPreview } from "@/shared/hooks/useChatListItemData";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { BACKGROUND_EXPIRY_MARGIN_MS } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";

const ROOT = "root-bg";
const ACCOUNT = "acct-bg";

const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __holdHistoryReads: () => () => void;
  __failHistoryRead: (code: string | null) => void;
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
      // What the composition root wires: the media key and the decrypted text go.
      historyClosed(ACCOUNT, reason);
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
  mockBackground.nullId = false;
  mockBackground.refuseAfter = Infinity;
  mockBackground.seconds = null;
  mockBackground.begins = 0;
  mockBackground.calls = [];
  mockBackground.held.clear();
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
  clearReopenWork();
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

describe("sending and receiving go on for the whole background time the OS grants", () => {
  type Result = { drained: boolean; due: number; waiting: number };
  const DRAINED: Result = { drained: true, due: 0, waiting: 0 };

  /**
   * A flusher whose every round tries to send the planned events queued (each opens from the
   * history, as `DepositScheduler.eventOf` does): sent when it opens, kept waiting when the vault
   * is closed (`HISTORY_LOCKED`, nothing lost). `hang`: the round waits on the network until
   * `finish` is called.
   */
  function fakeOutbox(vault: HistoryVault) {
    const queuedListeners = new Set<() => void>();
    const outbox: string[] = [];
    const sent: string[] = [];
    const rounds: { finish: (r: Result) => void }[] = [];
    let hang = false;
    const trySend = () => {
      for (const planned of [...outbox]) {
        try {
          sent.push(vault.openText(planned, "kept delivery"));
          outbox.splice(outbox.indexOf(planned), 1);
        } catch (err) {
          if (!(err instanceof HistoryLockedError)) throw err;
        }
      }
    };
    const flusher = {
      onQueued: (fn: () => void) => {
        queuedListeners.add(fn);
        return () => queuedListeners.delete(fn);
      },
      kick: jest.fn(),
      checkConnection: jest.fn(),
      drainDue: () =>
        new Promise<Result>(finish => {
          trySend();
          if (hang) rounds.push({ finish });
          else finish(outbox.length === 0 ? DRAINED : { drained: false, due: 0, waiting: 1 });
        }),
    };
    return {
      flusher,
      outbox,
      sent,
      rounds,
      trySend,
      hangRounds: (on: boolean) => {
        hang = on;
      },
      /** A row queued (`outbox_changed`), its planned event sealed now. */
      queue: (text: string) => {
        outbox.push(vault.sealText(text));
        for (const fn of [...queuedListeners]) fn();
      },
    };
  }

  let guard: OutboxLifecycleGuard | null = null;
  const startGuard = (
    flusher: unknown,
    opts: ConstructorParameters<typeof OutboxLifecycleGuard>[1] = {},
  ) => {
    guard = new OutboxLifecycleGuard(flusher as never, opts);
    guard.start();
    return guard;
  };
  const settleAll = async () => {
    for (let i = 0; i < 5; i += 1) {
      await settle();
      await flush();
    }
  };

  afterEach(() => {
    guard?.stop();
    guard = null;
  });

  it("a message queued 20 s after leaving, inside the granted time, is sent", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    // Nothing to send at leaving: the round gave its time back, and the vault closed.
    expect(vault.isOpen()).toBe(false);

    // 20 s later a row is queued behind (a join request's grants, a reply): its round gets time
    // of its own, holds the vault open again, and sends.
    out.queue("queued twenty seconds after leaving");
    await settleAll();
    expect(out.sent).toEqual(["queued twenty seconds after leaving"]);
    expect(out.outbox).toHaveLength(0);
    // Its time over, the vault closes again.
    expect(vault.isOpen()).toBe(false);
  });

  it("mail pulled inside the window is opened and processed as in front", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    let processed = 0;
    vault.onUnlocked(() => {
      processed += 1;
    });
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    expect(out.rounds).toHaveLength(1);
    // A push pulls a message while the round holds the time: it opens at once (acks, receipts,
    // group keys go on as in front), never parked sealed.
    const arrived = vault.sealText("pulled inside the window");
    expect(arrived.startsWith(INBOX_PREFIX)).toBe(false);
    expect(vault.openText(arrived, "kept delivery")).toBe("pulled inside the window");
    expect(processed).toBe(0);
    out.rounds[0].finish(DRAINED);
    await settleAll();
    expect(vault.isOpen()).toBe(false);
    // After it: the held-sealed path.
    const later = vault.sealText("pulled after the window");
    expect(later.startsWith(INBOX_PREFIX)).toBe(true);
  });

  it("chained rounds keep the vault open between them, and close it when the chain ends", async () => {
    const { vault, closes } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    out.queue("second");
    out.rounds[0].finish(DRAINED);
    await settleAll();
    // The chained round runs: the vault never closed between the two.
    expect(out.rounds).toHaveLength(2);
    expect(closes).toEqual([]);
    expect(out.sent).toEqual(["second"]);
    out.rounds[1].finish(DRAINED);
    await settleAll();
    expect(closes).toEqual(["background"]);
  });

  it("a later round the OS refuses lets the vault go", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    mockBackground.refuseAfter = 1;
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(true);
    out.queue("refused");
    out.rounds[0].finish({ drained: false, due: 0, waiting: 1 });
    await settleAll();
    expect(vault.isOpen()).toBe(false);
    // Nothing lost: it waits for the return.
    expect(out.outbox).toHaveLength(1);
    await appGoes("active");
    out.trySend();
    expect(out.sent).toContain("refused");
  });

  it("a round with no OS module (`null` time) holds nothing", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    mockBackground.nullId = true;
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(false);
  });

  it("a hold released while inactive closes nothing; the background then closes at once", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    startGuard(out.flusher);
    await appGoes("inactive");
    await settleAll();
    expect(vault.isOpen()).toBe(true);
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.background_close_held")).toBe(0);
  });

  it("the OS's expiry ends the hold mid-round: the vault closes, the send waits, nothing lost", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    // Sealed while the vault is open (the history form): opens only with the vault.
    const sealedWhileOpen = vault.sealText("sealed before the expiry");
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(true);
    mockBackground.expire("bg-1");
    await settleAll();
    expect(vault.isOpen()).toBe(false);
    // A row the round still tries meets the closed vault and waits.
    out.outbox.push(sealedWhileOpen);
    out.trySend();
    expect(out.outbox).toEqual([sealedWhileOpen]);
    await appGoes("active");
    out.trySend();
    expect(out.sent).toEqual(["sealed before the expiry"]);
    out.rounds[0].finish(DRAINED);
    await settleAll();
  });

  it("the screen going off in the window closes the vault at once, whatever is held", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(true);
    stub.__screen(false);
    expect(vault.isOpen()).toBe(false);
    out.rounds[0].finish(DRAINED);
    await settleAll();
    stub.__screen(true);
    await flush();
  });

  it("leaving again after the hold ended, the chain still running: a new hold, the vault stays open", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    mockBackground.expire("bg-1");
    await settleAll();
    expect(vault.isOpen()).toBe(false);
    await appGoes("active");
    expect(vault.isOpen()).toBe(true);
    // Left again while the first round still waits on the network.
    await appGoes("background");
    await settleAll();
    expect(vault.isOpen()).toBe(true);
    out.rounds[0].finish(DRAINED);
    await settleAll();
    expect(out.rounds.length).toBeGreaterThanOrEqual(2);
    for (const r of out.rounds.slice(1)) r.finish(DRAINED);
    await settleAll();
    expect(vault.isOpen()).toBe(false);
  });

  it("leaving with no background time: nothing holds the vault, and the waiting row sends on return", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    // The row was queued while in front; the OS gives no time at leaving.
    out.outbox.push(vault.sealText("sent on return"));
    mockBackground.refuse = true;
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    // The grace drain runs with the vault closed: the row waits, nothing lost.
    expect(vault.isOpen()).toBe(false);
    expect(historyOpenHeld()).toBe(false);
    expect(out.sent).toEqual([]);
    expect(out.outbox).toHaveLength(1);
    await appGoes("active");
    out.trySend();
    expect(out.sent).toEqual(["sent on return"]);
  });

  it("chained rounds: the next round asks for its time before the previous one gives it back", async () => {
    const { vault } = await wiredOpenVault();
    const out = fakeOutbox(vault);
    out.hangRounds(true);
    startGuard(out.flusher);
    await appGoes("background");
    await settleAll();
    out.queue("second");
    out.rounds[0].finish(DRAINED);
    await settleAll();
    out.rounds[1].finish(DRAINED);
    await settleAll();
    expect(mockBackground.calls).toEqual(["begin:bg-1", "begin:bg-2", "end:bg-1", "end:bg-2"]);
  });

  describe("on a clock", () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
    });
    afterEach(() => {
      jest.clearAllTimers();
      jest.useRealTimers();
    });

    it("the hold ends a margin before iOS's deadline, even with the round still waiting", async () => {
      const { vault } = await wiredOpenVault();
      const out = fakeOutbox(vault);
      out.hangRounds(true);
      mockBackground.seconds = 10;
      startGuard(out.flusher);
      await appGoes("background");
      await settleAll();
      const capMs = 10_000 - BACKGROUND_EXPIRY_MARGIN_MS;
      jest.advanceTimersByTime(capMs - 1);
      await settleAll();
      expect(vault.isOpen()).toBe(true);
      jest.advanceTimersByTime(1);
      await settleAll();
      expect(vault.isOpen()).toBe(false);
      out.rounds[0].finish(DRAINED);
      await settleAll();
    });

    it("all the chain's holds together stay within its budget", async () => {
      const { vault } = await wiredOpenVault();
      const out = fakeOutbox(vault);
      out.hangRounds(true);
      startGuard(out.flusher, { backgroundTimeoutMs: 25_000, backgroundBudgetMs: 8_000 });
      await appGoes("background");
      await settleAll();
      jest.advanceTimersByTime(8_000);
      await settleAll();
      expect(vault.isOpen()).toBe(false);
      out.rounds[0].finish(DRAINED);
      await settleAll();
    });

    it("iOS asked at inactive gives no figure: asked again behind, the hold ends before that deadline", async () => {
      const { vault } = await wiredOpenVault();
      const out = fakeOutbox(vault);
      out.hangRounds(true);
      mockBackground.seconds = "foreground";
      startGuard(out.flusher);
      await appGoes("inactive");
      await settleAll();
      mockBackground.seconds = 10;
      await appGoes("background");
      await settleAll();
      expect(vault.isOpen()).toBe(true);
      jest.advanceTimersByTime(10_000 - BACKGROUND_EXPIRY_MARGIN_MS);
      await settleAll();
      expect(vault.isOpen()).toBe(false);
      out.rounds[0].finish(DRAINED);
      await settleAll();
    });

    it("stuck closed in front after the retries: asked again every 30 s, and opens when it can", async () => {
      const { vault } = await wiredOpenVault();
      await appGoes("background");
      stub.__failHistoryRead("HISTORY_KEY_UNAVAILABLE");
      await appGoes("active");
      await settleAll();
      for (const waitMs of UNAVAILABLE_RETRY_MS) {
        jest.advanceTimersByTime(waitMs);
        await settleAll();
      }
      expect(vault.isOpen()).toBe(false);
      stub.__failHistoryRead(null);
      jest.advanceTimersByTime(UNAVAILABLE_SLOW_MS);
      await settleAll();
      expect(vault.isOpen()).toBe(true);
    });

    it("a quick background, active, background drops the read the return asked", async () => {
      const { vault } = await wiredOpenVault();
      await appGoes("background");
      const release = stub.__holdHistoryReads();
      await appGoes("active");
      await appGoes("background");
      release();
      await settleAll();
      expect(vault.isOpen()).toBe(false);
      await appGoes("active");
      await settleAll();
      expect(vault.isOpen()).toBe(true);
    });

    it("a read the OS refuses once, then answers: the vault opens on its retry", async () => {
      const { vault } = await wiredOpenVault();
      await appGoes("background");
      stub.__failHistoryRead("HISTORY_KEY_UNAVAILABLE");
      await appGoes("active");
      await settleAll();
      expect(vault.isOpen()).toBe(false);
      expect(vault.isReopening()).toBe(true);
      stub.__failHistoryRead(null);
      jest.advanceTimersByTime(UNAVAILABLE_RETRY_MS[0]);
      await settleAll();
      expect(vault.isOpen()).toBe(true);
    });

    it("a read the OS keeps refusing: an ERROR, the waiters end, and the vault says locked", async () => {
      const { vault, lockedTopic } = await wiredOpenVault();
      await appGoes("background");
      const picked = `${FileSystem.cacheDirectory}stuck.jpg`;
      await FileSystem.writeAsStringAsync(picked, "eA==", { encoding: "base64" });
      const sealing = sealMediaFile(picked, `${mediaRootFor(ACCOUNT)}attachments/s.jpg`).catch(
        e => e,
      );
      stub.__failHistoryRead("HISTORY_KEY_UNAVAILABLE");
      await appGoes("active");
      await settleAll();
      for (const waitMs of UNAVAILABLE_RETRY_MS) {
        jest.advanceTimersByTime(waitMs);
        await settleAll();
      }
      expect(
        jest.mocked(logger.error).mock.calls.filter(([e]) => e === "atrest.vault_reopen_failed"),
      ).toHaveLength(1);
      expect(vault.isReopening()).toBe(false);
      expect(lockedTopic()).toBe(1);
      expect(await sealing).toMatchObject({ code: "media.locked" });
    });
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

describe("the decrypted text goes with the vault; the return shows a skeleton, never locked", () => {
  const message = (id: string, text: string, extra: Partial<DecryptedMessage> = {}) =>
    ({
      message_id: id,
      content_type: "TEXT",
      encryption_version: 2,
      decrypted_content: text,
      ...extra,
    }) as unknown as DecryptedMessage;
  const summary = (id: string, extra: Partial<ConversationSummary> = {}) =>
    ({
      conversation: { conversation_id: id, conversation_type: "DIRECT" },
      lastMessage: { sender_id: "me", content_type: "TEXT", encrypted_content: "x" },
      lastMessageDecrypted: "secret preview",
      decryptionFailed: false,
      previewLocked: false,
      participants: [],
      creationParked: false,
      ...extra,
    }) as unknown as ConversationSummary;

  afterEach(() => {
    setLocalFirstInfra(null);
    summaryPreviewCache.clear();
  });

  it("after the background close, the caches and a mounted screen hold no plaintext", async () => {
    await wiredOpenVault();
    rememberDecrypted("m1", null, "secret body");
    summaryPreviewCache.set("m1:", "secret preview");
    let mountedDropped = 0;
    const off = onDecryptedTextDropped(() => {
      mountedDropped += 1;
    });
    try {
      await appGoes("background");
      expect(decryptedFromCache("m1", null)).toBeUndefined();
      expect(summaryPreviewCache.size).toBe(0);
      expect(mountedDropped).toBe(1);
    } finally {
      off();
    }
  });

  it("a device lock drops it too (the screen off)", async () => {
    await wiredOpenVault();
    rememberDecrypted("m2", null, "secret body");
    summaryPreviewCache.set("m2:", "secret preview");
    stub.__screen(false);
    expect(decryptedFromCache("m2", null)).toBeUndefined();
    expect(summaryPreviewCache.size).toBe(0);
    stub.__screen(true);
    await flush();
  });

  it("a mounted chat's rows lose their text and draw as waiting; a server notice stays", () => {
    const rows = messagesWithoutText([
      message("a", "hello", { linkPreview: { url: "u" } as never }),
      message("n", "", { content_type: "SYSTEM", encryption_version: 0 }),
    ]);
    expect(rows[0].decrypted_content).toBe("");
    expect(rows[0].linkPreview).toBeUndefined();
    // The skeleton: MessageBubble's `isDecryptPending` reads `decrypt_locked`.
    expect(rows[0].decrypt_locked).toBe(true);
    expect(rows[1].decrypt_locked).toBeUndefined();
  });

  it("the list's rows lose their previews and show an empty line, never 'Unlock to read'", () => {
    const [opening, locked] = summariesWithoutText(
      [summary("c1"), summary("c2", { lastMessageDecrypted: null, previewLocked: true })],
      "device",
    );
    expect(opening.lastMessageDecrypted).toBeNull();
    expect(opening.previewOpening).toBe(true);
    expect(chatListPreview(opening, false, "me")).toBe("");
    // A row already shown locked (the device really locked) stays locked.
    expect(chatListPreview(locked, false, "me")).toBe("🔒 Unlock to read");
  });

  it("on the return: a preview read while the vault opens is an empty line, then the text", async () => {
    const { vault } = await wiredOpenVault();
    const sealed = vault.sealText("hello again");
    setLocalFirstInfra({
      encryption: { decryptMessage: async (c: string) => vault.openText(c, "own copy") },
    } as never);
    await appGoes("background");
    mockAppState.currentState = "active";
    // The list reads before the vault's read answers.
    await expect(decryptLastMessage(sealed, "c1", "me", "me")).resolves.toBe(PREVIEW_REOPENING);
    for (const fn of [...mockAppState.listeners]) fn("active");
    await flush();
    await expect(decryptLastMessage(sealed, "c1", "me", "me")).resolves.toBe("hello again");
  });

  it("leave, screen off, unlock behind, return: the list never says 'Unlock to read'", async () => {
    const { vault } = await wiredOpenVault();
    const sealed = vault.sealText("hello");
    setLocalFirstInfra({
      encryption: { decryptMessage: async (c: string) => vault.openText(c, "own copy") },
    } as never);
    // The mounted list, as useSummaries keeps it: dropped by the registry, read again on a lock.
    let rows = [summary("c1", { lastMessageDecrypted: "hello" })];
    const reread = async () => {
      const preview = await decryptLastMessage(sealed, "c1", "other", "me");
      rows = [
        summary("c1", {
          lastMessageDecrypted: typeof preview === "string" ? preview : null,
          previewLocked: preview === PREVIEW_LOCKED,
          previewOpening: preview === PREVIEW_REOPENING,
        }),
      ];
    };
    const off = onDecryptedTextDropped(reason => {
      rows = summariesWithoutText(rows, reason);
    });
    const shown = () => chatListPreview(rows[0], false, "me");
    try {
      await appGoes("background");
      stub.__screen(false);
      stub.__keyguard(true);
      await reread(); // the lock's reload
      expect(shown()).toBe("🔒 Unlock to read");
      // Unlocked while another app is in front: deferred, and the vault is only reopening.
      stub.__screen(true);
      stub.__userPresent();
      await flush();
      expect(vault.isReopening()).toBe(true);
      expect(shown()).toBe("");
      await reread();
      expect(shown()).toBe("");
      // Back in front: the read, then the text.
      await appGoes("active");
      await reread();
      expect(shown()).toBe("You: hello");
    } finally {
      off();
    }
  });

  it("a vault built behind reads as reopening at the return, before its read answers", async () => {
    mockAppState.currentState = "background";
    const key = new Uint8Array(randomBytes(32));
    stub.__historyKeys().set("root-built", Buffer.from(key).toString("base64"));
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
    const vault = await openAtRestLayout(db, "root-built", nativeHistoryKeySource);
    const unwire = wireHistoryVault(vault, {
      holdMediaKey: () => undefined,
      mediaLocked: () => undefined,
      drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
      keyRefused: () => undefined,
    });
    try {
      expect(vault.isReopening()).toBe(false);
      const release = stub.__holdHistoryReads();
      await appGoes("active");
      expect(vault.isReopening()).toBe(true);
      release();
      await flush();
      expect(vault.isOpen()).toBe(true);
    } finally {
      unwire();
      forgetHistoryVault("root-built");
    }
  });

  it("a device that is really locked still says locked", async () => {
    const { vault, lockedTopic } = await wiredOpenVault();
    const sealed = vault.sealText("hello");
    setLocalFirstInfra({
      encryption: { decryptMessage: async (c: string) => vault.openText(c, "own copy") },
    } as never);
    await appGoes("background");
    stub.__screen(false);
    expect(lockedTopic()).toBe(1);
    await expect(decryptLastMessage(sealed, "c1", "me", "me")).resolves.toBe(PREVIEW_LOCKED);
    stub.__screen(true);
    await flush();
  });

  it("a return over the keyguard (the read says locked) says locked", async () => {
    const { vault } = await wiredOpenVault();
    const sealed = vault.sealText("hello");
    setLocalFirstInfra({
      encryption: { decryptMessage: async (c: string) => vault.openText(c, "own copy") },
    } as never);
    await appGoes("background");
    stub.__keyguard(true);
    await appGoes("active");
    await expect(decryptLastMessage(sealed, "c1", "me", "me")).resolves.toBe(PREVIEW_LOCKED);
  });
});

describe("the drop is final: a read in flight keeps nothing", () => {
  afterEach(() => summaryPreviewCache.clear());

  it("a message's text opened across a drop is not cached", () => {
    const began = decryptedTextGeneration();
    dropDecryptedText("background");
    rememberDecrypted("m9", null, "opened too late", began);
    expect(decryptedFromCache("m9", null)).toBeUndefined();
    // A read begun after the drop keeps its text.
    rememberDecrypted("m9", null, "opened after", decryptedTextGeneration());
    expect(decryptedFromCache("m9", null)).toBe("opened after");
  });

  it("a chat-list preview opened across a drop is not cached", () => {
    const began = decryptedTextGeneration();
    dropDecryptedText("device");
    rememberSummaryPreview("m9:", "too late", began);
    expect(summaryPreviewCache.size).toBe(0);
  });

  it("a reply quote: held text is dropped, and its read in flight keeps nothing", async () => {
    const row = { message_id: "q1", content_type: "TEXT", version_id: null } as never;
    let answer!: (text: string) => void;
    let opens = 0;
    const reader = new QuotedMessageReader(
      {
        read: async () => row,
        open: () => {
          opens += 1;
          return opens === 1 ? Promise.resolve("first text") : new Promise(r => (answer = r));
        },
        onFailed: () => undefined,
        isLocked: () => false,
      },
      () => undefined,
    );
    reader.want(["q1"]);
    await flush();
    expect(reader.get("q1")).toMatchObject({
      kind: "held",
      message: { decrypted_content: "first text" },
    });
    reader.dropText();
    expect(reader.get("q1")?.kind).toBe("locked");
    expect(JSON.stringify(reader.get("q1"))).not.toContain("first text");
    // A read started before the next drop answers after it: nothing kept.
    reader.changed("q1");
    await flush();
    reader.dropText();
    answer("second text");
    await flush();
    expect(JSON.stringify(reader.get("q1"))).not.toContain("second text");
  });

  it("the pinned banner's previews are dropped", () => {
    const pins = pinsWithoutText([
      { pinId: "p", messageId: "m", preview: "secret pin" } as unknown as PinnedMessageView,
    ]);
    expect(pins[0].preview).toBe("");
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

  it("iOS: the expiry is reported before the task is ended", () => {
    const swift = read("modules/anchat-background-task/ios/AnchatBackgroundTaskModule.swift");
    const handler = swift.slice(swift.indexOf("beginBackgroundTask(withName: name)"));
    const report = handler.indexOf('self.sendEvent("onExpire"');
    const end = handler.indexOf("self.finish(id)");
    expect(report).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(report);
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
});
