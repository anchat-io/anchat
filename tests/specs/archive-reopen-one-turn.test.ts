/**
 * An approved member's waiting archive rows are opened off the write lane and
 * written in one turn, as soon as the key is committed.
 *
 * Seen on a phone: four rows of a public group waited 11.4 s for a key
 * the device already held — 10.3 s of it four separate waits for a turn on the
 * FIFO write lane (one transaction per row, each queued again behind the sync
 * stream), and 1.9 s behind the ack, the want and the answer, none of which the
 * reopen needs. Now: every row is opened and sealed outside any transaction,
 * keys and signers read once per call, the writes taken in one turn per
 * `REOPEN_ROWS_PER_TURN` rows, and the reopen runs while the ack is in flight.
 *
 * RULE FOR THIS FILE: every case traces to the design above or to an
 * invariant the reopen already kept (the version condition, the
 * ack only after the commit).
 */
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));
/** Each share envelope's outcome, by the sealed bytes the server served. */
const mockOpen = jest.fn();
jest.mock("@/core/use-cases/messages/decryptDirectMessage", () => ({
  ...jest.requireActual("@/core/use-cases/messages/decryptDirectMessage"),
  openDirectEnvelope: (...args: unknown[]) => mockOpen(...args),
}));
// The sessions an open steps: their own spec. Here only whether one was stepped.
jest.mock("@/data/crypto/v2/sessionBatch", () => ({
  SessionBatch: class {
    private n = 0;
    record() {
      this.n += 1;
    }
    isEmpty() {
      return this.n === 0;
    }
    async commit() {
      return async () => {};
    }
  },
}));

import { receiveArchiveMessage } from "@/core/use-cases/archive/receiveArchiveMessage";
import { encodeArchiveKeyShare } from "@/core/use-cases/archive/answerArchiveWants";
import {
  GroupMessageCryptoAdapter,
  REOPEN_ROWS_PER_TURN,
} from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import {
  encodeBoundBody,
  sealLabelled,
  LABEL_ARCHIVE_KEY_SHARE,
} from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE, requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { archiveKeyId } from "@/data/crypto/v2/archiveKey";
import { ARCHIVE_ENCRYPTION_VERSION } from "@/data/crypto/v2/archiveEnvelope";
import { SEALED_MESSAGE_PREFIX } from "@/data/crypto/v2/secretStore";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { createReadCoalescer } from "@/presentation/hooks/readCoalescer";
import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const mockArchive = receiveArchiveMessage as jest.Mock;

const GROUP = "pub-1";
const VERSION = "0".repeat(32);
const KEY = new Uint8Array(32).fill(1);
const KEY_ID = toBase64(archiveKeyId(KEY));

/** A waiting row's stored bytes: which key and signer the stand-in reader asks for. */
const payloadOf = (id: string, sender: string, keyId = KEY_ID) =>
  JSON.stringify({ type: "archive", v: 7, id, sender, key: keyId });
const sentAtOf = (n: number) => new Date(n * 1000).toISOString();

/** The sender's body, bound to the row it is stored as. */
const bodyFor = (id: string, sender: string, n: number) =>
  encodeBoundBody(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: sender,
      conversationId: GROUP,
      messageId: id,
      versionId: VERSION,
      purpose: "message",
      sentAtMs: n * 1000,
      addressed: [],
      rosterVersions: [],
    },
    { text: `words of ${id}` },
    requireKnownSuite,
  );

let db: TestDb;
let messages: MessageRepository;
let openState: MessageOpenStateRepository;
const rowNumber = new Map<string, number>();

beforeEach(() => {
  db = makeTestDb();
  messages = new MessageRepository(db as never);
  openState = new MessageOpenStateRepository(db as never);
  rowNumber.clear();
  mockArchive.mockReset();
  // The reader's own steps, as `receiveArchiveMessage` takes them: the key by
  // the payload's id, then the signer, then the open.
  mockArchive.mockImplementation(
    async (
      input: { payload: string; conversationId: string },
      deps: {
        keys: { find: (c: string, k: string) => Promise<unknown> };
        signerPublicKey: (u: string) => Promise<Uint8Array | null>;
      },
    ) => {
      const p = JSON.parse(input.payload) as { id: string; sender: string; key: string };
      if (!(await deps.keys.find(input.conversationId, p.key))) {
        return { ok: false, reason: "awaiting-key", keyId: new Uint8Array(32) };
      }
      if (!(await deps.signerPublicKey(p.sender))) {
        return {
          ok: false,
          reason: "unknown-signer",
          senderUserId: p.sender,
          senderDeviceId: `ios-${p.sender}`,
        };
      }
      return {
        ok: true,
        plaintext: bodyFor(p.id, p.sender, rowNumber.get(p.id)!),
        senderUserId: p.sender,
        senderDeviceId: `ios-${p.sender}`,
        suite: CURRENT_SUITE.id,
      };
    },
  );
});
afterEach(() => db.close());

