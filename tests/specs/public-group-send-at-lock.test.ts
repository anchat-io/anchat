/**
 * A public group's message sent just before a lock goes out with the vault closed.
 *
 * Every archive message is signed with the account's key, kept under the history key: sealed
 * when the outbox sent it, a message tapped just before the lock met the closed vault and
 * waited for the unlock. A message with no files is now sealed by its tap, before the tap
 * resolves, with the same seal the outbox runs (`sealQueuedSendAtTap`): its first step opens the
 * signing key, its last zeroes it, and the row is written carrying the sealed, signed payload.
 * A sealed row is only ever transmitted (`completeQueuedSend`). A message with files keeps the
 * wait for the unlock. The signing key is never carried past its seal: no capsule holds it.
 *
 * REAL: the use case (`sendTextMessage`), the seal (`sealQueuedSend`), the outbox repository and
 * flusher on SQLite, the DM crypto adapter and the history vault, the opening's armed jobs. The
 * archive crypto is its port, faked as the adapter behaves: its signing key opened from the
 * vault (refused while closed) unless the caller hands one in, which the caller then zeroes.
 */
const mockKept: Array<{ sealed: string; bytes: Uint8Array }> = [];
jest.mock("@/shared/sendCapsules", () => {
  const actual = jest.requireActual("@/shared/sendCapsules");
  return {
    ...actual,
    keepSendCapsule: (sealed: string, bytes: Uint8Array, opts?: unknown) => {
      mockKept.push({ sealed, bytes: Uint8Array.from(bytes) });
      return actual.keepSendCapsule(sealed, bytes, opts);
    },
  };
});

import { randomBytes } from "node:crypto";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { readQueuedSend, sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { HistoryLockedError, HistoryVault, mintInboxKey } from "@/data/crypto/v2/historyVault";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { SealNeedsNetworkError } from "@/infrastructure/crypto/GroupMessageCrypto";
import { inConversationLane } from "@/data/repositories/ConcurrentStateWrite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  DirectMessageCryptoAdapter,
  type DirectMessageCryptoConfig,
} from "@/infrastructure/crypto/DirectMessageCryptoAdapter";
import {
  REOPEN_JOBS,
  clearReopenWork,
  registerReopenJob,
  runArmedReopenJobs,
} from "@/infrastructure/db/historyReopenWork";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { HISTORY_LOCKED_REASON } from "@/infrastructure/sync/outboxWait";
import { RpcError } from "@/infrastructure/sync/types";
import { forgetAllSendCapsules } from "@/shared/sendCapsules";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const GROUP = "group-public";
const SENT_AT = "2026-12-11T10:00:00.000Z";

let f: LocalDbFixture;
let vault: HistoryVault;
let direct: DirectMessageCryptoAdapter;
/** The account's signing key as the history keeps it, and its bytes for the checks. */
let signingSealed: string;
let signingKey: Uint8Array;
/** Each opening of the signing key: was the vault closed then. */
let opens: Array<{ closed: boolean }>;
/** The key each seal signed with, and whether the caller handed it in. */
let seals: Array<{ handed: boolean; key: Uint8Array }>;

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  chain.behind = false;
  chain.fetched = Promise.resolve();
  forgetAllSendCapsules();
  clearReopenWork();
  mockKept.length = 0;
  opens = [];
  seals = [];
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', ?, 't', 't', 'archive')`,
    )
    .run(GROUP, ME);
  const historyKey = new Uint8Array(randomBytes(32));
  const inbox = mintInboxKey(historyKey);
  vault = new HistoryVault("root-pub", inbox.publicKey, inbox.secretSealed, {
    read: async () => historyKey.slice(),
    store: async () => undefined,
    delete: async () => undefined,
  });
  expect(await vault.unlock()).toBe("open");
  signingKey = new Uint8Array(randomBytes(32));
  signingSealed = vault.seal(signingKey);
  direct = new DirectMessageCryptoAdapter(
    async () => ({ history: vault }) as unknown as DirectMessageCryptoConfig,
  );
});

afterEach(async () => {
  clearReopenWork();
  await f.close();
});

