/**
 * A send the user started is not stopped by the screen going off right after the tap, and the
 * lock never waits for it.
 *
 * Every step of a send opens what it sealed a moment before: the message written from its
 * attachments' keys, its own copy for each recipient device. A screen turned off in the same tick
 * as the tap closed the vault under the send: a text waited for the unlock, and photos were not
 * sent at all ("the message was not written"). Now the lock closes the vault at once, its keys
 * zeroed, whatever is in flight; the send carries the plaintext it handed on
 * (`sendCapsules.ts`) and goes on for as long as the OS lets the process run. Past that, what is
 * left waits for the unlock and goes then, nothing lost.
 *
 * The REAL vault (over the native stub), its wiring and the device's lock events, the REAL outbox
 * guard and the REAL outbox flusher (over a table in memory that keeps next attempts, parents and
 * waits as the repository does), the REAL message write (`sendTextMessage`), attachment manager
 * and DM crypto adapter on the node file system. What sends is a fake of the delivery plane and
 * of the upload that opens from the vault what the real ones open: a message's own copy for each
 * recipient device, an attachment's file and thumbnail keys. The app is driven behind as the
 * phone does it, before the lock event and after it.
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
  set(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};
const mockBackground = {
  refuse: false,
  /** The OS's answer to the ask for time never comes. */
  silent: false,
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
    if (mockBackground.silent) return new Promise<string>(() => undefined);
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
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { AttachmentManager } from "@/data/attachments/AttachmentManager";
import { MAX_FILE_BYTES } from "@/features/subscription/constants";
import { outgoingFilePathFor, setMediaAccount } from "@/shared/mediaPaths";
import { adoptRecordedVoiceMemo, dropMediaKey, holdDerivedMediaKey } from "@/shared/plainMedia";
import { claimPresealedUploads, erasePresealedUploads } from "@/shared/presealedMemos";
import {
  forgetAllSendCapsules,
  forgetSendCapsulesOnRow,
  releaseTapCapsules,
  sendCapsulesHeld,
} from "@/shared/sendCapsules";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import {
  HistoryLockedError,
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import { clearReopenWork } from "@/infrastructure/db/historyReopenWork";
import { historyClosed } from "@/infrastructure/db/historyClosed";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { HISTORY_LOCKED_REASON } from "@/infrastructure/sync/outboxWait";
import type { OutboxOpInput, OutboxRow } from "@/infrastructure/sync/types";
import { sendTextMessage } from "@/core/use-cases/messages";
import { DM_SEND_OP } from "@/core/use-cases/dm/sendDm";
import { GRP_SEND_OP } from "@/core/use-cases/groups/grpPlanners";
import { registerOwedOwnCopies, eraseOwedOwnCopies } from "@/data/attachments/owedOwnCopies";
import { logger } from "@/infrastructure/logger";

const ROOT = "root-send";
const ACCOUNT = "alice";
const CACHE = FileSystem.cacheDirectory as string;
/** The round's window at a lock (Android's, or iOS's when it says none). */
const WINDOW_MS = 1_500;
const manager = AttachmentManager.getInstance();
const stub = deviceKey as unknown as {
  __screen: (on: boolean) => void;
  __keyguard: (locked: boolean) => void;
  __userPresent: () => void;
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** Until `done()` holds, or fail after `ms` (a drain polls every 100ms). */
async function until(done: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await sleep(5);
  }
}
const said = (event: string) =>
  jest.mocked(logger.info).mock.calls.filter(([e]) => e === event).length;
const put = (uri: string, bytes: string) => {
  const path = realPath(uri);
  mkdirSync(path.slice(0, path.lastIndexOf("/") + 1), { recursive: true });
  writeFileSync(path, bytes);
};
const disk = (uri: string) => require("node:fs").readFileSync(realPath(uri)) as Buffer;

// ── The conversations ─────────────────────────────────────────────────────
const DM = "conv-dm";
const PRIVATE_GROUP = "conv-group";
const conversations: Record<string, { type: "DIRECT" | "GROUP"; model: string | null }> = {
  [DM]: { type: "DIRECT", model: null },
  [PRIVATE_GROUP]: { type: "GROUP", model: "sender-keys" },
};
/** The peer's devices (a DM is sealed for each), and the group's members' devices. */
const PEER_DEVICES = ["bob-phone", "bob-tablet", "bob-laptop"];
const MEMBER_DEVICES = ["bob-phone", "carol-phone"];

// ── The outbox: a table as the repository keeps it ────────────────────────
const table: OutboxRow[] = [];
let seq = 0;
const topics = new Map<string, Set<(payload?: unknown) => void>>();
function emit(topic: string, payload?: unknown): void {
  for (const fn of [...(topics.get(topic) ?? [])]) fn(payload);
}
const rowOf = (id: string) => table.find(r => r.outbox_id === id);
const parentSettled = (r: OutboxRow) =>
  !r.parent_outbox_id || rowOf(r.parent_outbox_id)?.status === "SYNCED";
const isDue = (r: OutboxRow) =>
  r.status === "PENDING" &&
  (!r.next_attempt_at || Date.parse(r.next_attempt_at) <= Date.now()) &&
  parentSettled(r);
const unsettled = () => table.filter(r => r.status === "PENDING" || r.status === "INFLIGHT");
function synced(id: string): void {
  const row = rowOf(id)!;
  // As the repository's settle: what the send kept of the row goes with it.
  forgetSendCapsulesOnRow(row.payload);
  row.status = "SYNCED";
  row.next_attempt_at = null;
  emit("outbox_settled");
}
function waits(id: string, ms: number, reason: string): void {
  const row = rowOf(id)!;
  row.status = "PENDING";
  row.next_attempt_at = new Date(Date.now() + ms).toISOString();
  row.failed_reason = reason;
}

/** What reached the transport: each copy, to whom, and how the app stood then. */
const sent: { message: string; to: string; appState: string; backgroundTime: boolean }[] = [];
const uploaded: string[] = [];
const sealedKeysOf = new Map<string, { key: string; thumb?: string }>();
/** The next delivery fails once and is due again in this many ms. */
let failNextMs: number | null = null;
/** While set, a delivery waits for it before it opens anything. */
let gate: Promise<void> | null = null;

let vault: HistoryVault;
let adapter: DirectMessageCryptoAdapter;
let unwire: (() => void) | null = null;
let unregisterOwed: (() => void) | null = null;
let offUnlocked: (() => void) | null = null;
let guard: OutboxLifecycleGuard;
let flusher: OutboxFlusher;

function buildFlusher(): OutboxFlusher {
  const outbox = makeOutbox(table);
  const { deps } = makeDeps(outbox, async () => ({}));
  return OutboxFlusher.create(
    {
      ...deps,
      outbox: {
        ...outbox,
        peekDue: async () => table.filter(isDue),
        peekDueOfOps: async (ops: readonly string[]) =>
          table.filter(r => isDue(r) && ops.includes(r.op)),
        claimForStart: async (id: string) => {
          const row = rowOf(id);
          if (!row) return { kind: "gone" };
          if (row.status !== "PENDING") return { kind: "settled", status: row.status };
          row.status = "INFLIGHT";
          return { kind: "claimed", row: { ...row } };
        },
        markSynced: async (id: string) => synced(id),
        scheduleRetry: async (id: string, at: string, reason: string) =>
          waits(id, Date.parse(at) - Date.now(), reason),
        deferRetry: async (id: string, at: string, reason: string) =>
          waits(id, Date.parse(at) - Date.now(), reason),
        resetToPending: async (id: string) => {
          rowOf(id)!.status = "PENDING";
        },
        releaseWaiting: async (filter: { reason: string | string[] }) => {
          const reasons = typeof filter.reason === "string" ? [filter.reason] : filter.reason;
          let updated = 0;
          for (const r of table) {
            if (r.status === "PENDING" && r.failed_reason && reasons.includes(r.failed_reason)) {
              r.next_attempt_at = null;
              updated += 1;
            }
          }
          return { updated };
        },
        countDueOrInflight: async () =>
          table.filter(r => r.status === "INFLIGHT" || isDue(r)).length,
        countUnsettled: async () => unsettled().length,
        findById: async (id: string) => rowOf(id) ?? null,
        findByIdIn: async (id: string) => rowOf(id) ?? null,
      },
      // The delivery plane: a DM is sealed for each of the peer's devices, a private group's
      // message for each member's, each from the message's own copy, opened as the real one
      // opens it (`openOwn`: the send's capsule first, then the history).
      deliveries: {
        run: async (row: OutboxRow) => {
          const payload = JSON.parse(row.payload) as { message_id: string; self_sealed: string };
          if (gate) await gate;
          if (failNextMs !== null) {
            const retryMs = failNextMs;
            failNextMs = null;
            waits(row.outbox_id, retryMs, "transient");
            return;
          }
          const devices = row.op === DM_SEND_OP ? PEER_DEVICES : MEMBER_DEVICES;
          try {
            for (const to of devices) {
              await Promise.resolve();
              await adapter.openOwn(payload.self_sealed);
              sent.push({
                message: payload.message_id,
                to,
                appState: mockAppState.currentState,
                backgroundTime: mockBackground.held.size > 0,
              });
            }
          } catch (err) {
            if (!(err instanceof HistoryLockedError)) throw err;
            // As the scheduler does: the row waits for the unlock, nothing spent.
            waits(row.outbox_id, 5 * 60_000, HISTORY_LOCKED_REASON);
            return;
          }
          synced(row.outbox_id);
          flusher.kick();
        },
        stop: async () => {},
      },
      // The upload: each file's key (and its thumbnail's) opened from the history, as the
      // thumbnail's claim and the upload's completion open them.
      runQueuedUpload: async ({ row }: { row: OutboxRow }) => {
        const payload = JSON.parse(row.payload) as { files: { attachment_id: string }[] };
        for (const f of payload.files) {
          const keys = sealedKeysOf.get(f.attachment_id)!;
          await adapter.openAttachmentKey(keys.key);
          if (keys.thumb) await adapter.openAttachmentKey(keys.thumb);
          uploaded.push(f.attachment_id);
        }
        synced(row.outbox_id);
        return "uploaded";
      },
      emitter: {
        ...deps.emitter,
        emit,
        emitImmediate: emit,
        on: (topic: string, fn: (payload?: unknown) => void) => {
          const set = topics.get(topic) ?? new Set();
          set.add(fn);
          topics.set(topic, set);
          return () => set.delete(fn);
        },
      },
    } as never,
    { kickDebounceMs: 1 },
  );
}

/** What `sendTextMessage` writes through: the conversations, and the rows it queues. */
const writeDeps = () => ({
  db: {
    runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        get: async (sql: string, args: unknown[]) => {
          const conv = conversations[String(args[args.length - 1])];
          if (/FROM conversation_wipes|FROM group_rooms/.test(sql)) return null;
          if (/SELECT conversation_type, status FROM conversations/.test(sql)) {
            return conv ? { conversation_type: conv.type, status: null } : null;
          }
          if (/SELECT conversation_type, crypto_model FROM conversations/.test(sql)) {
            return conv ? { conversation_type: conv.type, crypto_model: conv.model } : null;
          }
          throw new Error(`unexpected read: ${sql}`);
        },
        execute: async () => ({ rowsAffected: 1 }),
      };
      const out = await fn(tx);
      // Committed: the repository says a row was queued.
      emit("outbox_changed");
      return out;
    },
  },
  encryption: {},
  messageRepo: { insertLocal: async () => {} },
  receiptRepo: { insertSentLocal: async () => {} },
  attachmentRepo: { insertLocal: async () => {} },
  outbox: {
    enqueue: async (_tx: unknown, op: OutboxOpInput) => {
      seq += 1;
      const outbox_id = `ob-${seq}`;
      table.push({
        outbox_id,
        op: op.op,
        idempotency_key: op.idempotency_key,
        payload: JSON.stringify(op.payload),
        status: "PENDING",
        attempts: 0,
        last_attempt_at: null,
        next_attempt_at: null,
        failed_reason: null,
        conversation_id: op.conversation_id ?? null,
        parent_outbox_id: op.parent_outbox_id ?? null,
        enqueued_at: new Date().toISOString(),
        synced_at: null,
        terminal: 0,
        order_key: null,
      } as OutboxRow);
      return { outbox_id };
    },
    discardIf: async () => false,
  },
  directCrypto: adapter,
  groupCrypto: { sendVersionFor: async () => 3 },
});

