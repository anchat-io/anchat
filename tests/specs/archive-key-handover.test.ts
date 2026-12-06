/**
 * A public group's archive key is handed over through the OUTBOX.
 *
 * Seen on a phone: an admin added a member and put the phone down.
 * The hand-over was a note in memory, sealed by the next reconcile; iOS
 * suspended the app between the group's key and the room's, and the newcomer
 * read the group and not one word of the room until that phone was opened
 * again. Every write here goes through the outbox, and a key hand-over is a
 * write: queued in the admission's transaction, behind the admission, sealed
 * once when sent, durable across a kill.
 *
 * RULE FOR THIS FILE: every case traces to that failure, or to one of the
 * three facts a hand-over can come to — sent, waiting, owed nothing — which
 * must never share one representation.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import nacl from "tweetnacl";
import { addGroupMembers, createGroup } from "@/core/use-cases/groups";
import { mintArchiveKeyForState } from "@/core/use-cases/archive/sendArchiveMessage";
import {
  ARCHIVE_HANDOVER_OP,
  HANDOVER_GROUP_PATH,
  HANDOVER_KEY,
  HANDOVER_RELEASED_BY,
  handOverStanding,
  listedStanding,
  readArchiveHandOver,
  sealedArchiveHandOver,
} from "@/core/use-cases/archive/handOverArchiveKey";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  GroupRoomRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { MAX_WANT_HOLDERS, archiveHoldersOf } from "@/core/use-cases/archive/archiveWantHolders";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { ADMISSION_SIGNING_KEY } from "@/core/use-cases/groupState/admissionSigning";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";

const ME = "user-me";
const FRIEND = "user-friend";
const NEWCOMER = "user-newcomer";

runRngHealthCheck();
const identity = deriveAccountIdentity(new Uint8Array(32).fill(7));

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const DRAIN_MS = 2_000;

// ---------------------------------------------------------------------------
// Queued with the admission
// ---------------------------------------------------------------------------

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

/**
 * Transactions as the app runs them: one BEGIN … COMMIT, rolled back when the
 * body throws. `failAfter` throws once the body has run — an admission whose
 * transaction does not commit.
 */
const txDb = (failAfter = false) =>
  ({
    runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => {
      db.raw.exec("BEGIN");
      try {
        const result = await fn(db.tx() as never);
        if (failAfter) throw new Error("the admission's transaction did not commit");
        db.raw.exec("COMMIT");
        return result;
      } catch (err) {
        db.raw.exec("ROLLBACK");
        throw err;
      }
    },
  }) as never;

function repos() {
  return {
    conversationRepo: new ConversationRepository(db),
    participantRepo: new ConversationParticipantRepository(db),
    roomRepo: new GroupRoomRepository(db),
    outbox: new OutboxRepository(db),
  };
}

async function group(isPublic: boolean): Promise<string> {
  const { conversationId } = await createGroup(
    { creatorUserId: ME, name: "Testpub", memberUserIds: [FRIEND], isPublic },
    {
      db: txDb(),
      ...repos(),
      groupStateRepo: new GroupStateRepository(db),
      accountIdentity: identity,
      creatorAccountPublicKey: identity.publicKey,
      groupCrypto: {
        mintArchiveKeyForGroup: async (conversationId, genesisStateHash, nowIso, tx) => {
          await mintArchiveKeyForState(
            { conversationId, groupStateHash: genesisStateHash, nowIso },
            {
              keys: new ArchiveKeyRepository(db),
              sealKey: key => toBase64(key),
              freshBytes: n => nacl.randomBytes(n),
            },
            tx,
          );
        },
      },
    },
  );
  // A room, as the T3 group had: admission is to it as well.
  db.raw
    .prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("room-1", "room-conv-1", conversationId, "Room", ME, "2026-10-03T15:00:00.000Z");
  return conversationId;
}