/** The group's chain as this device holds it: behind (a fetch needed) until the network answers. */
const chain = {
  behind: false,
  fetched: Promise.resolve(),
  answer: () => undefined as void,
};
function chainBehind(): void {
  chain.behind = true;
  chain.fetched = new Promise<void>(resolve => {
    chain.answer = () => {
      chain.behind = false;
      resolve();
    };
  });
}

/** The archive crypto at its port, as the adapter behaves. */
const group = {
  async sendVersionFor() {
    return GROUP_V2_ENCRYPTION_VERSION;
  },
  async openAccountSigningKey() {
    opens.push({ closed: !vault.isOpen() });
    // The account identity is history: refused while the vault is closed.
    return vault.open(signingSealed, "account identity");
  },
  async encrypt(input: { messageId: string; signingSecretKey?: Uint8Array; localOnly?: boolean }) {
    // The group's chain held here is behind: answered from local state, the adapter refuses;
    // otherwise it fetches the chain, which waits on the network.
    if (chain.behind) {
      if (input.localOnly) throw new SealNeedsNetworkError(GROUP);
      await chain.fetched;
    }
    const handed = input.signingSecretKey !== undefined;
    const key = input.signingSecretKey ?? (await group.openAccountSigningKey());
    try {
      seals.push({ handed, key: Uint8Array.from(key) });
      return {
        payload: `archive-signed-${input.messageId}-${seals.length}`,
        encryptionVersion: GROUP_V2_ENCRYPTION_VERSION,
        localContent: "unused",
        archiveKeyMinted: null,
        distribution: null,
        commit: async () => async () => {},
      };
    } finally {
      if (!handed) key.fill(0);
    }
  },
};

const repos = () => ({
  messageRepo: new MessageRepository(f.db as never),
  receiptRepo: new MessageReceiptRepository(f.db as never),
  outbox: new OutboxRepository(f.db as never, ME),
  attachmentRepo: new AttachmentRepository(f.db as never),
});

function tap(over: Record<string, unknown> = {}) {
  return sendTextMessage(
    {
      conversationId: GROUP,
      conversationType: "GROUP",
      userId: ME,
      text: "to the public group",
      messageId: "m-1",
      sentAt: SENT_AT,
      versionId: "a".repeat(32),
      ...over,
    } as never,
    {
      db: f.db,
      encryption: {} as never,
      directCrypto: direct,
      groupCrypto: group as never,
      ...repos(),
    },
  );
}

