/**
 * A send the user started is not stopped by the screen going off right after the tap.
 *
 * Every step of a send needs the account's history: the message written from its attachments'
 * keys, the outbox row's planned event, its ratchet state. A screen turned off in the same tick
 * as the tap closed the vault under the send: a text waited for the unlock, and photos were not
 * sent at all ("the message was not written"). Now the device lock waits for the sends in flight
 * (`userSends.ts`), holding the vault open in the background time the OS grants and no longer,
 * and closes it at once when they are done; nothing in flight, it closes at once.
 *
 * The REAL vault (over the native stub), its wiring and the device's lock events, the REAL outbox
 * guard, the REAL attachment manager and DM crypto adapter on the node file system. The outbox's
 * transport is a fake that sends what the vault lets it open: a row's planned event, a video's
 * thumbnail key, as the real one does.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as deviceKey from "anchat-device-key";

const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
const mockBackground = {
  refuse: false,
  seconds: null as number | null,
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
    if (mockBackground.refuse) throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => void mockBackground.held.delete(id),
  backgroundSecondsRemaining: async () => mockBackground.seconds,
  onBackgroundTimeExpired: (cb: (id: string) => void) => {
    mockBackground.expiredListeners.add(cb);
    return () => mockBackground.expiredListeners.delete(cb);
  },
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockUploads: Array<{
  url: string;
  file: string;
  body: Buffer;
  headers: Record<string, string>;
}> = [];
const mockClientCalls = { getClient: 0 };
const mockUploadAnswer: (body: Buffer) => { status: number; body: string } = () => ({
  status: 200,
  body: JSON.stringify({ ok: true }),
});
/** The fake gateway's stored files (`/v1/storage/files`): size, part size, parts, state. */
const mockFiles = new Map<
  string,
  { size: number; partSize: number; parts: Map<number, Buffer>; complete: boolean }
>();
/** Runs while a seal is in progress (nothing here). */
const mockDuringSeal = null as (() => void) | null;