async function handOversFor(userId: string) {
  const rows = await db.getAll<{
    conversation_id: string;
    parent_outbox_id: string | null;
    payload: string;
  }>(
    `SELECT conversation_id, parent_outbox_id, payload FROM outbox
      WHERE op = 'archivekey.distribute' ORDER BY conversation_id`,
  );
  return rows.filter(r =>
    (JSON.parse(r.payload) as Record<string, { user_ids: string[] }>)[
      HANDOVER_KEY
    ].user_ids.includes(userId),
  );
}

/** The admission of NEWCOMER — the group's own first admission is another row. */
const addRow = () =>
  db.get<{ outbox_id: string }>(
    `SELECT outbox_id FROM outbox
      WHERE op = 'participant.add' AND EXISTS (SELECT 1 FROM json_each(payload, '$.user_ids') WHERE value = ?)`,
    [NEWCOMER],
  );

describe("an admission queues the key it owes", () => {
  it("to the group and its room, behind the admission: one row per conversation", async () => {
    const conversationId = await group(true);
    await addGroupMembers(
      { conversationId, adminUserId: ME, userIdsToAdd: [NEWCOMER] },
      { db: txDb(), ...repos() },
    );
    const add = await addRow();
    const rows = (await handOversFor(NEWCOMER)).map(r => ({
      conversation_id: r.conversation_id,
      parent_outbox_id: r.parent_outbox_id,
      request: JSON.parse(r.payload)[HANDOVER_KEY],
    }));
    expect(rows.map(r => r.conversation_id)).toEqual([conversationId, "room-conv-1"].sort());
    for (const row of rows) {
      expect(row.parent_outbox_id).toBe(add?.outbox_id);
      // The room's row names the GROUP too: its link is what admits them.
      expect(row.request).toMatchObject({ user_ids: [NEWCOMER], group_id: conversationId });
      // The admission's clock, for archiveCrypto.admission_timing.
      expect(row.request.admission).toMatchObject({ rows: 2 });
      expect(row.request.admission.queued_after_ms).toBeGreaterThanOrEqual(0);
    }
  });

  it("asks for the admission itself to be signed as it is sent", async () => {
    // The link rides in the admission, so the hand-over behind it goes once the
    // member is in the chain — there is no separate link to wait for.
    const conversationId = await group(true);
    await addGroupMembers(
      { conversationId, adminUserId: ME, userIdsToAdd: [NEWCOMER] },
      { db: txDb(), ...repos() },
    );
    const add = await db.get<{ payload: string }>(
      `SELECT payload FROM outbox WHERE outbox_id = ?`,
      [(await addRow())!.outbox_id],
    );
    expect(JSON.parse(add!.payload)[ADMISSION_SIGNING_KEY]).toEqual({
      sign: true,
      resigns: 0,
      refusedSeq: null,
    });
  });

  it("keeps both of two admissions to the same group made in the same millisecond", async () => {
    // An admission's idempotency key names THAT admission. Keyed on the
    // millisecond, the second was dropped by the outbox's INSERT OR IGNORE and
    // the admin who added people twice quickly lost one of them silently.
    const conversationId = await group(true);
    const sameMillisecond = () => new Date("2026-11-03T10:00:00.000Z");
    for (const userId of [NEWCOMER, "user-second"]) {
      await addGroupMembers(
        { conversationId, adminUserId: ME, userIdsToAdd: [userId] },
        { db: txDb(), ...repos(), now: sameMillisecond },
      );
    }
    const admitted = (
      await db.getAll<{ payload: string }>(
        `SELECT payload FROM outbox WHERE op = 'participant.add' AND conversation_id = ?`,
        [conversationId],
      )
    ).flatMap(r => (JSON.parse(r.payload) as { user_ids: string[] }).user_ids);
    expect(admitted).toEqual(expect.arrayContaining([NEWCOMER, "user-second"]));
  });

  it("a private group is not made on this path at all: it has no archive key to hand over", async () => {
    // Its creation is a signed chain on the members' phones (`createPrivateGroup`); until the
    // composition root installs those flows the creation refuses by name, and never reaches
    // the server's `conversation.create-group` or an archive hand-over.
    await expect(group(false)).rejects.toMatchObject({ name: "GroupFlowsNotWiredError" });
    expect(await handOversFor(NEWCOMER)).toEqual([]);
  });

  it("leaves no hand-over behind an admission that did not commit", async () => {
    const conversationId = await group(true);
    await expect(
      addGroupMembers(
        { conversationId, adminUserId: ME, userIdsToAdd: [NEWCOMER] },
        { db: txDb(true), ...repos() },
      ),
    ).rejects.toThrow("did not commit");
    expect(await addRow()).toBeNull();
    expect(await handOversFor(NEWCOMER)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Who is owed
// ---------------------------------------------------------------------------

describe("a member's standing for a hand-over", () => {
  const at = (...ids: string[]) => ids.map(userId => ({ userId }));
  const served = (userId: string, state: "accepted" | "invited" | "gone") =>
    state === "gone"
      ? []
      : [{ userId, accepted: state === "accepted", invited: state === "invited" }];

  it("is a member when the head names them", () => {
    expect(handOverStanding({ members: at(ME, NEWCOMER) }, null, NEWCOMER)).toBe("member");
  });

  it("waits for the link when the server has them and the chain does not yet", () => {
    // The owner removed C, then added C again. The
    // hand-over ran before the link re-admitting C landed; read as "left", C's
    // key was dropped. The server, which applied the add, has them.
    expect(handOverStanding({ members: at(ME) }, served(NEWCOMER, "accepted"), NEWCOMER)).toBe(
      "link-pending",
    );
    expect(handOverStanding({ members: at(ME) }, served(NEWCOMER, "invited"), NEWCOMER)).toBe(
      "link-pending",
    );
  });

  it("has left when neither the chain nor the server has them — owed nothing", () => {
    expect(handOverStanding({ members: at(ME) }, served(NEWCOMER, "gone"), NEWCOMER)).toBe("left");
  });

  it("does not guess when the server did not say", () => {
    expect(handOverStanding({ members: at(ME) }, null, NEWCOMER)).toBe("membership-unknown");
  });
});

describe("a member the head lists and the server reports gone", () => {
  const at = (...ids: string[]) => ids.map(userId => ({ userId }));
  const HEAD = new Uint8Array(32).fill(1);
  const OLDER = new Uint8Array(32).fill(2);
  const chain = { head: HEAD, members: at(ME, NEWCOMER) };
  const servedWith = (head: Uint8Array | null, present: string[]) => ({
    head,
    members: present.map(userId => ({ userId, accepted: true, invited: false })),
  });

  it("is owed nothing when the membership was served with this very head", () => {
    // An unsigned departure no manager has closed yet.
    // MUTATION: the head's word alone — the key reaches someone who left.
    expect(listedStanding(chain, servedWith(HEAD, [ME]), NEWCOMER)).toBe("left");
  });

  it("is read again, never dropped, when the membership was served with another head", () => {
    // The device kept its own admission's link as head without a fetch: the list
    // it holds predates the admission, and reads the newcomer as gone.
    // MUTATION: the head not compared — a newcomer loses the key.
    expect(listedStanding(chain, servedWith(OLDER, [ME]), NEWCOMER)).toBe("recheck");
    expect(listedStanding(chain, servedWith(null, [ME]), NEWCOMER)).toBe("recheck");
  });

  it("is a member whenever the server lists them, and when it said nothing", () => {
    expect(listedStanding(chain, servedWith(OLDER, [ME, NEWCOMER]), NEWCOMER)).toBe("member");
    expect(listedStanding(chain, null, NEWCOMER)).toBe("member");
    expect(listedStanding({ head: HEAD, members: at(ME) }, servedWith(HEAD, [ME]), NEWCOMER)).toBe(
      "member",
    );
  });

  it("is judged in the hand-over before anything is sealed, with a fresh read on another head", () => {
    const adapter = readFileSync(
      join(
        __dirname,
        "..",
        "..",
        "src",
        "infrastructure",
        "crypto",
        "GroupMessageCryptoAdapter.ts",
      ),
      "utf8",
    );
    // MUTATION: the check left out of the hand-over.
    expect(adapter).toMatch(/listedStanding\(chain, listed\(\), userId\) === "left"/);
    expect(adapter).toMatch(/=== "recheck"\)\) \{\n\s+const refreshed = await this\.chainFor\(/);
  });
});

// ---------------------------------------------------------------------------
// Sent by the outbox
// ---------------------------------------------------------------------------

const WIRE = {
  conversation_id: "g1",
  key_id: "key-1",
  entries: [{ recipient_device_id: "newcomer-phone", share_id: "share-1", sealed_share: "sealed" }],
};

function handOverRow(payload: Record<string, unknown>): OutboxRow {
  return makeRow({
    op: ARCHIVE_HANDOVER_OP,
    conversation_id: "g1",
    payload: JSON.stringify(payload),
  });
}

async function flush(
  rows: OutboxRow[],
  prepare?: (
    input: { conversationId: string; request: unknown },
    store: (
      tx: unknown,
      sealed: Record<string, unknown>,
      remainder: Record<string, unknown> | null,
    ) => Promise<void>,
  ) => Promise<unknown>,
) {
  const sent: { op: string; payload: Record<string, unknown> }[] = [];
  const outbox = makeOutbox(rows);
  // A row stays due until the outbox has settled it, as the table does: a fake
  // that returns it for ever would send it again on every pass the drain waits for.
  // A deferred row (a named wait) is not due again until its floor passes.
  const settledCalls = ["markSynced", "discard", "scheduleRetry", "deferRetry", "markFailed"];
  outbox.peekDue = async () =>
    settledCalls.some(name => outbox.named(name).length > 0) ? [] : rows.map(r => ({ ...r }));
  const { deps } = makeDeps(outbox, async (op, payload) => {
    sent.push({ op, payload });
    return { ok: true, stored: 1 };
  });
  const flusher = OutboxFlusher.create(
    { ...deps, ...(prepare ? { prepareArchiveHandOver: prepare } : {}) } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  await flusher.drainDue(DRAIN_MS);
  await flusher.stop();
  return { outbox, sent };
}

describe("a hand-over row, as the outbox sends it", () => {
  it("is sealed once, stored with its sessions, and sent without this device's bookkeeping", async () => {
    const rows = [
      handOverRow({
        conversation_id: "g1",
        [HANDOVER_KEY]: { user_ids: [NEWCOMER], group_id: "g1" },
      }),
    ];
    const asked: unknown[] = [];
    const { outbox, sent } = await flush(rows, async (input, store) => {
      asked.push(input);
      await store(
        {},
        sealedArchiveHandOver({ user_ids: [NEWCOMER], group_id: "g1" }, WIRE) as never,
        null,
      );
      return { kind: "send", wire: WIRE };
    });
    expect(asked).toEqual([
      { conversationId: "g1", request: { user_ids: [NEWCOMER], group_id: "g1" } },
    ]);
    // Stored before anything was sent: a retry sends these, never a re-seal.
    expect(outbox.named("updatePayload").map(c => c.args[1])).toEqual([
      sealedArchiveHandOver({ user_ids: [NEWCOMER], group_id: "g1" }, WIRE),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].op).toBe("archivekey.distribute");
    expect(sent[0].payload).toMatchObject({ ...WIRE, sender_device_id: "ios-this" });
    expect(sent[0].payload).not.toHaveProperty(HANDOVER_KEY);
    expect(outbox.named("markSynced")).toHaveLength(1);
  });

  it("sends exactly the stored envelopes again, and seals nothing, once sealed", async () => {
    // A second sealing would step the newcomer's session past an envelope it
    // may already hold. The default prepare throws if it is asked at all.
    const rows = [
      handOverRow(sealedArchiveHandOver({ user_ids: [NEWCOMER], group_id: "g1" }, WIRE) as never),
    ];
    const { sent } = await flush(rows);
    expect(sent).toHaveLength(1);
    expect(sent[0].payload).toMatchObject(WIRE);
    expect(sent[0].payload).not.toHaveProperty(HANDOVER_KEY);
  });

  it("is removed, with its reason, and never marked as sent, when nothing is owed", async () => {
    const rows = [
      handOverRow({
        conversation_id: "g1",
        [HANDOVER_KEY]: { user_ids: [NEWCOMER], group_id: "g1" },
      }),
    ];
    const { outbox, sent } = await flush(rows, async () => ({
      kind: "moot",
      reason: "no-devices",
    }));
    expect(sent).toHaveLength(0);
    expect(outbox.named("discard")).toHaveLength(1);
    expect(outbox.named("markSynced")).toHaveLength(0);
    expect(outbox.named("markFailed")).toHaveLength(0);
  });

  it("waits — named, no attempt spent, nothing sent, nothing removed — when it cannot be done yet", async () => {
    const rows = [
      handOverRow({
        conversation_id: "g1",
        [HANDOVER_KEY]: { user_ids: [NEWCOMER], group_id: "g1" },
      }),
    ];
    const { outbox, sent } = await flush(rows, async () => ({
      kind: "wait",
      reason: "no-key-held",
    }));
    expect(sent).toHaveLength(0);
    expect(outbox.named("discard")).toHaveLength(0);
    expect(outbox.named("markSynced")).toHaveLength(0);
    // A wait: named, no attempt spent (deferRetry, never scheduleRetry).
    expect(outbox.named("scheduleRetry")).toHaveLength(0);
    const retried = outbox.named("deferRetry");
    expect(retried).toHaveLength(1);
    expect(retried[0].args[2]).toBe("no-key-held");
  });
});

describe("a hand-over waiting on its admission", () => {
  it("is passed over, so the conversation's later messages still go", async () => {
    // The add it belongs to is retrying. Holding the lane behind it would hold
    // every message sent after the add — and, through the room rows, every
    // room's messages too.
    const add = makeRow({
      outbox_id: "ob-add",
      op: "participant.add",
      status: "PENDING",
      conversation_id: "g1",
    });
    const handOver = makeRow({
      outbox_id: "ob-handover",
      op: ARCHIVE_HANDOVER_OP,
      conversation_id: "g1",
      parent_outbox_id: "ob-add",
      payload: JSON.stringify({ conversation_id: "g1", [HANDOVER_KEY]: { user_ids: [NEWCOMER] } }),
    });
    const message = makeRow({
      outbox_id: "ob-message",
      op: "message.create",
      conversation_id: "g1",
      enqueued_at: new Date(Date.now() + 1).toISOString(),
    });
    const sent: string[] = [];
    const outbox = makeOutbox([add, handOver, message]);
    // Only the lane after the add is due; the add itself is backing off.
    outbox.peekDue = async () => [{ ...handOver }, { ...message }];
    const { deps } = makeDeps(outbox, async op => {
      sent.push(op);
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await flusher.drainDue(DRAIN_MS);
    await flusher.stop();
    expect(sent).toContain("message.create");
    expect(sent).not.toContain(ARCHIVE_HANDOVER_OP);
  });
});

describe("a member's link landing", () => {
  it("makes the hand-overs waiting on it due in the same flush", async () => {
    // The admitting device queues the link a moment after the admission, so
    // the hand-over's first try finds the newcomer not in the chain yet. Left
    // to its backoff, a phone put down after the add hands nothing over until
    // it is opened again.
    const link = makeRow({
      outbox_id: "ob-link",
      op: "group-state.publish",
      conversation_id: "g1",
      payload: JSON.stringify({ seq: 2, link_blob: "b", author_sig: "s" }),
    });
    const released: unknown[][] = [];
    const outbox = makeOutbox([link]);
    outbox.releaseWaiting = async (...args: unknown[]) => {
      released.push(args);
      return { updated: 1 };
    };
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await flusher.drainDue(DRAIN_MS);
    await flusher.stop();
    expect(released[0]).toEqual([
      {
        reason: HANDOVER_RELEASED_BY.linkLanded,
        op: ARCHIVE_HANDOVER_OP,
        payloadPath: HANDOVER_GROUP_PATH,
        value: "g1",
      },
    ]);
  });

  it("reaches a room's hand-over that was in flight when the link landed", async () => {
    // The room's attempt read the chain before the link was there, and was
    // INFLIGHT when the release ran, so the release could not touch it. It must
    // be due again at once, not at its backoff — the room is the T3 case.
    const link = makeRow({
      outbox_id: "ob-link",
      op: "group-state.publish",
      conversation_id: "g1",
      payload: JSON.stringify({ seq: 2, link_blob: "b", author_sig: "s" }),
    });
    const room = makeRow({
      outbox_id: "ob-room",
      op: ARCHIVE_HANDOVER_OP,
      conversation_id: "room-of-g1",
      payload: JSON.stringify({
        conversation_id: "room-of-g1",
        [HANDOVER_KEY]: { user_ids: [NEWCOMER], group_id: "g1" },
      }),
    });
    const outbox = makeOutbox([link, room]);
    let pass = 0;
    outbox.peekDue = async () => (pass++ === 0 ? [{ ...room }, { ...link }] : []);
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(
      {
        ...deps,
        // Still reading the chain while the group's lane sends the link.
        prepareArchiveHandOver: async () => {
          await sleep(15);
          return { kind: "wait", reason: "link-pending" };
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1, parallelism: 4 },
    );
    const before = Date.now();
    await flusher.start();
    await flusher.drainDue(DRAIN_MS);
    await flusher.stop();
    const retried = outbox.named("deferRetry").filter(c => c.args[0] === "ob-room");
    expect(retried).toHaveLength(1);
    // Due now, not two seconds out.
    expect(Date.parse(retried[0].args[1] as string)).toBeLessThan(before + 1_000);
  });

  it("releases that group's hand-overs, the rooms' included, and no other group's", async () => {
    const outbox = new OutboxRepository(db, ME);
    const queue = async (target: string, groupId: string) => {
      const { outbox_id } = await outbox.enqueue(db.tx() as never, {
        op: ARCHIVE_HANDOVER_OP,
        idempotency_key: `${target}:${groupId}`,
        conversation_id: target,
        payload: {
          conversation_id: target,
          [HANDOVER_KEY]: { user_ids: [NEWCOMER], group_id: groupId },
        },
      });
      await outbox.scheduleRetry(outbox_id, "2999-01-01T00:00:00.000Z", "link-pending");
      return outbox_id;
    };
    const group = await queue("g1", "g1");
    const room = await queue("room-of-g1", "g1");
    const other = await queue("g2", "g2");
    expect(
      await outbox.releaseWaiting({
        reason: HANDOVER_RELEASED_BY.linkLanded,
        op: ARCHIVE_HANDOVER_OP,
        payloadPath: HANDOVER_GROUP_PATH,
        value: "g1",
      }),
    ).toEqual({ updated: 2 });
    const due = async (id: string) =>
      (
        await db.get<{ next_attempt_at: string | null }>(
          `SELECT next_attempt_at FROM outbox WHERE outbox_id = ?`,
          [id],
        )
      )?.next_attempt_at;
    expect(await due(group)).toBeNull();
    expect(await due(room)).toBeNull();
    expect(await due(other)).toBe("2999-01-01T00:00:00.000Z");
  });
});

describe("a hand-over behind the admission that carries its link", () => {
  // An admission carries its own link, so the hand-over queued
  // behind it (`parent_outbox_id`) goes once the member is in the chain — there
  // is no separate link to hold it on any more.
  const admission = (payload: Record<string, unknown>) =>
    makeRow({
      outbox_id: "ob-add",
      op: "participant.add",
      conversation_id: "g1",
      payload: JSON.stringify({ conversation_id: "g1", user_ids: [NEWCOMER], ...payload }),
    });

  it("makes that group's hand-overs due when the admission lands with its link", async () => {
    const add = admission({
      group_state_link: { seq: 3, link_blob: "b", author_sig: "s", created_at: "t" },
    });
    const released: unknown[][] = [];
    const outbox = makeOutbox([add]);
    outbox.releaseWaiting = async (...args: unknown[]) => {
      released.push(args);
      return { updated: 1 };
    };
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await flusher.drainDue(DRAIN_MS);
    await flusher.stop();
    expect(released[0]).toEqual([
      {
        reason: HANDOVER_RELEASED_BY.linkLanded,
        op: ARCHIVE_HANDOVER_OP,
        payloadPath: HANDOVER_GROUP_PATH,
        value: "g1",
      },
    ]);
  });

  it("releases nothing for an admission into a group with no chain — no link landed", async () => {
    const released: unknown[][] = [];
    const outbox = makeOutbox([admission({})]);
    outbox.releaseWaiting = async (...args: unknown[]) => {
      released.push(args);
      return { updated: 0 };
    };
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await flusher.drainDue(DRAIN_MS);
    await flusher.stop();
    expect(released).toEqual([]);
  });
});

describe("the row itself", () => {
  it("names whom it is owed to, and once sealed, exactly what it sends", () => {
    expect(
      readArchiveHandOver({ conversation_id: "g1", [HANDOVER_KEY]: { user_ids: [NEWCOMER] } }),
    ).toEqual({ conversationId: "g1", request: { user_ids: [NEWCOMER] }, sealed: null });
    expect(
      readArchiveHandOver(
        sealedArchiveHandOver({ user_ids: [NEWCOMER], group_id: "g1" }, WIRE) as never,
      ),
    ).toEqual({
      conversationId: "g1",
      request: { user_ids: [NEWCOMER], group_id: "g1" },
      sealed: WIRE,
    });
  });

  it("refuses a row of the retired per-member shape by name, and one that names nobody", () => {
    expect(() =>
      readArchiveHandOver({ conversation_id: "g1", [HANDOVER_KEY]: { user_id: NEWCOMER } }),
    ).toThrow("retired per-member shape");
    expect(() =>
      readArchiveHandOver({ conversation_id: "g1", [HANDOVER_KEY]: { user_ids: [] } }),
    ).toThrow("names no members");
  });

  it("refuses a row that says sealed but carries no envelopes", () => {
    expect(() =>
      readArchiveHandOver({
        conversation_id: "g1",
        [HANDOVER_KEY]: { user_ids: [NEWCOMER], sealed: true },
      }),
    ).toThrow("carries no envelopes");
  });
});

describe("what the drain waits for", () => {
  it("is not a row whose parent has not landed — it cannot be sent before the parent", async () => {
    const outbox = new OutboxRepository(db, ME);
    const { outbox_id: parent } = await outbox.enqueue(db.tx() as never, {
      op: "participant.add",
      idempotency_key: "add-1",
      conversation_id: "g1",
      payload: {},
    });
    await outbox.scheduleRetry(parent, "2999-01-01T00:00:00.000Z", "backing off");
    await outbox.enqueue(db.tx() as never, {
      op: ARCHIVE_HANDOVER_OP,
      idempotency_key: "handover-1",
      conversation_id: "g1",
      parent_outbox_id: parent,
      payload: { conversation_id: "g1", [HANDOVER_KEY]: { user_ids: [NEWCOMER] } },
    });
    // The parent backs off, the child waits behind it: nothing can be sent now.
    expect(await outbox.countDueOrInflight()).toBe(0);
    // Once the parent is due again it counts — and the child still waits on it.
    await outbox.releaseWaiting({
      reason: "backing off",
      op: "participant.add",
      conversationId: "g1",
    });
    expect(await outbox.countDueOrInflight()).toBe(1);
  });
});

describe("the drain before the app is suspended", () => {
  it("stops once nothing is due, however long a backing-off row will wait", async () => {
    // With background time the deadline is ~25s. A row backing off for minutes
    // lands in none of it, and waiting for it would hold that time every time
    // the app leaves the screen.
    const outbox = makeOutbox([]);
    outbox.peekDue = async () => [];
    outbox.countUnsettled = async () => 1; // backing off, not due
    outbox.countDueOrInflight = async () => 0;
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    const result = await flusher.drainDue(5_000);
    await flusher.stop();
    expect(result).toEqual({ drained: true, due: 0, waiting: 1 });
  });

  it("sends a row that comes due during the drain, instead of watching it wait", async () => {
    // A hand-over came due a moment into the drain; the
    // flusher had found nothing due and stopped, nothing kicked it, and the
    // drain watched the row for 27 seconds of iOS background time.
    const row = makeRow({ outbox_id: "late", op: "message.create", conversation_id: "c1" });
    // The row is in the table (the claim reads it back); the selection hides it until due.
    const outbox = makeOutbox([row]);
    let dueYet = false;
    let sent = false;
    outbox.peekDue = async () => (dueYet && !sent ? [{ ...row }] : []);
    // The row exists and is due by the clock the drain reads, before the
    // flusher's own selection sees it — the moment a short backoff runs out.
    outbox.countDueOrInflight = async () => (sent ? 0 : 1);
    const { deps } = makeDeps(outbox, async () => {
      sent = true;
      return { ok: true };
    });
    const flusher = OutboxFlusher.create(deps as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
      idleIntervalMs: 60_000,
    });
    await flusher.start();
    setTimeout(() => {
      dueYet = true;
    }, 150);
    const result = await flusher.drainDue(3_000);
    await flusher.stop();
    expect(sent).toBe(true);
    expect(result.drained).toBe(true);
  });

  it("keeps going while a row is due", async () => {
    const outbox = makeOutbox([]);
    outbox.peekDue = async () => [];
    let due = 3;
    outbox.countDueOrInflight = async () => (due > 0 ? due-- : 0);
    const { deps } = makeDeps(outbox, async () => ({ ok: true }));
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    const result = await flusher.drainDue(5_000);
    await flusher.stop();
    expect(due).toBe(0);
    expect(result.drained).toBe(true);
  });
});

describe("the members a want is sent to", () => {
  const keyA = toBase64(new Uint8Array(32).fill(1));
  const keyB = toBase64(new Uint8Array(32).fill(2));
  const row = (sender_id: string, keyId: string) => ({
    sender_id,
    encrypted_content: JSON.stringify({ type: "archive", v: 7, key_id: keyId }),
  });

  it("are the writers of the rows whose keys are missing, latest first, once each, never this account", () => {
    // The room's key was on the owner's open phone,
    // which never heard the want. The owner wrote those rows, so the owner holds
    // the key, and is told on their account topic.
    const holders = archiveHoldersOf(
      [
        row("owner", keyA),
        row("me", keyA),
        row("friend", keyA),
        row("owner", keyA),
        row("other", keyB),
      ],
      new Set([keyA]),
      "me",
    );
    expect(holders).toEqual(["owner", "friend"]);
  });

  it("are bounded as the server bounds them", () => {
    const many = Array.from({ length: MAX_WANT_HOLDERS + 5 }, (_, i) => row(`user-${i}`, keyA));
    expect(archiveHoldersOf(many, new Set([keyA]), "me")).toHaveLength(MAX_WANT_HOLDERS);
  });
});