type File = { uri: string; type: "image" | "video" | "audio"; filename: string };
const MIME = { image: "image/jpeg", video: "video/mp4", audio: "audio/m4a" } as const;

/**
 * The tap, as the hooks do it (`useSendWithAttachments.sendItems`, `useMessages.sendMessage`):
 * each file sealed, its key sealed for the send (kept in memory by the tap); the message written
 * by the real use case, which opens those keys again and keeps its own copy for the send.
 */
function tap(conversationId: string, text: string, files: File[] = []): Promise<string> {
  const claimed = claimPresealedUploads(
    ACCOUNT,
    files.filter(f => f.type === "audio").map(f => f.uri),
  );
  const held: string[] = [];
  let written = false;
  return (async () => {
    try {
      const attachments: Record<string, unknown>[] = [];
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
        const forSend = { tag: sealed.id, tap: true };
        const key = await adapter.sealAttachmentKey(sealed.encryptionKey, forSend);
        held.push(key);
        let thumb: string | undefined;
        if (sealed.thumbnailEncryptionKey) {
          thumb = await adapter.sealAttachmentKey(sealed.thumbnailEncryptionKey, forSend);
          held.push(thumb);
        }
        expect(disk(outgoingFilePathFor(ACCOUNT, sealed.id)).length).toBeGreaterThan(0);
        sealedKeysOf.set(sealed.id, { key, thumb });
        attachments.push({
          attachment_id: sealed.id,
          attachment_type: f.type.toUpperCase(),
          encryption_key: key,
          ...(thumb ? { thumbnail_encryption_key: thumb, has_thumbnail: true } : {}),
          mime_type: MIME[f.type],
          file_size: 1,
          metadata: { filename: f.filename },
          local_uri: f.uri,
        });
      }
      const conv = conversations[conversationId];
      const { messageId } = await sendTextMessage(
        {
          conversationId,
          conversationType: conv.type,
          userId: ACCOUNT,
          text,
          recipientUserId: conv.type === "DIRECT" ? "bob" : undefined,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
        writeDeps() as never,
      );
      written = true;
      return messageId;
    } finally {
      releaseTapCapsules(held, written);
    }
  })();
}