/** Store `n` rows waiting for the archive key, alternating two senders. */
function storeWaiting(n: number, senders = ["x", "y"]): string[] {
  const ids: string[] = [];
  for (let i = 1; i <= n; i++) {
    const id = `m-${String(i).padStart(3, "0")}`;
    const sender = senders[(i - 1) % senders.length];
    rowNumber.set(id, i);
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           encryption_version, sent_at, version_id, server_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        GROUP,
        sender,
        payloadOf(id, sender),
        ARCHIVE_ENCRYPTION_VERSION,
        sentAtOf(i),
        VERSION,
        i,
      );
    ids.push(id);
  }
  return ids;
}

const contentOf = (id: string) =>
  (
    db.raw.prepare(`SELECT encrypted_content FROM messages WHERE message_id = ?`).get(id) as {
      encrypted_content: string;
    }
  ).encrypted_content;
const opened = (ids: string[]) => ids.filter(id => contentOf(id).startsWith("anc3:"));

interface Harness {
  crypto: GroupMessageCryptoAdapter;
  turns: { n: number };
  keyReads: { n: number };
  signerReads: string[];
  invoked: string[];
  order: string[];
}

/**
 * The adapter over the real message and open-state repositories. Its write
 * handle counts turns and refuses crypto while a turn is open; `meanwhile` runs
 * just before a turn is entered (what another writer did while it waited).
 */
function harness(
  opts: {
    signers?: Record<string, boolean>;
    keyHeld?: boolean;
    gauge?: boolean;
    /** Writes of other callers that complete while each turn is waited for. */
    othersAhead?: number;
    meanwhile?: () => void;
    shares?: unknown[];
    ack?: Promise<unknown>;
    /** The row whose seal throws. */
    sealFails?: string;
    /** The row whose write throws inside its turn. */
    writeFails?: string;
    /** How many times the waiting list throws before it answers. */
    listFails?: number;
  } = {},
): Harness {
  const turns = { n: 0 };
  const keyReads = { n: 0 };
  const signerReads: string[] = [];
  const invoked: string[] = [];
  const order: string[] = [];
  const saved = new Set<string>(opts.keyHeld === false ? [] : [KEY_ID]);
  let inTurn = false;
  let completed = 0;
  const handle = {
    runInTransaction: async <T>(fn: (tx: never) => Promise<T>): Promise<T> => {
      opts.meanwhile?.();
      completed += opts.othersAhead ?? 0;
      inTurn = true;
      try {
        return await db.runInTransaction(fn as never);
      } finally {
        inTurn = false;
        turns.n += 1;
        completed += 1;
      }
    },
    ...(opts.gauge === false ? {} : { writeActivity: () => ({ completed, active: inTurn }) }),
  };
  const noCryptoInATurn = (what: string) => {
    if (inTurn) throw new Error(`${what} inside a write turn`);
  };
  let listFails = opts.listFails ?? 0;
  const rows = Object.assign(Object.create(messages) as MessageRepository, {
    replaceContent: (messageId: string, versionId: string, content: string, tx: never) => {
      if (messageId === opts.writeFails) throw new Error(`write of ${messageId} failed`);
      return messages.replaceContent(messageId, versionId, content, tx);
    },
    listAwaitingGroupKey: (c: string, v: number, prefix: string) => {
      if (listFails > 0) {
        listFails -= 1;
        throw new Error("the waiting list could not be read");
      }
      return messages.listAwaitingGroupKey(c, v, prefix);
    },
  });
  const crypto = new GroupMessageCryptoAdapter(
    async () =>
      ({
        ownDeviceRegistration: async () => "registered",
        cryptoModelFor: async () => "archive",
        noteKeysPulledIn: async () => undefined,
        selfUserId: "me",
        selfDeviceId: "ios-me",
        db: handle,
        sessions: {},
        prekeySecrets: { deleteOneTimePrekey: async () => undefined },
        sealKeyBytes: () => "sealed-key",
        openKeyBytes: () => KEY,
        emitter: { emitImmediate: () => undefined },
        senderTrust: { after: () => undefined, request: () => undefined },
        archiveKeys: {
          save: async (row: { key_id: string }) => {
            order.push("commit");
            saved.add(row.key_id);
          },
          missingKeyIds: async () => [],
          listForConversation: async () => [],
          // An own device's key package left nothing here: its own specs.
          eraClaimsFor: async () => [],
          openSettled: async () => false,
          find: async (_c: string, keyId: string) => {
            keyReads.n += 1;
            return saved.has(keyId)
              ? { key_id: keyId, sealed_key: "sealed", group_state_hash: null }
              : null;
          },
        },
        signerPublicKey: async (userId: string) => {
          signerReads.push(userId);
          return (opts.signers ?? { x: true, y: true })[userId] ? new Uint8Array(32) : null;
        },
        messages: rows,
        openState,
        attachments: { upsertFromSync: async () => undefined },
        addressedDevices: { record: async () => undefined },
        direct: {
          sealForSelf: async (text: string) => {
            noCryptoInATurn("sealForSelf");
            if (opts.sealFails && text === `words of ${opts.sealFails}`) {
              throw new Error("the seal failed");
            }
            return `anc3:${text}`;
          },
          sealAttachmentKey: async (hex: string) => {
            noCryptoInATurn("sealAttachmentKey");
            return `anc3:${hex}`;
          },
        },
        queuedHandOvers: async () => [],
        wakeHandOvers: async () => 0,
        rpc: {
          invoke: async (op: string) => {
            invoked.push(op);
            if (op === "archivekey.fetch-shares") {
              return { shares: opts.shares ?? [], next_cursor: null };
            }
            if (op === "archivekey.ack-shares") {
              order.push("ack-sent");
              await opts.ack;
              order.push("ack-answered");
              return {};
            }
            if (op === "archivekey.wants") return { wants: [] };
            return {};
          },
        },
      }) as never,
  );
  // The chain the shares and wants are judged on: its own specs.
  jest
    .spyOn(GroupMessageCryptoAdapter.prototype as never, "chainFor")
    .mockResolvedValue({ kind: "verified", members: [], hashes: [] } as never);
  return { crypto, turns, keyReads, signerReads, invoked, order };
}

