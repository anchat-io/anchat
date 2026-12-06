/**
 * An edit is written at the tap and sealed when the outbox sends it — on real SQLite, through the production use case, seal,
 * flusher and repositories.
 *
 * The defect: `editMessage` sealed for the recipients at its tap (a direct
 * fan-out, a group's sender chain), which needs the network — so an edit made
 * offline, or on a socket the gateway closed, failed where it was typed. A send
 * had already stopped doing that. The crypto is faked at its port, as in
 * queued-send.test.ts; what is real is everything that decides what the user
 * sees and what the server is sent: the transaction, the outbox row and its
 * order, the flusher, the seal and its commit, the row's version state.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 *
 * A DIRECT edit is a `dm.edit` deposit now (planned and sealed per
 * device by the deposit scheduler, `editDm.ts`), so the queued `message.edit`
 * and its seal are a group's alone. Every case here runs in a group; what a
 * DIRECT tap queues is held in queued-send.test.ts.
 */
import { editMessage } from "@/core/use-cases/messages/editMessage";
import { readQueuedEdit, sealQueuedSend } from "@/core/use-cases/messages/queuedSend";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageAddressedDeviceRepository } from "@/data/repositories/RetryRecordRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import { STALE_WRITE } from "@/infrastructure/sync/outboxVersion";
import { RpcError } from "@/infrastructure/sync/types";
import { GroupStateUnsendableError } from "@/infrastructure/crypto/GroupMessageCrypto";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { editFailureNote, editParkedNote } from "@/shared/errorMessages";
import { EDIT_REFUSED, editLabelOf } from "@/shared/editState";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "me";
const GROUP = "group-1";
const SENT_AT = "2026-10-28T10:00:00.000Z";
const V0 = "0".repeat(32);
const NEVER_RETRY_MS = 3_600_000;

let f: LocalDbFixture;

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  for (const [id, type] of [[GROUP, "GROUP"]]) {
    f.raw
      .prepare(
        // A group's server edit is a PUBLIC group's; a private one's is `grp.edit`.
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, type, ME, type === "GROUP" ? "archive" : "sender-keys");
  }
  // Stands for the ratchet / chain state a seal advances: written only by a commit.
  f.raw.exec(`CREATE TABLE session_marks (n INTEGER)`);
});
afterEach(async () => {
  await f.close();
});

// ── The crypto ports, scripted ──────────────────────────────────────────────

const selfSeal = (text: string) =>
  `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;

type Step = () => Promise<unknown> | unknown;

/** The own-copy half of the direct port: what an edit's tap and seal read, in any conversation. */
function directPort() {
  const port = {
    async sealForSelf(text: string) {
      return selfSeal(text);
    },
    async openOwn(sealed: string) {
      return JSON.parse(Buffer.from(sealed.slice("self:".length), "base64").toString());
    },
  };
  return { port };
}

function groupPort(
  opts: { version?: number; sealsAs?: number; steps?: Step[]; commitFails?: boolean } = {},
) {
  const calls = { encrypt: [] as Array<Record<string, unknown>>, commits: 0 };
  const steps = opts.steps ?? [];
  let n = 0;
  const port = {
    async sendVersionFor() {
      return opts.version ?? GROUP_V2_ENCRYPTION_VERSION;
    },
    async encrypt(input: Record<string, unknown>) {
      calls.encrypt.push(input);
      const step = steps[Math.min(n++, steps.length - 1)];
      if (step) await step();
      return {
        payload: `group-cipher-${calls.encrypt.length}`,
        encryptionVersion: opts.sealsAs ?? opts.version ?? GROUP_V2_ENCRYPTION_VERSION,
        localContent: "unused",
        archiveKeyMinted: null,
        distribution: null,
        // The sender chain this edit stepped: it lands with the payload or not at all.
        commit: async (tx: { execute: (sql: string) => Promise<unknown> }) => {
          calls.commits += 1;
          await tx.execute(`INSERT INTO session_marks (n) VALUES (1)`);
          // The commit's last write failing: nothing of the seal may remain.
          if (opts.commitFails) throw new Error("the chain state could not be written");
          return async () => {};
        },
      };
    },
  };
  return { port, calls };
}

/** The two ports an edit's tap and seal reach. */
function ports(opts: Parameters<typeof groupPort>[0] = {}) {
  return { direct: directPort(), group: groupPort(opts) };
}

// ── The message, the tap, the flusher ───────────────────────────────────────

/**
 * A message of ours the server holds at version V0 (seq 5): what is edited. Stamped for the
 * sender-key reader, it names the log rev it was sealed at, as every such row this device
 * sent or received does (an edit of one that names none is not offered, `canEditMessage`).
 */
function landedMessage(id = "m-1", conversationId = GROUP): void {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
         encryption_version, sent_at, is_edited, client_status, server_seq, created_seq,
         server_timestamp, version_id, log_rev)
       VALUES (?, ?, ?, ?, 'TEXT', ?, ?, 0, 'SENT', 5, 5, 1, ?, 1)`,
    )
    .run(id, conversationId, ME, selfSeal("original"), GROUP_V2_ENCRYPTION_VERSION, SENT_AT, V0);
}