const photo = (n: number): File => {
  const uri = `${CACHE}ImagePicker/p${n}.jpg`;
  put(uri, `photo ${n}`);
  return { uri, type: "image", filename: `p${n}.jpg` };
};
const copiesOf = (message: string) => sent.filter(s => s.message === message).map(s => s.to);

/** The screen goes off and the phone locks. */
function lockThePhone(): void {
  stub.__screen(false);
  stub.__keyguard(true);
}
/** The phone unlocked with its PIN, and the app in front again. */
function unlockThePhone(): void {
  stub.__screen(true);
  stub.__keyguard(false);
  stub.__userPresent();
  mockAppState.set("active");
}

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => removeNodeFsRoot());

beforeEach(async () => {
  rmSync(realPath(CACHE), { recursive: true, force: true });
  rmSync(realPath(FileSystem.documentDirectory as string), { recursive: true, force: true });
  mkdirSync(realPath(CACHE), { recursive: true });
  stub.__resetHistory();
  mockAppState.currentState = "active";
  mockAppState.listeners.clear();
  mockBackground.refuse = false;
  mockBackground.silent = false;
  mockBackground.seconds = null;
  mockBackground.begins = 0;
  mockBackground.held.clear();
  mockBackground.expiredListeners.clear();
  table.length = 0;
  topics.clear();
  sent.length = 0;
  uploaded.length = 0;
  sealedKeysOf.clear();
  failNextMs = null;
  gate = null;
  forgetAllSendCapsules();
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
  setMediaAccount(ACCOUNT);
  const key = new Uint8Array(randomBytes(32));
  stub.__historyKeys().set(ROOT, Uint8Array.from(key));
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
  flusher = buildFlusher();
  await flusher.start();
  // The composition root's wiring: the unlock releases the rows that waited for the history,
  // and delivery is checked when a row settles and when the last tap's work does.
  offUnlocked = vault.onUnlocked(() =>
    flusher.releaseOnNextPass({ reason: HISTORY_LOCKED_REASON }),
  );
  guard = new OutboxLifecycleGuard(flusher, { backgroundTimeoutMs: WINDOW_MS });
  guard.start();
});

