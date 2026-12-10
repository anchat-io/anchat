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
  forgetAllRawAttachmentKeys,
  forgetRawAttachmentKeys,
  rawAttachmentKeyOf,
  rememberRawAttachmentKey,
} from "@/shared/sendAttachmentKeys";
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
import {
  historyHeldThroughLock,
  holdHistoryOpen,
  holdHistoryThroughLock,
  onHistoryHeld,
} from "@/infrastructure/db/historyBackgroundHold";
import { historyClosed } from "@/infrastructure/db/historyClosed";
import {
  forgetHistoryKeySettleRoot,
  stopHistoryKeySettle,
} from "@/infrastructure/keychain/historyKeySettle";
import {
  OutboxLifecycleGuard,
  BACKGROUND_EXPIRY_MARGIN_MS,
} from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import {
  onUserSendsPrepared,
  resetUserSends,
  trackUserSend,
  userSendsDelivered,
  userSendsInFlight,
  userSendsPreparing,
} from "@/infrastructure/lifecycle/userSends";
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
  __historyKeys: () => Map<string, string>;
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
let offPrepared: (() => void) | null = null;
let offSettled: (() => void) | null = null;
let guard: OutboxLifecycleGuard;
let flusher: OutboxFlusher;

/** The composition root's rule: delivered when no row is left to send (`CompositionRoot.ts`). */
function checkSendsDelivered(): void {
  if (unsettled().length === 0 && !userSendsPreparing()) userSendsDelivered();
}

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
        msUntilNextRetry: async () => {
          const now = Date.now();
          const next = table
            .filter(r => r.status === "PENDING" && r.next_attempt_at)
            .map(r => Date.parse(r.next_attempt_at!) - now)
            .filter(ms => ms > 0);
          return next.length > 0 ? Math.min(...next) : null;
        },
        findById: async (id: string) => rowOf(id) ?? null,
        findByIdIn: async (id: string) => rowOf(id) ?? null,
      },
      // The delivery plane: a DM is sealed for each of the peer's devices, a private group's
      // message for each member's, each from the message's own copy, opened from the history.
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
              vault.openText(payload.self_sealed, "kept delivery");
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
 * tracked before anything is awaited; each file sealed, its key sealed for its descriptor and
 * held raw; the message written by the real use case, which opens those keys again.
 */
function tap(conversationId: string, text: string, files: File[] = []): Promise<string> {
  const claimed = claimPresealedUploads(
    ACCOUNT,
    files.filter(f => f.type === "audio").map(f => f.uri),
  );
  const held: string[] = [];
  return trackUserSend(
    (async () => {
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
          const key = await adapter.sealAttachmentKey(sealed.encryptionKey);
          rememberRawAttachmentKey(key, sealed.encryptionKey);
          held.push(key);
          let thumb: string | undefined;
          if (sealed.thumbnailEncryptionKey) {
            thumb = await adapter.sealAttachmentKey(sealed.thumbnailEncryptionKey);
            rememberRawAttachmentKey(thumb, sealed.thumbnailEncryptionKey);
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
        return messageId;
      } finally {
        forgetRawAttachmentKeys(held);
      }
    })(),
  );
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
  resetUserSends();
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
  flusher = buildFlusher();
  await flusher.start();
  // The composition root's wiring: the unlock releases the rows that waited for the history,
  // and delivery is checked when a row settles and when the last tap's work does.
  offUnlocked = vault.onUnlocked(() =>
    flusher.releaseOnNextPass({ reason: HISTORY_LOCKED_REASON }),
  );
  offSettled = (() => {
    const set = topics.get("outbox_settled") ?? new Set();
    set.add(checkSendsDelivered);
    topics.set("outbox_settled", set);
    return () => set.delete(checkSendsDelivered);
  })();
  offPrepared = onUserSendsPrepared(checkSendsDelivered);
  guard = new OutboxLifecycleGuard(flusher, { backgroundTimeoutMs: WINDOW_MS });
  guard.start();
});