let clock = 0;
function edit(
  text: string,
  ports: { direct: ReturnType<typeof directPort>; group: ReturnType<typeof groupPort> },
  over: { messageId?: string } = {},
) {
  clock += 1;
  return editMessage(
    {
      messageId: over.messageId ?? "m-1",
      newText: text,
      userId: ME,
      conversationType: "GROUP",
    },
    {
      db: f.db,
      directCrypto: ports.direct.port as never,
      groupCrypto: ports.group.port as never,
      messageRepo: new MessageRepository(f.db as never),
      outbox: new OutboxRepository(f.db as never, ME),
      now: () => new Date(Date.parse("2026-10-28T10:05:00.000Z") + clock * 1000),
    },
  );
}

function startFlusher(
  ports: { direct: ReturnType<typeof directPort>; group: ReturnType<typeof groupPort> },
  opts: { maxAttempts?: number } = {},
) {
  const sent: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const script: Array<() => unknown> = [];
  const converged: unknown[] = [];
  let seq = 10;
  const invoke = async (op: string, payload: Record<string, unknown>) => {
    sent.push({ op, payload: { ...payload } });
    const step = script.shift();
    if (step) return step();
    return { server_seq: ++seq, message_id: payload.message_id };
  };
  const { deps } = makeDeps(makeOutbox([]), invoke as never);
  const messageRepo = new MessageRepository(f.db as never);
  const outbox = new OutboxRepository(f.db as never, ME);
  const addressed = new MessageAddressedDeviceRepository(f.db as never);
  const live = {
    ...deps,
    outbox,
    emitter: f.emitter,
    db: f.db,
    messageRepo,
    sealQueuedSend: (input: never) =>
      sealQueuedSend(input, {
        db: f.db,
        outbox,
        messageRepo,
        directCrypto: ports.direct.port as never,
        groupCrypto: ports.group.port as never,
        addressedDevices: addressed,
      }),
    convergeStaleWrite: async (refusal: unknown) => {
      converged.push(refusal);
    },
  };
  const flusher = OutboxFlusher.create(live as never, {
    backoffMs: [NEVER_RETRY_MS],
    kickDebounceMs: 1,
    maxAttempts: opts.maxAttempts ?? 8,
  });
  return { flusher, sent, script, converged };
}

const settle = async (cond: () => boolean) => {
  for (let i = 0; i < 4000 && !cond(); i++) await new Promise(r => setImmediate(r));
  if (!cond()) throw new Error("condition not reached");
};

type OutboxRow = {
  outbox_id: string;
  status: string;
  attempts: number;
  terminal: number;
  payload: string;
  parent_outbox_id: string | null;
  order_key: string | null;
};
const editRows = () =>
  f.raw
    .prepare(`SELECT * FROM outbox WHERE op = 'message.edit' ORDER BY rowid`)
    .all() as OutboxRow[];