/** The reopen alone, as the reconcile calls it. */
async function reopen(h: Harness): Promise<number> {
  const internals = h.crypto as unknown as {
    config: () => Promise<unknown>;
    reopenWaitingArchive: (id: string, c: unknown, now: string) => Promise<number>;
  };
  return internals.reopenWaitingArchive.call(
    h.crypto,
    GROUP,
    await internals.config.call(h.crypto),
    "2026-11-20T10:00:00.000Z",
  );
}

describe("the archive reopen opens off the lane and writes in one turn", () => {
  it("N rows under one key: one write turn, one key read, one signer read per sender", async () => {
    const ids = storeWaiting(4);
    const h = harness();
    expect(await reopen(h)).toBe(4);
    expect(opened(ids)).toEqual(ids);
    // MUTATION: a transaction per row — 4 turns, each queued again behind the sync.
    expect(h.turns.n).toBe(1);
    // MUTATION: no memo — a key read per row (4), a signer read per row (4).
    expect(h.keyReads.n).toBe(1);
    expect(h.signerReads.sort()).toEqual(["x", "y"]);
  });

  it("no crypto runs inside the write turn", async () => {
    const ids = storeWaiting(3);
    // The harness' seal throws while a turn is open.
    // MUTATION: the seal inside the transaction (in the writer or the reopen) — it throws.
    expect(await reopen(harness())).toBe(3);
    expect(opened(ids)).toEqual(ids);
  });

  it("a row whose version moved between the open and the write is not written; the rest are", async () => {
    const ids = storeWaiting(3);
    // An edit lands on m-002 while the reopen waits for its turn.
    const h = harness({
      meanwhile: () => {
        db.raw
          .prepare(`UPDATE messages SET version_id = ?, encrypted_content = ? WHERE message_id = ?`)
          .run("e".repeat(32), "the edit's own bytes", "m-002");
      },
    });
    expect(await reopen(h)).toBe(2);
    expect(opened(ids)).toEqual(["m-001", "m-003"]);
    // MUTATION: replaceContent without the version condition — the edit is overwritten.
    expect(contentOf("m-002")).toBe("the edit's own bytes");
    expect(h.turns.n).toBe(1);
  });

  it("one row's open fails: the rest are written, the failed one noted shut in the same turn", async () => {
    const ids = storeWaiting(4);
    // y's account key is not pinned: y's rows wait for their sender.
    const h = harness({ signers: { x: true, y: false } });
    // MUTATION: a failed row throws and aborts the batch — nothing opens.
    expect(await reopen(h)).toBe(2);
    expect(opened(ids)).toEqual(["m-001", "m-003"]);
    const states = await openState.statesFor(ids);
    expect(states.get("m-002")).toBe("awaiting-sender");
    expect(states.get("m-004")).toBe("awaiting-sender");
    // MUTATION: the verdicts in turns of their own — 3 turns.
    expect(h.turns.n).toBe(1);
  });

  it("a row whose seal throws is that row's outcome: the rest are written", async () => {
    const ids = storeWaiting(4);
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const h = harness({ sealFails: "m-002" });
    // MUTATION: the per-row catch in phase A removed — the call rejects before any write.
    expect(await reopen(h)).toBe(3);
    expect(opened(ids)).toEqual(["m-001", "m-003", "m-004"]);
    // A fault of THIS device is not the sender's refusal:
    // nothing is recorded, so the row is neither drawn "Unable to decrypt" nor
    // dropped from what still waits for a key.
    // MUTATION: `groupOpenState` answering `refused` for `reopen-failed` — a row is here.
    expect(
      db.raw
        .prepare(`SELECT state, reason, detail FROM message_open_state WHERE message_id = ?`)
        .get("m-002"),
    ).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      "archiveCrypto.reopen_row_failed",
      expect.objectContaining({ message: "the seal failed" }),
      { conversationId: GROUP, messageId: "m-002" },
    );
    expect(
      await messages.listConversationsAwaitingGroupKey(
        [ARCHIVE_ENCRYPTION_VERSION],
        SEALED_MESSAGE_PREFIX,
      ),
    ).toEqual([GROUP]);
    // Listed again next pass, and opened then.
    expect(await reopen(harness())).toBe(1);
    expect(opened(ids)).toEqual(ids);
    expect((await openState.statesFor(["m-002"])).get("m-002")).toBeUndefined();
    error.mockRestore();
  });

  it("a row whose write throws is that row's outcome: its chunk and the later ones are written", async () => {
    const ids = storeWaiting(REOPEN_ROWS_PER_TURN + 5);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    const h = harness({ writeFails: "m-003" });
    // MUTATION: the chunk's throw rethrown — m-001..m-025 roll back and the second chunk
    //   is never written.
    expect(await reopen(h)).toBe(ids.length - 1);
    expect(opened(ids)).toEqual(ids.filter(id => id !== "m-003"));
    // This device's write failed: not the message's verdict, nothing recorded,
    // and it is tried again at the next pass.
    // MUTATION: the write failure recorded `refused` — a row is here.
    expect(
      db.raw
        .prepare(`SELECT state, reason FROM message_open_state WHERE message_id = ?`)
        .get("m-003"),
    ).toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      "archiveCrypto.reopen_row_write_failed",
      expect.objectContaining({ message: "write of m-003 failed" }),
      { conversationId: GROUP, messageId: "m-003", reason: "reopen-write-failed" },
    );
    expect(await reopen(harness())).toBe(1);
    expect(opened(ids)).toEqual(ids);
    warn.mockRestore();
    error.mockRestore();
  });

  it("a verdict that stands is not written again, and a key not held writes nothing", async () => {
    storeWaiting(2);
    expect(await reopen(harness({ signers: { x: false, y: false } }))).toBe(0);
    const again = harness({ signers: { x: false, y: false } });
    expect(await reopen(again)).toBe(0);
    // Nothing changed: no turn at all.
    expect(again.turns.n).toBe(0);
    const none = harness({ keyHeld: false });
    expect(await reopen(none)).toBe(0);
    expect(none.turns.n).toBe(0);
  });

  it("chunks: 60 rows take 3 turns of at most 25", async () => {
    expect(REOPEN_ROWS_PER_TURN).toBe(25);
    const ids = storeWaiting(60);
    const h = harness();
    // MUTATION: no bound — one turn of 60.
    expect(await reopen(h)).toBe(60);
    expect(h.turns.n).toBe(3);
    expect(opened(ids)).toHaveLength(60);
  });

  it("the gauge says what was ahead: turns, turns_ahead, and null when there is no gauge", async () => {
    const info = jest.spyOn(logger, "info");
    const lineOf = () =>
      info.mock.calls.find(c => c[0] === "archiveCrypto.reopened")![1] as Record<string, unknown>;
    storeWaiting(30);
    // Three writes of other callers complete while each of its two turns waits.
    await reopen(harness({ othersAhead: 3 }));
    expect(lineOf()).toMatchObject({ found: 30, opened: 30, turns: 2, turns_ahead: 6 });

    db.close();
    db = makeTestDb();
    messages = new MessageRepository(db as never);
    openState = new MessageOpenStateRepository(db as never);
    storeWaiting(2);
    info.mockClear();
    await reopen(harness({ gauge: false, othersAhead: 3 }));
    // MUTATION: `?? 0` — an instrument that was never connected reads as "nothing ahead".
    expect(lineOf().turns_ahead).toBeNull();
    expect(lineOf().turns).toBe(1);
    info.mockRestore();
  });
});