afterEach(async () => {
  clearReopenWork();
  gate = null;
  guard.stop();
  await flusher.stop();
  offUnlocked?.();
  stub.__screen(true);
  stub.__keyguard(false);
  stub.__userPresent();
  await sleep(10);
  unwire?.();
  unregisterOwed?.();
  forgetHistoryVault(ROOT);
  forgetHistoryKeySettleRoot(ROOT);
  stopHistoryKeySettle();
  await erasePresealedUploads(ACCOUNT);
  await eraseOwedOwnCopies(ACCOUNT);
  dropMediaKey(ACCOUNT);
});

/** The keys the vault holds, read through its own state: zeroed and gone, or not. */
const vaultKeys = () => (vault as unknown as { keys: { historyKey: Uint8Array } | null }).keys;

describe("the lock closes at once, and the send started before it goes on", () => {
  /**
   * The tap, then the lock with the app going behind — before the lock event (Home, then the
   * power button) or after it (the power button with the app in front, as iOS orders it).
   */
  function lockWithTheAppBehind(order: "behind-first" | "lock-first"): void {
    if (order === "behind-first") {
      mockAppState.set("inactive");
      mockAppState.set("background");
      lockThePhone();
    } else {
      lockThePhone();
      mockAppState.set("inactive");
      mockAppState.set("background");
    }
  }

  function expectSentBehind(id: string, devices: string[]): void {
    // MUTATION: `openOwn` not answered from the send's capsule — the row waits for the unlock.
    expect(copiesOf(id)).toEqual(devices);
    for (const copy of sent) expect(copy.appState).toBe("background");
    expect(vault.isOpen()).toBe(false);
    expect(table.every(r => r.failed_reason !== HISTORY_LOCKED_REASON)).toBe(true);
  }

  for (const order of ["behind-first", "lock-first"] as const) {
    describe(`the app behind ${order === "behind-first" ? "before" : "after"} the lock event`, () => {
      it("a text to a contact with three devices: closed in the lock's tick, a copy for each", async () => {
        const sending = tap(DM, "hello");
        const keys = vaultKeys()!;
        lockWithTheAppBehind(order);
        // MUTATION: the lock deferred while a send runs — the key stays in memory, screen off.
        expect(vault.isOpen()).toBe(false);
        expect(keys.historyKey.every(b => b === 0)).toBe(true);
        const id = await sending;
        await until(() => copiesOf(id).length === PEER_DEVICES.length);
        expectSentBehind(id, PEER_DEVICES);
      });

      it("three photos", async () => {
        const sending = tap(DM, "photos", [photo(1), photo(2), photo(3)]);
        lockWithTheAppBehind(order);
        expect(vault.isOpen()).toBe(false);
        // MUTATION: the message written from the vault — "not written" with the vault closed.
        const id = await sending;
        await until(() => copiesOf(id).length === PEER_DEVICES.length);
        expect(uploaded).toHaveLength(3);
        expectSentBehind(id, PEER_DEVICES);
      });

      it("a video", async () => {
        const uri = `${CACHE}ImagePicker/v.mp4`;
        put(uri, "video-bytes");
        const sending = tap(DM, "video", [{ uri, type: "video", filename: "v.mp4" }]);
        lockWithTheAppBehind(order);
        const id = await sending;
        await until(() => copiesOf(id).length === PEER_DEVICES.length);
        expect(uploaded).toHaveLength(1);
        expectSentBehind(id, PEER_DEVICES);
      });

      it("a voice note", async () => {
        const recorded = `${CACHE}rec/m.m4a`;
        put(recorded, "a voice memo");
        const memo = await adoptRecordedVoiceMemo(recorded);
        const sending = tap(DM, "", [{ uri: memo, type: "audio", filename: "m.m4a" }]);
        lockWithTheAppBehind(order);
        const id = await sending;
        await until(() => copiesOf(id).length === PEER_DEVICES.length);
        expect(uploaded).toHaveLength(1);
        expectSentBehind(id, PEER_DEVICES);
      });

      it("a private group's message with photos: its upload first, then a copy per member", async () => {
        const sending = tap(PRIVATE_GROUP, "to the group", [photo(4), photo(5)]);
        lockWithTheAppBehind(order);
        const id = await sending;
        await until(() => copiesOf(id).length === MEMBER_DEVICES.length);
        expect(table.map(r => r.op)).toEqual(["attachment.upload", GRP_SEND_OP]);
        expect(uploaded).toHaveLength(2);
        expectSentBehind(id, MEMBER_DEVICES);
      });
    });
  }

  it("the send settled: nothing of it is kept in memory", async () => {
    const sending = tap(DM, "photo", [photo(6)]);
    lockThePhone();
    mockAppState.set("background");
    const id = await sending;
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
    // MUTATION: a capsule not forgotten at its row's settle.
    expect(sendCapsulesHeld()).toBe(0);
  });
});