function startFlusher() {
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const script: Array<() => unknown> = [];
  const invoke = async (op: string, payload: Record<string, unknown>) => {
    sent.push({ op, payload: { ...payload } });
    const step = script.shift();
    if (step) return step();
    return { server_seq: 5, created_seq: 5, server_timestamp: 1 };
  };
  const { deps } = makeDeps(makeOutbox([]), invoke as never);
  const r = repos();
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox: r.outbox,
      emitter: f.emitter,
      db: f.db,
      messageRepo: r.messageRepo,
      sentCallCount: () => 0,
      sealQueuedSend: (input: never) =>
        sealQueuedSend(input, {
          db: f.db,
          outbox: r.outbox,
          messageRepo: r.messageRepo,
          directCrypto: direct,
          groupCrypto: group as never,
        }),
    } as never,
    { backoffMs: [3_600_000], kickDebounceMs: 1, maxAttempts: 8 },
  );
  // The composition root's job: the rows that met the closed vault, released at the opening.
  registerReopenJob(REOPEN_JOBS.historyWaits, {
    run: () => flusher.releaseOnNextPass({ reason: HISTORY_LOCKED_REASON }),
    stillOpen: () => vault.isOpen(),
  });
  return { flusher, sent, script };
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 4000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};
const createRow = () =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = 'message.create'`).get() as {
    outbox_id: string;
    status: string;
    attempts: number;
    payload: string;
    failed_reason: string | null;
  };
const creates = (sent: Array<{ op: string; payload: Record<string, unknown> }>) =>
  sent.filter(s => s.op === "message.create");
const zero = (b: Uint8Array) => b.every(x => x === 0);

describe("(a) a public group's text at a lock", () => {
  it("is sealed by its tap: the lock comes next, a pass with the vault closed sends it", async () => {
    await tap();
    // Sealed and signed before the tap resolved, the key opened once, with the vault open.
    // MUTATION: the first seal left to the outbox pass — it meets the lock below and waits.
    expect(opens).toEqual([{ closed: false }]);
    expect(readQueuedSend(JSON.parse(createRow().payload))).toBeNull();
    // And zeroed at the end of that seal.
    expect(seals).toHaveLength(1);
    expect(seals[0].handed).toBe(true);

    vault.lock();
    const { flusher, sent } = startFlusher();
    await flusher.start();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    expect(creates(sent)).toHaveLength(1);
    expect(creates(sent)[0].payload.encrypted_content).toBe("archive-signed-m-1-1");
    expect(createRow().failed_reason).not.toBe(HISTORY_LOCKED_REASON);
    expect(opens).toEqual([{ closed: false }]);
  });

  it("the tap's seal zeroes the key it opened", async () => {
    const opened: Uint8Array[] = [];
    const real = group.openAccountSigningKey;
    group.openAccountSigningKey = async () => {
      const k = await real();
      opened.push(k);
      return k;
    };
    try {
      await tap();
    } finally {
      group.openAccountSigningKey = real;
    }
    expect(opened).toHaveLength(1);
    // MUTATION: not zeroed in the seal's `finally` — the key outlives the call.
    expect(zero(opened[0])).toBe(true);
  });
});

describe("(a) the tap's seal is the row's, whatever the outbox does meanwhile", () => {
  it("a pass that reaches the row while its tap seals it waits for that seal, and sends it", async () => {
    // The outbox is running already: the tap's commit kicks it at once.
    const { flusher, sent } = startFlusher();
    await flusher.start();
    await tap();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    // MUTATION: the pass does not wait for the tap's seal — both seal, the key opened twice.
    expect(seals).toHaveLength(1);
    expect(opens).toHaveLength(1);
    expect(creates(sent)).toHaveLength(1);
  });
});

describe("(b) a sealed row is not sealed again", () => {
  it("a retry with the vault closed sends the stored payload and asks for no key", async () => {
    await tap();
    vault.lock();
    const { flusher, sent, script } = startFlusher();
    // The first send's answer is lost: retried.
    script.push(() => {
      throw new RpcError({ code: "SERVER_ERROR", message: "lost", retryable: true });
    });
    await flusher.start();
    await settle(() => createRow().attempts === 1 && createRow().status === "PENDING");
    f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();
    flusher.kick();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    // MUTATION: the retry re-seals — it asks the closed vault for the key and waits.
    expect(creates(sent).map(s => s.payload.encrypted_content)).toEqual([
      "archive-signed-m-1-1",
      "archive-signed-m-1-1",
    ]);
    expect(opens).toHaveLength(1);
    expect(seals).toHaveLength(1);
  });
});

describe("(c) a public group's message with files at a lock", () => {
  it("waits for the unlock, no attempt spent, and goes once at the opening", async () => {
    await tap({
      attachments: [
        {
          attachment_id: "att-1",
          attachment_type: "IMAGE",
          encryption_key: await direct.sealAttachmentKey("ab".repeat(32)),
          mime_type: "image/jpeg",
          local_uri: "file:///own-copy.jpg",
          metadata: { filename: "photo.jpg" },
        },
      ],
    });
    // Not sealed at the tap: sealed by the outbox once its files are stored.
    expect(opens).toEqual([]);
    expect(readQueuedSend(JSON.parse(createRow().payload))).not.toBeNull();
    vault.lock();
    // The upload completed with the vault closed (its keys carried by the send): the create is
    // due, no longer held by its parent.
    f.raw.exec(`DELETE FROM outbox WHERE op = 'attachment.upload'`);
    f.raw.exec(`UPDATE outbox SET parent_outbox_id = NULL WHERE op = 'message.create'`);
    const { flusher, sent } = startFlusher();
    await flusher.start();
    await settle(() => createRow().failed_reason === HISTORY_LOCKED_REASON);
    // MUTATION: the wait counted as a failure — an attempt spent on the lock.
    expect(createRow().attempts).toBe(0);
    expect(createRow().status).toBe("PENDING");
    expect(creates(sent)).toHaveLength(0);
    // The opening runs the armed release.
    expect(await vault.unlock()).toBe("open");
    await runArmedReopenJobs();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    // MUTATION: sent twice — once per release, or once sealed and once again.
    expect(creates(sent)).toHaveLength(1);
  });
});

describe("(d) the signing key is never carried in a capsule", () => {
  it("after a public send no capsule holds the key's bytes", async () => {
    await tap();
    vault.lock();
    const { flusher } = startFlusher();
    await flusher.start();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    // MUTATION: the key carried in a capsule for a later seal.
    const keyHex = Buffer.from(signingKey).toString("hex");
    for (const kept of mockKept) {
      expect(Buffer.from(kept.bytes).toString("hex")).not.toContain(keyHex);
      expect(Buffer.from(kept.bytes).toString("utf8")).not.toContain(keyHex);
    }
  });

  it("a seal of an unsealed row with the vault closed refuses for the lock", async () => {
    // A seal the tap could not make (the vault already closed at the tap).
    vault.lock();
    await tap({ messageId: "m-2" });
    expect(opens).toEqual([{ closed: true }]);
    const r = repos();
    const row = createRow();
    await expect(
      sealQueuedSend(
        { outboxId: row.outbox_id, queued: readQueuedSend(JSON.parse(row.payload))! },
        {
          db: f.db,
          outbox: r.outbox,
          messageRepo: r.messageRepo,
          directCrypto: direct,
          groupCrypto: group as never,
        },
      ),
    ).rejects.toBeInstanceOf(HistoryLockedError);
  });
});

describe("the tap's seal never waits on the network", () => {
  /** Settles when `p` has, or throws after many turns: a tap that waits fails here. */
  async function resolvesWithoutTheNetwork(p: Promise<unknown>): Promise<void> {
    let done = false;
    void p.then(() => (done = true));
    await settle(() => done);
  }

  it("a chain held behind: the tap resolves at once, the outbox seals once the network answers", async () => {
    chainBehind();
    // MUTATION: the tap's seal not local-only — it waits for the chain's fetch, and so does the tap.
    await resolvesWithoutTheNetwork(tap());
    expect(readQueuedSend(JSON.parse(createRow().payload))).not.toBeNull();
    // The key opened for it was zeroed when it gave up; nothing was signed.
    expect(seals).toHaveLength(0);
    const { flusher, sent } = startFlusher();
    await flusher.start();
    chain.answer();
    await settle(() => createRow().status === "SYNCED");
    await flusher.stop();
    expect(creates(sent)).toHaveLength(1);
  });

  it("another seal running in the conversation: the tap does not wait for it", async () => {
    let release!: () => void;
    // The outbox's seal of an earlier message, waiting on the network.
    const busy = inConversationLane(GROUP, () => new Promise<void>(r => (release = r)));
    // MUTATION: the lane waited for — the tap waits on that seal's network read.
    await resolvesWithoutTheNetwork(tap());
    expect(readQueuedSend(JSON.parse(createRow().payload))).not.toBeNull();
    expect(seals).toHaveLength(0);
    release();
    await busy;
  });

  it("the adapter refuses a local-only seal before its chain fetch (source)", () => {
    const src = require("node:fs").readFileSync(
      require("node:path").join(
        __dirname,
        "../../src/infrastructure/crypto/GroupMessageCryptoAdapter.ts",
      ),
      "utf8",
    ) as string;
    const chainFor = src.slice(src.indexOf("private async chainFor("));
    const refusal = chainFor.indexOf("if (opts.localOnly) throw new SealNeedsNetworkError");
    const fetch = chainFor.indexOf("const fetchChain = async");
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(fetch);
    expect(src).toMatch(
      /this\.chainFor\(input\.conversationId, config, \{\s*localOnly: input\.localOnly === true,/,
    );
  });
});