afterEach(async () => {
  clearReopenWork();
  gate = null;
  guard.stop();
  await flusher.stop();
  offUnlocked?.();
  offSettled?.();
  offPrepared?.();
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

describe("the phone locked in the tick of the tap: the send reaches every recipient before any unlock", () => {
  /**
   * The tap, then the lock with the app going behind — before the lock event (Home, then the
   * power button) or after it (the power button with the app in front, as iOS orders it).
   */
  async function sendThenLock(
    sending: Promise<string>,
    order: "behind-first" | "lock-first",
  ): Promise<string> {
    if (order === "behind-first") {
      mockAppState.set("inactive");
      mockAppState.set("background");
      lockThePhone();
    } else {
      lockThePhone();
      mockAppState.set("inactive");
      mockAppState.set("background");
    }
    // Held for the send: the vault is open while it runs.
    expect(vault.isOpen()).toBe(true);
    const id = await sending;
    await until(() => !vault.isOpen());
    return id;
  }

  function expectSentBehindThenClosed(id: string, devices: string[]): void {
    // MUTATION: the lock closed the vault at once — the row waits for the unlock (a text), or the
    // message is never written (files).
    expect(copiesOf(id)).toEqual(devices);
    for (const copy of sent) {
      expect(copy.appState).toBe("background");
      expect(copy.backgroundTime).toBe(true);
    }
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.device_lock_held")).toBe(1);
    expect(said("atrest.device_locked")).toBe(1);
    // Delivered: the next lock holds nothing.
    expect(userSendsInFlight()).toBe(false);
  }

  for (const order of ["behind-first", "lock-first"] as const) {
    describe(`the app behind ${order === "behind-first" ? "before" : "after"} the lock event`, () => {
      it("a text to a contact with three devices: a copy for each", async () => {
        const id = await sendThenLock(tap(DM, "hello"), order);
        expectSentBehindThenClosed(id, PEER_DEVICES);
      });

      it("three photos", async () => {
        const id = await sendThenLock(tap(DM, "photos", [photo(1), photo(2), photo(3)]), order);
        expect(uploaded).toHaveLength(3);
        expectSentBehindThenClosed(id, PEER_DEVICES);
      });

      it("a video", async () => {
        const uri = `${CACHE}ImagePicker/v.mp4`;
        put(uri, "video-bytes");
        const id = await sendThenLock(
          tap(DM, "video", [{ uri, type: "video", filename: "v.mp4" }]),
          order,
        );
        expect(uploaded).toHaveLength(1);
        expectSentBehindThenClosed(id, PEER_DEVICES);
      });

      it("a voice note", async () => {
        const recorded = `${CACHE}rec/m.m4a`;
        put(recorded, "a voice memo");
        const memo = await adoptRecordedVoiceMemo(recorded);
        const id = await sendThenLock(
          tap(DM, "", [{ uri: memo, type: "audio", filename: "m.m4a" }]),
          order,
        );
        expect(uploaded).toHaveLength(1);
        expectSentBehindThenClosed(id, PEER_DEVICES);
      });

      it("a private group's message with photos: its upload first, then a copy per member", async () => {
        const id = await sendThenLock(
          tap(PRIVATE_GROUP, "to the group", [photo(4), photo(5)]),
          order,
        );
        expect(table.map(r => r.op)).toEqual(["attachment.upload", GRP_SEND_OP]);
        expect(uploaded).toHaveLength(2);
        expectSentBehindThenClosed(id, MEMBER_DEVICES);
      });
    });
  }
});

describe("delivered means nothing left to send, not nothing due", () => {
  it("a send that fails for a moment at the lock is sent again within the time held", async () => {
    // The message is written; its first try fails, and it is due again in 300ms.
    failNextMs = 300;
    const sending = tap(DM, "flaky");
    lockThePhone();
    mockAppState.set("background");
    await until(() => !vault.isOpen());
    // MUTATION: no recheck — the round ends at "nothing due", the vault closes with the row
    // still owed, and it waits for the unlock.
    expect(copiesOf(await sending)).toEqual(PEER_DEVICES);
    expect(userSendsInFlight()).toBe(false);
  });

  it("a row backing off past the window is not waited for, and is still owed at the next lock", async () => {
    failNextMs = 60_000;
    const id = await tap(DM, "later");
    // Written in front a moment before the lock; its first try fails and it backs off a minute.
    await until(() => rowOf(table[0].outbox_id)?.failed_reason === "transient");
    const started = Date.now();
    lockThePhone();
    await until(() => !vault.isOpen());
    // Not held to the window for a row that cannot go in it.
    expect(Date.now() - started).toBeLessThan(WINDOW_MS);
    expect(copiesOf(id)).toEqual([]);
    // MUTATION: drained taken for delivered — the next lock holds nothing for the row still owed.
    expect(userSendsInFlight()).toBe(true);
    unlockThePhone();
    await until(() => vault.isOpen());
    lockThePhone();
    expect(said("atrest.device_lock_held")).toBe(2);
  });

  it("a stopped outbox's answer is not a delivery", async () => {
    gate = new Promise(() => undefined);
    await tap(DM, "stopped");
    await flusher.stop();
    lockThePhone();
    await until(() => !vault.isOpen());
    // MUTATION: a stopped drain's "drained" taken for delivered.
    expect(userSendsInFlight()).toBe(true);
  });

  it("the last tap settling after its rows went says delivered", async () => {
    let release!: () => void;
    const slow = trackUserSend(new Promise<void>(r => (release = r)));
    const id = await tap(DM, "first");
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
    // Its row settled while another tap still ran: not delivered yet.
    expect(userSendsInFlight()).toBe(true);
    release();
    await slow;
    await sleep(5);
    // MUTATION: no check at the last settle — the next lock holds for rows long gone.
    expect(userSendsInFlight()).toBe(false);
  });
});

describe("one lock, one round: the unlock ends it", () => {
  it("unlocked during the round, then locked again: a fresh window, and the first round's time given back", async () => {
    gate = new Promise(() => undefined);
    await tap(DM, "stuck");
    lockThePhone();
    await sleep(20);
    expect(mockBackground.held.size).toBe(1);
    unlockThePhone();
    await until(() => vault.isOpen());
    // MUTATION: the round runs on past the unlock — its hold and its time with it.
    expect(historyHeldThroughLock()).toBe(false);
    await until(() => mockBackground.held.size === 0, 100);
    gate = null;
    const id = await tap(DM, "again");
    lockThePhone();
    // A round of its own, with its own time and window.
    expect(said("atrest.device_lock_held")).toBe(2);
    await until(() => mockBackground.begins === 2, 100);
    await until(() => !vault.isOpen());
    expect(copiesOf(id)).toEqual(PEER_DEVICES);
  });

  it("a round whose hold was let go holds no later lock", async () => {
    gate = new Promise(() => undefined);
    await tap(DM, "expiring");
    lockThePhone();
    await sleep(20);
    mockBackground.expire("bg-1");
    await until(() => !vault.isOpen());
    // The round still waits on its drain; its hold is gone.
    // MUTATION: true while the round runs — a lock heard then is never carried out.
    expect(guard.holdThroughLock()).toBe(false);
  });

  it("the guard stopped mid-round: the hold goes and the lock is carried out", async () => {
    gate = new Promise(() => undefined);
    await tap(DM, "teardown");
    lockThePhone();
    await sleep(20);
    expect(vault.isOpen()).toBe(true);
    // MUTATION: stop leaves the round — the vault stays open through the lock.
    guard.stop();
    expect(vault.isOpen()).toBe(false);
    // And the sends it waited for are not the next account's.
    expect(userSendsInFlight()).toBe(false);
  });
});

describe("bounded, and nothing held without a send", () => {
  it("the screen off with nothing in flight closes at once", () => {
    lockThePhone();
    expect(vault.isOpen()).toBe(false);
    expect(said("atrest.device_lock_held")).toBe(0);
  });

  it("a send already delivered holds nothing at the next lock", async () => {
    const id = await tap(DM, "earlier");
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
    expect(userSendsInFlight()).toBe(false);
    lockThePhone();
    expect(vault.isOpen()).toBe(false);
  });

  it("the bound hit mid-send: the vault closes, the row waits with no error, and goes after the unlock", async () => {
    let open!: () => void;
    gate = new Promise(r => (open = r));
    const id = await tap(DM, "late");
    lockThePhone();
    mockAppState.set("background");
    await sleep(WINDOW_MS - 300);
    expect(vault.isOpen()).toBe(true);
    // The hold never outlives its bound.
    await until(() => !vault.isOpen(), 600);
    // The delivery still running meets the closed vault: the row waits for the history.
    open();
    await until(() => rowOf(table[0].outbox_id)?.failed_reason === HISTORY_LOCKED_REASON);
    expect(copiesOf(id)).toEqual([]);
    expect(jest.mocked(logger.error)).not.toHaveBeenCalled();
    unlockThePhone();
    await until(() => copiesOf(id).length === PEER_DEVICES.length);
  });

  it("the OS's answer never comes: the hold still ends at its bound", async () => {
    mockBackground.silent = true;
    await tap(DM, "silent");
    lockThePhone();
    expect(vault.isOpen()).toBe(true);
    // MUTATION: the bound armed after the OS answers — the vault stays open through the lock.
    await until(() => !vault.isOpen(), WINDOW_MS + 500);
  });

  it("a send whose preparation outlives the bound is still written: its keys are its own", async () => {
    const uri = `${CACHE}ImagePicker/slow.jpg`;
    put(uri, "slow photo");
    let release!: () => void;
    const slowGate = new Promise<void>(r => (release = r));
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
          await slowGate;
          // The vault closed meanwhile: the message is written from the held key.
          // MUTATION: the key opened from the history — HISTORY_LOCKED, "not written".
          expect(await adapter.openAttachmentKey(sealedKey)).toBe(sealed.encryptionKey);
        } finally {
          forgetRawAttachmentKeys([sealedKey]);
        }
      })(),
    );
    await sleep(20);
    lockThePhone();
    await until(() => !vault.isOpen(), WINDOW_MS + 500);
    release();
    await expect(sending).resolves.toBeUndefined();
  });

  it("iOS: the hold ends a margin before the deadline", async () => {
    mockBackground.seconds = 4;
    gate = new Promise(() => undefined);
    await tap(DM, "ios");
    lockThePhone();
    const started = Date.now();
    await until(() => !vault.isOpen(), 3_000);
    const held = Date.now() - started;
    expect(held).toBeGreaterThanOrEqual(4_000 - BACKGROUND_EXPIRY_MARGIN_MS - 50);
    expect(held).toBeLessThan(4_000 - BACKGROUND_EXPIRY_MARGIN_MS + 300);
  });

  it("the OS's expiry ends the hold at once", async () => {
    gate = new Promise(() => undefined);
    await tap(DM, "expiring");
    lockThePhone();
    await sleep(20);
    expect(vault.isOpen()).toBe(true);
    mockBackground.expire("bg-1");
    expect(vault.isOpen()).toBe(false);
  });

  it("no background time from the OS: nothing is held, the vault closes", async () => {
    mockBackground.refuse = true;
    gate = new Promise(() => undefined);
    await tap(DM, "no time");
    lockThePhone();
    await until(() => !vault.isOpen(), 200);
  });
});