describe("past the background time: the row waits for the unlock, nothing lost", () => {
  it("the window ends mid-send: what the send kept goes, and the row goes at the opening", async () => {
    let open!: () => void;
    gate = new Promise(r => (open = r));
    const sending = tap(DM, "late");
    lockThePhone();
    mockAppState.set("background");
    const id = await sending;
    await until(() => mockBackground.held.size === 0 && unsettled().length === 1, WINDOW_MS + 500);
    // MUTATION: capsules kept past the background time — the plaintext outlives the process's time.
    expect(sendCapsulesHeld()).toBe(0);
    // The delivery still running meets the closed vault: the row waits for the history.
    open();
    await until(() => rowOf(table[0].outbox_id)?.failed_reason === HISTORY_LOCKED_REASON);
    expect(copiesOf(id)).toEqual([]);
    expect(jest.mocked(logger.error)).not.toHaveBeenCalled();
    gate = null;
    unlockThePhone();
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
  });

  it("the OS's expiry: what the send kept goes at once", async () => {
    gate = new Promise(() => undefined);
    const sending = tap(DM, "expiring");
    lockThePhone();
    mockAppState.set("background");
    await sending;
    await until(() => mockBackground.held.size === 1);
    expect(sendCapsulesHeld()).toBeGreaterThan(0);
    mockBackground.expire([...mockBackground.held][0]);
    expect(sendCapsulesHeld()).toBe(0);
  });

  it("the process restarted with the row still to send: it goes at the next opening", async () => {
    gate = new Promise(() => undefined);
    const id = await tap(DM, "restart");
    // A new process: nothing of the send is in memory, its sealed copy is on its row.
    forgetAllSendCapsules();
    gate = null;
    lockThePhone();
    await until(() => rowOf(table[0].outbox_id)?.failed_reason === HISTORY_LOCKED_REASON);
    // MUTATION: the row written without its sealed copy — nothing to send it from.
    expect(copiesOf(id)).toEqual([]);
    unlockThePhone();
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
  });
});