describe("the reopen starts when the key is committed", () => {
  const shareOk = {
    share_id: "s1",
    key_id: KEY_ID,
    sender_user_id: "zoe",
    sealed_share: toBase64(new TextEncoder().encode("ok")),
    created_at: 1,
  };
  beforeEach(() => {
    mockOpen.mockReset();
    mockOpen.mockImplementation(async () => ({
      ok: true,
      plaintext: sealLabelled(LABEL_ARCHIVE_KEY_SHARE, encodeArchiveKeyShare(KEY_ID, KEY, null), 2),
      suite: 2,
      session: { peerUserId: "zoe" },
    }));
  });

  it("the rows are readable while the ack is still in flight, and the ack follows the commit", async () => {
    const ids = storeWaiting(2);
    let answerAck: () => void = () => {};
    const ack = new Promise<void>(r => (answerAck = r));
    const h = harness({ keyHeld: false, shares: [shareOk], ack });
    const run = h.crypto.reconcile(GROUP);
    // Wait (bounded) for the rows to open while the ack has no answer.
    let readable = false;
    for (let i = 0; i < 200 && !readable; i++) {
      await new Promise<void>(r => setImmediate(r));
      readable = opened(ids).length === 2;
    }
    // MUTATION: the reopen after the wants step (or after awaiting the ack) — the
    // rows are shut while the ack is pending.
    expect(readable).toBe(true);
    expect(h.order).toEqual(["commit", "ack-sent"]);
    answerAck();
    expect(await run).toBe(2);
    // MUTATION: the ack started before the commit — "ack-sent" first.
    expect(h.order).toEqual(["commit", "ack-sent", "ack-answered"]);
    // The want lists only what is STILL shut: nothing, so nothing is asked.
    expect(h.invoked).not.toContain("archivekey.want");
  });

  it("the reconcile line says how long from the key held to the rows readable", async () => {
    const info = jest.spyOn(logger, "info");
    storeWaiting(1);
    const h = harness({ keyHeld: false, shares: [shareOk] });
    await h.crypto.reconcile(GROUP);
    const line = info.mock.calls.find(c => c[0] === "archiveCrypto.reconciled")![1] as Record<
      string,
      unknown
    >;
    expect(typeof line.reopen_ms).toBe("number");
    expect(typeof line.ack_ms).toBe("number");
    info.mockRestore();
  });
});

describe("a reopen that fails does not skip the want and the answers", () => {
  it("the wants are still asked and answered, and the failure is thrown after them", async () => {
    storeWaiting(2);
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const h = harness({ listFails: 1 });
    // MUTATION: the call-site catch removed — the reconcile rejects before `archivekey.wants`.
    await expect(h.crypto.reconcile(GROUP)).rejects.toThrow("the waiting list could not be read");
    expect(h.invoked).toContain("archivekey.wants");
    expect(warn).toHaveBeenCalledWith("archiveCrypto.reopen_failed", {
      conversationId: GROUP,
      error: "the waiting list could not be read",
    });
    warn.mockRestore();
  });
});

describe("one turn's emits patch the open chat without a read per row", () => {
  it("25 patches landing during a full read owe it ONE trailing read, not 25", async () => {
    let reads = 0;
    let release: () => void = () => {};
    const held = new Promise<void>(r => (release = r));
    const c = createReadCoalescer(
      async () => {
        reads += 1;
        if (reads === 1) await held;
      },
      () => false,
    );
    const first = c.schedule("mount");
    for (let i = 0; i < 25; i++) c.patchLanded();
    release();
    await first;
    expect(reads).toBe(2);
  });
});