describe("the hold's own bookkeeping", () => {
  it("a lock hold is the hold it took, whatever another taken in its opening", () => {
    const inner: (() => void)[] = [];
    // The first hold taken behind opens the vault; a listener that takes a hold of its own then.
    const off = onHistoryHeld(() => inner.push(holdHistoryOpen("opening")));
    const release = holdHistoryThroughLock("sends-at-lock");
    off();
    inner.forEach(r => r());
    // MUTATION: the lock hold found as the last hold added — the opening's, let go just now.
    expect(historyHeldThroughLock()).toBe(true);
    release();
    expect(historyHeldThroughLock()).toBe(false);
  });

  it("a tap forgotten (the stack went) counts no more when it settles", async () => {
    let release!: () => void;
    const work = trackUserSend(new Promise<void>(r => (release = r)));
    resetUserSends();
    expect(userSendsInFlight()).toBe(false);
    release();
    await work;
    expect(userSendsInFlight()).toBe(false);
  });

  it("every raw key held goes at a teardown", () => {
    rememberRawAttachmentKey("sealed-a", "raw-a");
    forgetAllRawAttachmentKeys();
    expect(rawAttachmentKeyOf("sealed-a")).toBeUndefined();
  });
});

describe("every send the user starts is tracked from its tap (sources: hooks no renderer runs here)", () => {
  const src = (p: string) =>
    require("node:fs").readFileSync(`${__dirname}/../../src/${p}`, "utf8") as string;
  /** The body of `const name = useCallback(` up to the next one at its indent. */
  const callback = (file: string, name: string) => {
    const at = file.indexOf(`const ${name} = useCallback(`);
    expect(at).toBeGreaterThan(-1);
    const rest = file.slice(at + 1);
    const end = rest.search(/\n {2}const \w+ = /);
    return end === -1 ? rest : rest.slice(0, end);
  };
  /** Nothing is awaited in `body` before `call`: the tap's work is tracked in its own tick. */
  const nothingAwaitedBefore = (body: string, call: string, otherBranch?: string) => {
    const at = body.indexOf(call);
    expect(at).toBeGreaterThan(-1);
    // The other branch's own call is not a wait before this one.
    const before = otherBranch ? body.slice(0, at).replace(otherBranch, "") : body.slice(0, at);
    // MUTATION: an await before the call — a lock in that wait finds no send in flight.
    expect(before).not.toMatch(/\bawait\b/);
  };

  it("the chat screen hands the tap on before it waits for anything", () => {
    const screen = src("features/chats/screens/ChatScreen.tsx");
    const text = callback(screen, "handleSendMessage");
    nothingAwaitedBefore(text, "await sendMessage(");
    nothingAwaitedBefore(text, "await sendMessageWithAttachment(", "await sendMessage(");
    nothingAwaitedBefore(
      callback(screen, "handleSendMultipleAttachments"),
      "await sendMultipleAttachments(",
    );
  });

  it("the chat flow too", () => {
    nothingAwaitedBefore(
      callback(src("features/chats/hooks/useChatFlow.ts"), "sendMessage"),
      "await sendOrchestratorMessage(",
    );
  });

  it("a text send", () => {
    const hook = src("presentation/hooks/useMessages.ts");
    expect(hook).toMatch(
      /const sendMessage = useCallback\(\s*(\/\/[^\n]*\n\s*)*\(content: string, options\?: SendMessageOptions\): Promise<Message \| undefined> =>\s*trackUserSend\(/,
    );
  });

  it("a send with files, its keys held raw for the message it writes and forgotten when it settles", () => {
    const hook = src("features/chats/hooks/useSendWithAttachments.ts");
    nothingAwaitedBefore(callback(hook, "sendMessageWithAttachment"), "await sendItems(");
    nothingAwaitedBefore(callback(hook, "sendMultipleAttachments"), "await sendItems(");
    const items = callback(hook, "sendItems");
    nothingAwaitedBefore(items, "return trackUserSend(");
    expect(hook).toMatch(/rememberRawAttachmentKey\(sealedKey, sealed\.encryptionKey\);/);
    // The last statement of the `finally` that closes the tracked work.
    // MUTATION: forgotten outside it — a failed send keeps its raw keys.
    expect(items).toMatch(
      /\} finally \{(?:(?!\} finally \{)[^])*forgetRawAttachmentKeys\(heldKeys\);\s*\}\s*\}\)\(\),\s*\);/,
    );
  });

  it("a payment's note", () => {
    expect(src("presentation/hooks/useMessages.sending.ts")).toMatch(
      /\): Promise<string> \{\s*(\/\/[^\n]*\n\s*)*return trackUserSend\(writeDirectTextMessage\(/,
    );
  });

  it("delivered once the outbox has no row left to send, checked at each settle and the last tap's", () => {
    const root = src("infrastructure/CompositionRoot.ts");
    expect(root).toMatch(
      /const checkSendsDelivered = \(\): void => \{\s*outboxRepo\.countUnsettled\(\)\.then\(\s*unsettled => \{\s*if \(unsettled === 0 && !userSendsPreparing\(\)\) userSendsDelivered\(\);/,
    );
    expect(root).toMatch(/emitter\.on\(OUTBOX_SETTLED_TOPIC, checkSendsDelivered\)/);
    expect(root).toMatch(/onUserSendsPrepared\(checkSendsDelivered\)/);
  });

  it("a teardown forgets the sends in memory before anything in it waits", () => {
    const teardown = src("features/settings/services/accountTeardown.ts");
    expect(teardown).toMatch(
      /function forgetSendsInMemory\(\): void \{\s*forgetAllRawAttachmentKeys\(\);\s*resetUserSends\(\);\s*\}/,
    );
    expect(teardown).toMatch(
      /async function eraseWaitingForTheVault\(userId: string\): Promise<void> \{\s*(\/\/[^\n]*\n\s*)*forgetSendsInMemory\(\);/,
    );
    expect(teardown).toMatch(
      /const \{ userId, lockWallet, navigate, onStatus, silent, beforeErase \} = opts;\s*forgetSendsInMemory\(\);/,
    );
  });
});