describe("nothing in flight, or nothing of the user's: the lock closes at once, and starts nothing", () => {
  it("the screen off with nothing in flight", () => {
    lockThePhone();
    expect(vault.isOpen()).toBe(false);
    expect(mockBackground.begins).toBe(0);
  });

  it("an unrelated row waiting for minutes: the lock still closes at once, no round for it", async () => {
    table.push({
      outbox_id: "ob-profile",
      op: "profile.publish",
      idempotency_key: "p",
      payload: "{}",
      status: "PENDING",
      attempts: 3,
      last_attempt_at: null,
      next_attempt_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      failed_reason: "transient",
      conversation_id: null,
      parent_outbox_id: null,
      enqueued_at: new Date().toISOString(),
      synced_at: null,
      terminal: 0,
      order_key: null,
    } as OutboxRow);
    const keys = vaultKeys()!;
    lockThePhone();
    // MUTATION: any count of unsettled rows gating the lock — the key held with the screen off.
    expect(vault.isOpen()).toBe(false);
    expect(keys.historyKey.every(b => b === 0)).toBe(true);
    await sleep(20);
    expect(mockBackground.begins).toBe(0);
  });
});

describe("nothing of the hold is left (sources)", () => {
  const src = (p: string) =>
    require("node:fs").readFileSync(`${__dirname}/../../src/${p}`, "utf8") as string;

  it("the lock event closes every vault, asking nothing", () => {
    const drain = src("infrastructure/db/historyDrain.ts");
    expect(drain).toMatch(/onDeviceLockEvents\(lockDeviceNow,/);
    expect(drain).not.toMatch(/deviceLockDeferred|deviceLockPending/);
  });

  it("no lock round in the guard, no tracking of taps", () => {
    const guardSrc = src("infrastructure/lifecycle/OutboxLifecycleGuard.ts");
    expect(guardSrc).not.toMatch(/holdThroughLock|runLockRound|userSends/);
    for (const hook of [
      "presentation/hooks/useMessages.ts",
      "presentation/hooks/useMessages.sending.ts",
      "features/chats/hooks/useSendWithAttachments.ts",
    ]) {
      expect(src(hook)).not.toMatch(/trackUserSend/);
    }
  });

  it("a send with files keeps its keys for the send, and lets them go when its tap settles", () => {
    const hook = src("features/chats/hooks/useSendWithAttachments.ts");
    expect(hook).toMatch(/sealAttachmentKey\(sealed\.encryptionKey, forSend\);/);
    // MUTATION: released outside the tap's `finally` — a failed send keeps its raw keys.
    expect(hook).toMatch(
      /\} finally \{(?:(?!\} finally \{)[^])*releaseTapCapsules\(heldKeys, written\);\s*\}\s*\},/,
    );
  });
});