type MessageView = {
  encrypted_content: string;
  version_id: string;
  is_edited: number;
  client_status: string;
  edit_state: string | null;
  edit_failed_reason: string | null;
  held_content: string | null;
  held_version_id: string | null;
  server_seq: number;
};
const messageRow = (id = "m-1") =>
  f.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(id) as MessageView;
const marks = () =>
  (f.raw.prepare(`SELECT COUNT(*) AS n FROM session_marks`).get() as { n: number }).n;
const networkBack = () => f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL`).run();
const transient = () => {
  throw new RpcError({ code: "SERVER_ERROR", message: "gateway fault", retryable: true });
};

// ── The tap ─────────────────────────────────────────────────────────────────

describe("an edit made offline is kept, shown, and pending", () => {
  it("writes the new text and a queued edit without stepping the chain", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("fixed typo", p);

    // MUTATION: the seal put back at the tap — offline, the edit fails there.
    expect(p.group.calls.encrypt).toHaveLength(0);
    const row = messageRow();
    // The row shows the new text, sealed for this device, the EDIT pending; the
    // message itself stays delivered (its create's state).
    expect(row).toMatchObject({
      encrypted_content: selfSeal("fixed typo"),
      version_id: versionId,
      is_edited: 1,
      client_status: "SENT",
      edit_state: "PENDING",
      // The version the server holds, kept for a refusal to put back.
      held_content: selfSeal("original"),
      held_version_id: V0,
    });
    expect(editLabelOf(row as never)).toBe("edited · pending");

    const [job] = editRows();
    expect(job.status).toBe("PENDING");
    const queued = readQueuedEdit(JSON.parse(job.payload))!;
    expect(queued.purpose).toBe("edit");
    expect(queued.seal).toMatchObject({
      kind: "group",
      recipient_user_id: null,
      version_id: versionId,
      self_sealed: selfSeal("fixed typo"),
    });
    expect(queued.wire).toMatchObject({ edit_nonce: versionId, message_id: "m-1" });
    // No ciphertext, and no plaintext, in the outbox.
    expect(JSON.parse(job.payload).encrypted_content).toBeUndefined();
    expect(job.payload).not.toContain("fixed typo");
  });

  it("a newer edit shows over an unsent older one at once, and keeps the server's version", async () => {
    landedMessage();
    const p = ports();
    await edit("first", p);
    const { versionId: second } = await edit("second", p);
    // MUTATION: `held_*` taken from the row shown — the first edit, which the
    // server never had, would be what a refusal puts back.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("second"),
      version_id: second,
      held_content: selfSeal("original"),
      held_version_id: V0,
    });
    expect(editRows()).toHaveLength(2);
  });
});

// ── The seal, at send ───────────────────────────────────────────────────────

describe("the flusher seals the edit when it sends it", () => {
  it("seals once, for the purpose and version of the edit, and a retry resends the same bytes", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("fixed typo", p);
    const run = startFlusher(p);
    run.script.push(transient); // the answer to the first send is lost
    await run.flusher.start();
    await settle(() => editRows()[0].attempts === 1);
    expect(p.group.calls.encrypt).toHaveLength(1);
    expect(p.group.calls.encrypt[0]).toMatchObject({
      purpose: "edit",
      versionId,
      text: "fixed typo",
      messageId: "m-1",
    });
    expect(marks()).toBe(1);

    networkBack();
    run.flusher.kick();
    await settle(() => editRows()[0].status === "SYNCED");
    await run.flusher.stop();

    // MUTATION: sealing again on the retry — the chain stepped twice, past the
    // key a recipient may already hold the first ciphertext under.
    expect(p.group.calls.encrypt).toHaveLength(1);
    expect(marks()).toBe(1);
    expect(run.sent).toHaveLength(2);
    expect(run.sent[1].payload.encrypted_content).toBe(run.sent[0].payload.encrypted_content);
    expect(run.sent[0].payload).toMatchObject({
      edit_nonce: versionId,
      encrypted_content: "group-cipher-1",
    });
    // What only this device keeps never leaves it.
    expect(run.sent[0].payload.own_copy).toBeUndefined();
    expect(run.sent[0].payload.seal).toBeUndefined();
    // Settled: the row shows the edit as the server's version.
    expect(messageRow()).toMatchObject({
      edit_state: null,
      held_content: null,
      version_id: versionId,
      server_seq: 11,
    });
    expect(editLabelOf(messageRow() as never)).toBe("edited");
  });

  it("commits the stepped chain and the ciphertext in ONE transaction", async () => {
    landedMessage();
    // The commit's last write fails: nothing of it may remain.
    const p = ports({ commitFails: true });
    await edit("fixed typo", p);
    const run = startFlusher(p);
    await run.flusher.start();
    await settle(() => editRows()[0].attempts === 1);
    await run.flusher.stop();
    // MUTATION: the chain committed apart from the payload — a chain stepped
    // for an edit whose ciphertext was never kept.
    expect(marks()).toBe(0);
    expect(readQueuedEdit(JSON.parse(editRows()[0].payload))).not.toBeNull();
    expect(run.sent).toHaveLength(0);
    expect(messageRow().edit_state).toBe("PENDING");
  });

  it("a group edit steps the sender chain at its seal, not at its tap", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("group fix", p);
    // MUTATION: the chain stepped at the tap again.
    expect(p.group.calls.encrypt).toHaveLength(0);
    expect(marks()).toBe(0);

    const run = startFlusher(p);
    await run.flusher.start();
    await settle(() => editRows()[0].status === "SYNCED");
    await run.flusher.stop();
    expect(p.group.calls.encrypt).toHaveLength(1);
    expect(p.group.calls.encrypt[0]).toMatchObject({
      purpose: "edit",
      versionId,
      conversationId: GROUP,
      text: "group fix",
    });
    expect(p.group.calls.commits).toBe(1);
    expect(marks()).toBe(1);
    expect(run.sent[0].payload).toMatchObject({
      encrypted_content: "group-cipher-1",
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
    });
  });
});

// ── A final refusal ─────────────────────────────────────────────────────────

describe("a refused edit puts the server's version back and says why", () => {
  const refusedBy = async (
    answer: () => unknown,
    reason: string,
    over: { p?: ReturnType<typeof ports> } = {},
  ) => {
    landedMessage();
    const p = over.p ?? ports();
    await edit("never accepted", p);
    const run = startFlusher(p);
    run.script.push(answer);
    await run.flusher.start();
    await settle(() => editRows()[0].status === "FAILED");
    await run.flusher.stop();
    // MUTATION: nothing restored — the phone keeps showing text nobody else got.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("original"),
      version_id: V0,
      is_edited: 0,
      client_status: "SENT",
      edit_state: "FAILED",
      edit_failed_reason: reason,
      held_content: null,
    });
    expect(editRows()[0].terminal).toBe(1);
    expect(editLabelOf(messageRow() as never)).toBe("edit failed");
    return run;
  };

  it("the server's no: the message was deleted, by name", async () => {
    await refusedBy(() => {
      throw new RpcError({
        code: "CONFLICT",
        message: "refused",
        retryable: false,
        details: { reason: "message_deleted" },
      });
    }, EDIT_REFUSED.messageDeleted);
    expect(editFailureNote(EDIT_REFUSED.messageDeleted)).toMatch(/deleted.*\(MSG-020\)$/);
  });

  it("the server's no for any other reason: its code, and a sentence that says the text went back", async () => {
    await refusedBy(() => {
      throw new RpcError({ code: "TIER_GATE", message: "no", retryable: false });
    }, "rejected:TIER_GATE");
    expect(editFailureNote("rejected:TIER_GATE")).toMatch(/earlier text.*\(MSG-018\)$/);
  });

  it("another device of this account edited it later: stale, put back, and the topic read", async () => {
    const run = await refusedBy(() => {
      throw new RpcError({
        code: "CONFLICT",
        message: "stale",
        retryable: false,
        details: {
          reason: STALE_WRITE,
          topic: `conversation/${GROUP}`,
          server_seq: 40,
          base_seq: 5,
        },
      });
    }, EDIT_REFUSED.staleWrite);
    expect(run.converged).toHaveLength(1);
    expect(editFailureNote(EDIT_REFUSED.staleWrite)).toMatch(/\(MSG-019\)$/);
    // A reason about who the edit reaches is said as for a message.
    expect(editFailureNote("recipient-inactive")).toMatch(/\(MSG-011\)$/);
  });

  it("the seal's own final answer (a forked group chain) is the same", async () => {
    landedMessage();
    const p = ports({
      steps: [
        () => {
          throw new GroupStateUnsendableError(GROUP, "forked");
        },
      ],
    });
    await edit("never accepted", p);
    const run = startFlusher(p);
    await run.flusher.start();
    await settle(() => editRows()[0].status === "FAILED");
    await run.flusher.stop();
    expect(run.sent).toHaveLength(0);
    expect(messageRow()).toMatchObject({
      version_id: V0,
      edit_state: "FAILED",
      edit_failed_reason: "group-state-unverified",
    });
  });

  it("a refused edit a newer one already replaced on screen leaves the newer one going", async () => {
    landedMessage();
    const p = ports();
    await edit("first", p);
    const { versionId: second } = await edit("second", p);
    const run = startFlusher(p);
    run.script.push(() => {
      throw new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false });
    });
    await run.flusher.start();
    await settle(() => editRows()[1].status === "SYNCED");
    await run.flusher.stop();
    expect(editRows()[0].status).toBe("FAILED");
    // MUTATION: the refusal put V0 back over the second edit, which then landed.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("second"),
      version_id: second,
      edit_state: null,
    });
  });
});

// ── Out of attempts ─────────────────────────────────────────────────────────

describe("an edit out of attempts is parked, undoes nothing, and boot sends it", () => {
  it("parks, keeps the new text and the server's version, and lands after the boot", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("offline fix", p);
    const run = startFlusher(p, { maxAttempts: 1 });
    run.script.push(transient);
    await run.flusher.start();
    await settle(() => editRows()[0].status === "FAILED");
    await run.flusher.stop();

    expect(editRows()[0].terminal).toBe(0);
    // MUTATION: parking treated as a refusal — the user's text taken back.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("offline fix"),
      version_id: versionId,
      edit_state: "PARKED",
      held_version_id: V0,
    });
    expect(editLabelOf(messageRow() as never)).toBe("edited · pending");
    expect(editParkedNote()).toMatch(/\(MSG-022\)$/);

    // The boot.
    await new OutboxRepository(f.db as never, ME).rehydrateInflightOnBoot();
    expect(messageRow().edit_state).toBe("PENDING");
    const again = startFlusher(p);
    await again.flusher.start();
    await settle(() => editRows()[0].status === "SYNCED");
    await again.flusher.stop();
    // Sealed once, at the first attempt: the boot sends the same bytes.
    expect(p.group.calls.encrypt).toHaveLength(1);
    expect(again.sent[0].payload.encrypted_content).toBe(run.sent[0].payload.encrypted_content);
    expect(messageRow()).toMatchObject({ version_id: versionId, edit_state: null });
  });
});

// ── Order ───────────────────────────────────────────────────────────────────

describe("edits of one message go in order", () => {
  it("are keyed on their message, so a newer edit waits behind an older one in backoff", async () => {
    landedMessage();
    const p = ports();
    const { versionId: first } = await edit("first", p);
    const { versionId: second } = await edit("second", p);
    expect(editRows().map(r => r.order_key)).toEqual(["message-edit:m-1", "message-edit:m-1"]);
    expect(orderKeyOf("message.edit", { message_id: "m-1" })).toBe("message-edit:m-1");

    const run = startFlusher(p);
    run.script.push(transient);
    await run.flusher.start();
    await settle(() => editRows()[0].attempts === 1);
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
    // MUTATION: no order key — the second edit is sent ahead of the first, and
    // the first, retried later, lands last and wins.
    expect(run.sent.map(s => s.payload.edit_nonce)).toEqual([first]);

    networkBack();
    run.flusher.kick();
    await settle(() => editRows().every(r => r.status === "SYNCED"));
    await run.flusher.stop();
    expect(run.sent.map(s => s.payload.edit_nonce)).toEqual([first, first, second]);
    expect(messageRow()).toMatchObject({ version_id: second, edit_state: null });
  });

  it("an older edit acked while a newer one shows becomes the version the server holds", async () => {
    landedMessage();
    const p = ports();
    const { versionId: first } = await edit("first", p);
    await edit("second", p);
    const run = startFlusher(p);
    // The first lands; the second is refused.
    run.script.push(
      () => ({ server_seq: 21 }),
      () => {
        throw new RpcError({ code: "VALIDATION_FAILED", message: "no", retryable: false });
      },
    );
    await run.flusher.start();
    await settle(() => editRows()[1].status === "FAILED");
    await run.flusher.stop();
    // MUTATION: the ack of the first not kept as held — the refusal of the
    // second puts back V0, a version the server no longer holds.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("first"),
      version_id: first,
      is_edited: 1,
      edit_state: "FAILED",
      server_seq: 21,
    });
  });
});

// ── Another device's version, while this device's edit is unsettled ─────────

describe("another device's version arriving under an unsettled edit", () => {
  it("is kept as the server's, not shown; a refusal of the edit then shows it", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("mine", p);
    const repo = new MessageRepository(f.db as never);
    const other = "9".repeat(32);
    await f.db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          message_id: "m-1",
          conversation_id: GROUP,
          sender_id: ME,
          encrypted_content: selfSeal("from my tablet"),
          content_type: "TEXT",
          encryption_version: GROUP_V2_ENCRYPTION_VERSION,
          sent_at: SENT_AT,
          edited_at: "2026-10-28T10:04:00.000Z",
          is_edited: true,
          metadata: null,
          server_seq: 30,
          created_seq: 5,
          server_timestamp: 2,
          version_id: other,
        } as never,
        tx,
      ),
    );
    // MUTATION: the upsert writes over the edit being sent — the user's text
    // vanishes while it is still on its way.
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("mine"),
      version_id: versionId,
      edit_state: "PENDING",
      held_content: selfSeal("from my tablet"),
      held_version_id: other,
      server_seq: 30,
    });

    await f.db.runInTransaction(tx => repo.refuseEdit("m-1", versionId, "stale-write", tx));
    expect(messageRow()).toMatchObject({
      encrypted_content: selfSeal("from my tablet"),
      version_id: other,
      edit_state: "FAILED",
    });
  });

  it("the edit's own version coming back settles it", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("mine", p);
    const repo = new MessageRepository(f.db as never);
    await f.db.runInTransaction(tx =>
      repo.upsertFromSync(
        {
          message_id: "m-1",
          conversation_id: GROUP,
          sender_id: ME,
          encrypted_content: selfSeal("mine"),
          content_type: "TEXT",
          encryption_version: GROUP_V2_ENCRYPTION_VERSION,
          sent_at: SENT_AT,
          edited_at: "2026-10-28T10:05:01.000Z",
          is_edited: true,
          metadata: null,
          server_seq: 31,
          created_seq: 5,
          server_timestamp: 2,
          version_id: versionId,
        } as never,
        tx,
      ),
    );
    expect(messageRow()).toMatchObject({
      version_id: versionId,
      edit_state: null,
      held_content: null,
      server_seq: 31,
    });
  });

  it("tells this device's own earlier edit from another device's by its version", async () => {
    landedMessage();
    const p = ports();
    const { versionId } = await edit("mine", p);
    const repo = new MessageRepository(f.db as never);
    await f.db.runInTransaction(async tx => {
      expect(await repo.isOwnEditVersion("m-1", versionId, tx)).toBe(true);
      expect(await repo.isOwnEditVersion("m-1", "9".repeat(32), tx)).toBe(false);
    });
  });
});