// One module answers both `expo-file-system/legacy` and `expo-file-system` (jest.config's
// mapper): the legacy calls over the real disk, and the `File` a part is cut with.
jest.mock("expo-file-system/legacy", () => {
  const fs = require("../helpers/nodeFs").nodeFs();
  const { readFileSync: read } = require("node:fs");
  const nodeFsMod = require("node:fs");
  const real = (u: string) => require("../helpers/nodeFs").realPath(u);
  class FakeFile {
    mockUri: string;
    constructor(u: string) {
      this.mockUri = u;
    }
    get exists() {
      return nodeFsMod.existsSync(real(this.mockUri));
    }
    delete() {
      nodeFsMod.rmSync(real(this.mockUri));
    }
    create() {
      nodeFsMod.writeFileSync(real(this.mockUri), Buffer.alloc(0));
    }
    open() {
      const path = real(this.mockUri);
      const handle = {
        offset: 0 as number | null,
        size: null,
        readBytes: (length: number) => {
          const all: Buffer = nodeFsMod.readFileSync(path);
          const from = handle.offset ?? 0;
          handle.offset = from + length;
          return new Uint8Array(all.subarray(from, from + length));
        },
        writeBytes: (bytes: Uint8Array) => nodeFsMod.appendFileSync(path, Buffer.from(bytes)),
        close: () => {},
      };
      return handle;
    }
  }
  return {
    ...fs,
    File: FakeFile,
    FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
    createUploadTask: (
      url: string,
      file: string,
      options: { headers: Record<string, string>; uploadType: number },
      progress?: (p: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void,
    ) => ({
      cancelAsync: async () => {},
      uploadAsync: async () => {
        // BINARY_CONTENT: the file IS the body, streamed by the platform.
        if (options.uploadType !== 0) throw new Error("only a file body is streamed");
        const body = read(file.replace(/^file:\/\//, ""));
        // The platform reports the body half sent, then all of it.
        progress?.({ totalBytesSent: body.length / 2, totalBytesExpectedToSend: body.length });
        progress?.({ totalBytesSent: body.length, totalBytesExpectedToSend: body.length });
        mockUploads.push({ url, file, body, headers: options.headers });
        // A part of a stored file: the fake gateway keeps it.
        const m = url.match(/\/v1\/storage\/files\/([0-9a-f]{32})\/parts\/(\d+)$/);
        if (m) {
          const answer = mockUploadAnswer(body);
          if (answer.status === 200) mockFiles.get(m[1])?.parts.set(Number(m[2]), body);
          return { ...answer, headers: {} };
        }
        return { ...mockUploadAnswer(body), headers: {} };
      },
    }),
  };
});
jest.mock("expo-image-manipulator", () => ({
  SaveFormat: { JPEG: "jpeg" },
  manipulateAsync: async () => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}ImageManipulator/`;
    await FS.makeDirectoryAsync(dir);
    await FS.writeAsStringAsync(`${dir}thumb.jpg`, Buffer.from("thumb-bytes").toString("base64"), {
      encoding: "base64",
    });
    return { uri: `${dir}thumb.jpg` };
  },
}));
jest.mock("expo-video-thumbnails", () => ({
  getThumbnailAsync: async () => {
    const FS = require("expo-file-system/legacy");
    const dir = `${FS.cacheDirectory}VideoThumbnails/`;
    await FS.makeDirectoryAsync(dir);
    await FS.writeAsStringAsync(`${dir}frame.jpg`, Buffer.from("frame-bytes").toString("base64"), {
      encoding: "base64",
    });
    return { uri: `${dir}frame.jpg` };
  },
}));
jest.mock("react-native", () => ({
  get AppState() {
    return mockAppState;
  },
  Platform: { OS: "ios" },
  Image: {
    getSize: (_uri: string, ok: (w: number, h: number) => void) => {
      mockDuringSeal?.();
      ok(640, 480);
    },
  },
}));
jest.mock("react-native-compressor", () => ({ Video: {} }));
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => {
    mockClientCalls.getClient += 1;
    return { storage: { httpClient: { getBaseURL: () => "https://ns.example" } } };
  },
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({ getJwt: () => "jwt-alice" }),
}));
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: { set: jest.fn(async () => {}) },
}));
jest.mock("@/data/attachments/storageAuth", () => ({
  withStorageAuthRetry: async (fn: () => Promise<unknown>) => fn(),
  ensureStorageReadSession: async () => {},
}));

import * as FileSystem from "expo-file-system/legacy";
import { realPath, removeNodeFsRoot } from "../helpers/nodeFs";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { AttachmentManager } from "@/data/attachments/AttachmentManager";
import { MAX_FILE_BYTES } from "@/features/subscription/constants";
import { outgoingFilePathFor, setMediaAccount } from "@/shared/mediaPaths";
import { adoptRecordedVoiceMemo, dropMediaKey, holdDerivedMediaKey } from "@/shared/plainMedia";
import { claimPresealedUploads, erasePresealedUploads } from "@/shared/presealedMemos";
import { rememberRawAttachmentKey, forgetRawAttachmentKeys } from "@/shared/sendAttachmentKeys";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { historyClosed } from "@/infrastructure/db/historyClosed";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import {
  OutboxLifecycleGuard,
  BACKGROUND_EXPIRY_MARGIN_MS,
} from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { trackUserSend, userSendsDelivered } from "@/infrastructure/lifecycle/userSends";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { registerOwedOwnCopies, eraseOwedOwnCopies } from "@/data/attachments/owedOwnCopies";
import { logger } from "@/infrastructure/logger";

const ROOT = "root-send";
const ACCOUNT = "alice";
const CACHE = FileSystem.cacheDirectory as string;
const manager = AttachmentManager.getInstance();
const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __historyKeys: () => Map<string, string>;
  __resetHistory: () => void;
};

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise(r => setImmediate(r));
    await flush();
  }
};
const said = (event: string) =>
  jest.mocked(logger.info).mock.calls.filter(([e]) => e === event).length;
const put = (uri: string, bytes: string) => {
  const path = realPath(uri);
  mkdirSync(path.slice(0, path.lastIndexOf("/") + 1), { recursive: true });
  writeFileSync(path, bytes);
};

let vault: HistoryVault;
let adapter: DirectMessageCryptoAdapter;
let unwire: (() => void) | null = null;
let unregisterOwed: (() => void) | null = null;
let guard: OutboxLifecycleGuard | null = null;

/** The outbox: rows a send queued, each sent when its planned event opens (as the real one does). */
type Row = { planned: string; sealedThumbKey?: string; text: string };
const outbox: Row[] = [];
const delivered: string[] = [];
let hang = false;
const rounds: (() => void)[] = [];
function trySend(): void {
  for (const row of [...outbox]) {
    try {
      vault.openText(row.planned, "kept delivery");
      // A video's upload claims its thumbnail by its key: opened from the history.
      if (row.sealedThumbKey) vault.openText(row.sealedThumbKey, "attachment key");
    } catch {
      continue; // HISTORY_LOCKED: the row waits, nothing spent
    }
    outbox.splice(outbox.indexOf(row), 1);
    delivered.push(row.text);
  }
}
const flusher = {
  onQueued: () => () => undefined,
  kick: jest.fn(),
  checkConnection: jest.fn(),
  drainDue: () =>
    new Promise<{ drained: boolean; due: number; waiting: number }>(resolve => {
      const done = () => {
        trySend();
        resolve(
          outbox.length === 0
            ? { drained: true, due: 0, waiting: 0 }
            : { drained: false, due: 0, waiting: outbox.length },
        );
      };
      if (hang) rounds.push(done);
      else done();
    }),
};

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  rmSync(realPath(CACHE), { recursive: true, force: true });
  rmSync(realPath(FileSystem.documentDirectory as string), { recursive: true, force: true });
  mkdirSync(realPath(CACHE), { recursive: true });
  stub.__resetHistory();
  mockAppState.currentState = "active";
  mockBackground.refuse = false;
  mockBackground.seconds = null;
  mockBackground.begins = 0;
  mockBackground.held.clear();
  outbox.length = 0;
  delivered.length = 0;
  rounds.length = 0;
  hang = false;
  userSendsDelivered();
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
  setMediaAccount(ACCOUNT);
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Buffer.from(key).toString("base64"));
  const inbox = mintInboxKey(key);
  vault = new HistoryVault(ROOT, inbox.publicKey, inbox.secretSealed, nativeHistoryKeySource);
  registerHistoryVault(vault);
  await vault.unlock();
  unwire = wireHistoryVault(vault, {
    holdMediaKey: mediaKey => holdDerivedMediaKey(ACCOUNT, mediaKey),
    mediaLocked: reason => historyClosed(ACCOUNT, reason),
    drain: async () => ({ outcome: "drained", values: 0, batches: 0, refused: 0 }),
    keyRefused: () => undefined,
  });
  unregisterOwed = registerOwedOwnCopies(ACCOUNT, {
    vault: { seal: b => vault.seal(b), open: v => vault.open(v, "owed key") },
    pay: () => undefined,
  });
  adapter = new DirectMessageCryptoAdapter(
    async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
  );
  guard = new OutboxLifecycleGuard(flusher as never);
  guard.start();
});

afterEach(async () => {
  hang = false;
  for (const done of rounds.splice(0)) done();
  await settle();
  guard?.stop();
  stub.__screen(true);
  stub.__userPresent();
  await settle();
  unwire?.();
  unregisterOwed?.();
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  await erasePresealedUploads(ACCOUNT);
  await eraseOwedOwnCopies(ACCOUNT);
  dropMediaKey(ACCOUNT);
});

/** The screen goes off, and the phone locks, in the tick of the tap: no unlock follows. */
function screenOffNow(): void {
  stub.__screen(false);
  stub.__keyguard(true);
}

/**
 * The tap's own work for a message with these files, as `useSendWithAttachments` does it: each
 * file sealed, its key sealed for the descriptor and held raw, the message written from the
 * descriptors (the DM adapter opens their keys), its row queued with its planned event.
 */
function sendWithFiles(
  files: { uri: string; type: "image" | "video" | "audio"; filename: string }[],
  text: string,
): Promise<void> {
  const claimed = claimPresealedUploads(
    ACCOUNT,
    files.filter(f => f.type === "audio").map(f => f.uri),
  );
  const held: string[] = [];
  return trackUserSend(
    (async () => {
      try {
        const keys: string[] = [];
        let sealedThumbKey: string | undefined;
        for (const f of files) {
          const sealed = (await manager.sealForUpload({
            accountId: ACCOUNT,
            uri: f.uri,
            type: f.type,
            filename: f.filename,
            tier: "FREE",
            maxFileBytes: MAX_FILE_BYTES.FREE,
            presealed: f.type === "audio" ? (claimed.get(f.uri) ?? null) : undefined,
          }))!;
          claimed.delete(f.uri);
          const sealedKey = await adapter.sealAttachmentKey(sealed.encryptionKey);
          rememberRawAttachmentKey(sealedKey, sealed.encryptionKey);
          held.push(sealedKey);
          keys.push(sealedKey);
          if (sealed.thumbnailEncryptionKey) {
            sealedThumbKey = await adapter.sealAttachmentKey(sealed.thumbnailEncryptionKey);
            rememberRawAttachmentKey(sealedThumbKey, sealed.thumbnailEncryptionKey);
            held.push(sealedThumbKey);
          }
          expect(disk(outgoingFilePathFor(ACCOUNT, sealed.id)).length).toBeGreaterThan(0);
        }
        // The message is written from the descriptors: `sendMessage` opens each key.
        for (const k of keys) await adapter.openAttachmentKey(k);
        await adapter.sealForSelf(text);
        outbox.push({ planned: vault.sealText(text), sealedThumbKey, text });
      } finally {
        forgetRawAttachmentKeys(held);
      }
    })(),
  );
}
function sendText(text: string): Promise<void> {
  return trackUserSend(
    (async () => {
      await adapter.sealForSelf(text);
      outbox.push({ planned: vault.sealText(text), text });
    })(),
  );
}
const disk = (uri: string) => require("node:fs").readFileSync(realPath(uri)) as Buffer;

describe("the screen off in the tick of the tap: the send reaches the transport before any unlock", () => {
  const photo = (n: number) => {
    const uri = `${CACHE}ImagePicker/p${n}.jpg`;
    put(uri, `photo ${n}`);
    return { uri, type: "image" as const, filename: `p${n}.jpg` };
  };

  async function expectSentThenClosed(sending: Promise<void>, text: string) {
    screenOffNow();
    // The vault is held for the send: it is open while the send runs.
    expect(vault.isOpen()).toBe(true);
    await sending;
    await settle();
    // MUTATION: the lock closed the vault at once — the row waits for the unlock (a text) or
    // the message is never written (files).
    expect(delivered).toEqual([text]);
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.device_lock_held")).toBe(1);
    expect(said("atrest.device_locked")).toBe(1);
  }

  it("a text", async () => {
    await expectSentThenClosed(sendText("hello"), "hello");
  });

  it("three photos", async () => {
    await expectSentThenClosed(sendWithFiles([photo(1), photo(2), photo(3)], "photos"), "photos");
  });

  it("a video", async () => {
    const uri = `${CACHE}ImagePicker/v.mp4`;
    put(uri, "video-bytes");
    await expectSentThenClosed(
      sendWithFiles([{ uri, type: "video", filename: "v.mp4" }], "video"),
      "video",
    );
  });

  it("a voice note", async () => {
    const recorded = `${CACHE}rec/m.m4a`;
    put(recorded, "a voice memo");
    const memo = await adoptRecordedVoiceMemo(recorded);
    await expectSentThenClosed(
      sendWithFiles([{ uri: memo, type: "audio", filename: "m.m4a" }], "memo"),
      "memo",
    );
  });

  it("a group message with photos", async () => {
    await expectSentThenClosed(sendWithFiles([photo(4), photo(5)], "to the group"), "to the group");
  });
});

describe("bounded, and nothing held without a send", () => {
  it("the screen off with nothing in flight closes at once", async () => {
    screenOffNow();
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.device_lock_held")).toBe(0);
  });

  it("a send already delivered holds nothing at the next lock", async () => {
    await sendText("earlier");
    // The outbox sent it in front, and said so (`OUTBOX_SETTLED`).
    trySend();
    userSendsDelivered();
    screenOffNow();
    expect(vault.isOpen()).toBe(false);
  });

  describe("on a clock", () => {
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("the bound hit mid-send: the vault closes, the send parks, no error, and it goes after the unlock", async () => {
      hang = true;
      const sending = sendText("late");
      screenOffNow();
      await sending;
      await settle();
      expect(vault.isOpen()).toBe(true);
      jest.advanceTimersByTime(25_000);
      await settle();
      // The hold never outlives its bound.
      expect(vault.isOpen()).toBe(false);
      // The round's transport still running: it meets the closed vault and the row waits.
      rounds.splice(0).forEach(done => done());
      await settle();
      expect(delivered).toEqual([]);
      expect(outbox).toHaveLength(1);
      expect(jest.mocked(logger.error)).not.toHaveBeenCalled();
      stub.__screen(true);
      stub.__userPresent();
      await settle();
      expect(vault.isOpen()).toBe(true);
      trySend();
      expect(delivered).toEqual(["late"]);
    });

    it("a send whose preparation outlives the bound is still written: its keys are its own", async () => {
      const uri = `${CACHE}ImagePicker/slow.jpg`;
      put(uri, "slow photo");
      // The preparation is slowed past the bound before it writes the message.
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      const sending = trackUserSend(
        (async () => {
          const sealed = (await manager.sealForUpload({
            accountId: ACCOUNT,
            uri,
            type: "image",
            filename: "slow.jpg",
            tier: "FREE",
            maxFileBytes: MAX_FILE_BYTES.FREE,
          }))!;
          const sealedKey = await adapter.sealAttachmentKey(sealed.encryptionKey);
          rememberRawAttachmentKey(sealedKey, sealed.encryptionKey);
          try {
            await gate;
            // The vault closed meanwhile: the message is written from the held key.
            // MUTATION: the key opened from the history — HISTORY_LOCKED, "not written".
            expect(await adapter.openAttachmentKey(sealedKey)).toBe(sealed.encryptionKey);
            await adapter.sealForSelf("slow");
            outbox.push({ planned: vault.sealText("slow"), text: "slow" });
          } finally {
            forgetRawAttachmentKeys([sealedKey]);
          }
        })(),
      );
      await settle();
      screenOffNow();
      await settle();
      jest.advanceTimersByTime(25_000);
      await settle();
      expect(vault.isOpen()).toBe(false);
      release();
      await expect(sending).resolves.toBeUndefined();
      expect(outbox).toHaveLength(1);
      stub.__screen(true);
      stub.__userPresent();
      await settle();
      trySend();
      expect(delivered).toEqual(["slow"]);
    });

    it("iOS: the hold ends a margin before the deadline, and at the expiry report", async () => {
      mockBackground.seconds = 10;
      hang = true;
      await sendText("ios");
      screenOffNow();
      await settle();
      jest.advanceTimersByTime(10_000 - BACKGROUND_EXPIRY_MARGIN_MS - 1);
      await settle();
      expect(vault.isOpen()).toBe(true);
      jest.advanceTimersByTime(1);
      await settle();
      expect(vault.isOpen()).toBe(false);
    });

    it("the OS's expiry ends the hold at once", async () => {
      hang = true;
      await sendText("expiring");
      screenOffNow();
      await settle();
      expect(vault.isOpen()).toBe(true);
      mockBackground.expire("bg-1");
      await settle();
      expect(vault.isOpen()).toBe(false);
    });

    it("no background time from the OS: nothing is held, the vault closes", async () => {
      mockBackground.refuse = true;
      hang = true;
      await sendText("no time");
      screenOffNow();
      await settle();
      expect(vault.isOpen()).toBe(false);
    });
  });
});

describe("every send the user starts is tracked from its tap (sources: hooks no renderer runs here)", () => {
  const src = (p: string) =>
    require("node:fs").readFileSync(`${__dirname}/../../src/${p}`, "utf8") as string;

  it("a text send", () => {
    const hook = src("presentation/hooks/useMessages.ts");
    expect(hook).toMatch(
      /const sendMessage = useCallback\(\s*(\/\/[^\n]*\n\s*)*\(content: string, options\?: SendMessageOptions\): Promise<Message \| undefined> =>\s*trackUserSend\(/,
    );
  });

  it("a send with files, its keys held raw for the message it writes", () => {
    const hook = src("features/chats/hooks/useSendWithAttachments.ts");
    const body = hook.slice(hook.indexOf("const sendItems = useCallback("));
    expect(body.indexOf("return trackUserSend(")).toBeGreaterThan(-1);
    expect(body.indexOf("return trackUserSend(")).toBeLessThan(body.indexOf("await "));
    expect(hook).toMatch(/rememberRawAttachmentKey\(sealedKey, sealed\.encryptionKey\);/);
    expect(hook).toMatch(/forgetRawAttachmentKeys\(heldKeys\);/);
  });

  it("delivered once the outbox has nothing due or in flight", () => {
    expect(src("infrastructure/CompositionRoot.ts")).toMatch(
      /emitter\.on\(OUTBOX_SETTLED_TOPIC, \(\) => \{\s*outboxRepo\.countDueOrInflight\(\)\.then\(\s*due => \{\s*if \(due === 0 && !userSendsPreparing\(\)\) userSendsDelivered\(\);/,
    );
  });
});
