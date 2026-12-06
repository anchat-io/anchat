/**
 * When this device asks a sender for a message again, and what it records
 * (migration 0119) — on real SQLite.
 *
 * The contract: a version is asked for once, only for a refusal its sender can
 * repair, only once nothing that could still open it by itself is left to run,
 * only where presence goes unless the user acted — and only after the server
 * has heard that this device stored it unopened.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { retryRequestItemsPerControl } from "@/data/crypto/v2/dmControlBounds";
import nacl from "tweetnacl";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MessageOpenStateRepository } from "@/data/repositories/MessageOpenStateRepository";
import {
  MessageRetryRepository,
  RetryAnswerRepository,
  RetryBarrierRepository,
  RETRY_HOLD_MS,
  RETRY_UNANSWERED_AFTER_MS,
  SELF,
} from "@/data/repositories/MessageRetryRepository";
import { retryDisplayFor } from "@/presentation/hooks/shutFlags";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { RetryRequestQueue } from "@/infrastructure/sync/retryRequests";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import { GROUP_CONTROL_OP } from "@/core/use-cases/groups/queueSenderKeyDistribution";
import { evaluateRetries } from "@/core/use-cases/messages/evaluateRetries";
import { retryClassOf } from "@/core/use-cases/messages/retryClass";
import { signRetryRequest } from "@/core/use-cases/messages/signRetryRequest";
import { retryRequestBytes } from "@/data/crypto/v2/retryRequest";
import { isConversationClosed } from "@/data/repositories/conversationWipes";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const V1 = "a".repeat(32);
const V2 = "b".repeat(32);
const T_SHUT = "2026-10-21T10:00:00.000Z";
const T_BEFORE = "2026-10-21T09:00:00.000Z";
const T_AFTER = "2026-10-21T10:05:00.000Z";
const NOW = "2026-10-21T10:10:00.000Z";

let f: LocalDbFixture;
let states: MessageOpenStateRepository;
let retries: MessageRetryRepository;
let barrier: RetryBarrierRepository;
let outbox: OutboxRepository;
let queue: RetryRequestQueue;

beforeEach(async () => {
  f = await makeLocalDb();
  states = new MessageOpenStateRepository(f.db as never);
  retries = new MessageRetryRepository(f.db as never);
  barrier = new RetryBarrierRepository(f.db as never);
  outbox = new OutboxRepository(f.db as never, "me");
  // The delivery plane: every class is a deposit to its sender.
  queue = new RetryRequestQueue(outbox, async () => "delivery");
  conversation("dm", "DIRECT");
  conversation("g", "GROUP");
  conversation("p", "GROUP", "archive");
});
afterEach(() => f.close());

function conversation(id: string, type: string, model = "sender-keys"): void {
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, crypto_model)
       VALUES (?, ?, 'me', 't', 't', ?)`,
    )
    .run(id, type, model);
}
function message(id: string, conv: string, sender = "bob", version = V1): void {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, encryption_version, version_id)
       VALUES (?, ?, ?, 'anc2-shut', 't', 4, ?)`,
    )
    .run(id, conv, sender, version);
}
async function shut(
  id: string,
  reason: string,
  opts: { version?: string; at?: string; detail?: string } = {},
) {
  await f.db.runInTransaction(tx =>
    states.record(
      {
        messageId: id,
        versionId: opts.version ?? V1,
        state: "refused",
        reason,
        detail: opts.detail ?? reason,
      },
      tx,
      opts.at ?? T_SHUT,
    ),
  );
}
const firstRecorded = (id: string) =>
  f.raw
    .prepare(`SELECT first_recorded_at, reason FROM message_open_state WHERE message_id = ?`)
    .get(id) as {
    first_recorded_at: string;
    reason: string;
  };
const requestRows = () =>
  (
    f.raw
      .prepare(
        `SELECT payload, conversation_id FROM outbox WHERE op IN (?, ?) ORDER BY enqueued_at`,
      )
      .all(DM_CONTROL_OP, GROUP_CONTROL_OP) as Array<{ payload: string; conversation_id: string }>
  ).map(
    r =>
      (JSON.parse(r.payload) as { body: unknown }).body as {
        request_id: string;
        sender_user_id: string;
        class: string;
        items: Array<{ message_id: string; version_id: string }>;
        user_action_at: string | null;
      },
  );
const askedRows = () =>
  f.raw
    .prepare(
      `SELECT message_id, version_id, class, request_id, state, outcome FROM message_retries ORDER BY message_id`,
    )
    .all() as Array<{
    message_id: string;
    version_id: string;
    class: string;
    request_id: string;
    state: string;
    outcome: string | null;
  }>;

async function caughtUpAndChecked(
  subjects: { sender?: string; conversation?: string },
  at = T_AFTER,
) {
  await barrier.note(SELF, "synced", at);
  await barrier.note(SELF, "mailbox-drained", at);
  if (subjects.sender) {
    await barrier.note(subjects.sender, "roster-checked", at);
    await barrier.note(subjects.sender, "reopened", at);
  }
  if (subjects.conversation) await barrier.note(subjects.conversation, "keys-pulled", at);
}

function evaluate(
  opts: { presence?: boolean; userAction?: string; blocked?: boolean; nowIso?: string } = {},
) {
  return evaluateRetries(
    {
      nowIso: opts.nowIso ?? NOW,
      userAction: opts.userAction ? { conversationId: opts.userAction } : null,
    },
    {
      db: f.db,
      selfUserId: "me",
      retries,
      barrier,
      requests: queue,
      presenceShared: async () => opts.presence ?? true,
      blockedWith: async () => opts.blocked ?? false,
      isConversationClosed,
    },
  );
}

describe("when a version was first recorded shut", () => {
  it("is kept across every verdict rewritten for it, and starts again for a newer one", async () => {
    message("m1", "dm");
    await shut("m1", "no-session", { at: T_SHUT });
    await shut("m1", "prekey-gone", { at: T_AFTER });
    // MUTATION: recorded_at's rule — every reopen pass would move it, and the
    // barrier ("ran since it shut") could never be met.
    expect(firstRecorded("m1")).toEqual({ first_recorded_at: T_SHUT, reason: "prekey-gone" });
    await shut("m1", "no-session", { version: V2, at: NOW });
    // MUTATION: kept for a newer version — its barrier measured from a time
    // before it existed.
    expect(firstRecorded("m1").first_recorded_at).toBe(NOW);
  });
});

describe("which refusals a sender can repair", () => {
  it("maps each reader's refusal to one class, the permanent ones at once", () => {
    expect(retryClassOf("prekey-gone", null)).toEqual({ retryClass: "prekey", atOnce: true });
    // A signed prekey kept past its successor's grace is permanent too.
    expect(retryClassOf("prekey-retired", null)).toEqual({ retryClass: "prekey", atOnce: true });
    expect(retryClassOf("session-evicted", null)).toEqual({ retryClass: "session", atOnce: true });
    expect(retryClassOf("not-addressed-to-this-device", null)).toEqual({
      retryClass: "address",
      atOnce: true,
    });
    expect(retryClassOf("no-session", null)).toEqual({ retryClass: "session", atOnce: false });
    expect(retryClassOf("awaiting-key", null)).toEqual({ retryClass: "group", atOnce: false });
    expect(retryClassOf("refused", "replayed")).toEqual({ retryClass: "group", atOnce: false });
    // Tamper, pairwise replays, a sender still being judged: never asked.
    for (const reason of [
      "bad-envelope",
      "bound-field-mismatch",
      "handshake-replayed",
      "initiator-unverified",
      "unversioned",
      "expired",
      "sent-by-this-device",
    ]) {
      expect(retryClassOf(reason, null)).toBeNull();
    }
    expect(retryClassOf("refused", "bad-signature")).toBeNull();
  });
});

describe("what may be asked for", () => {
  it("is the current, standing version, outside an archive, never asked before", async () => {
    for (const [id, conv] of [
      ["ok", "dm"],
      ["edited", "dm"],
      ["deleted", "dm"],
      ["archived", "p"],
      ["asked", "dm"],
    ] as const) {
      message(id, conv);
      await shut(id, "prekey-gone");
    }
    f.raw.prepare(`UPDATE messages SET version_id = ? WHERE message_id = 'edited'`).run(V2);
    f.raw.prepare(`UPDATE messages SET deleted_at = 't' WHERE message_id = 'deleted'`).run();
    await f.db.runInTransaction(tx =>
      retries.markAsked(
        {
          items: [{ message_id: "asked", version_id: V1 }],
          conversationId: "dm",
          senderUserId: "bob",
          retryClass: "prekey",
          requestId: V2,
        },
        NOW,
        tx,
      ),
    );
    // MUTATION: any condition dropped — an old version, a deleted message or
    // an archive row is asked for, or a version asked twice.
    expect((await retries.candidates(T_BEFORE, T_BEFORE)).map(c => c.message_id)).toEqual(["ok"]);
  });

  it("not past the window", async () => {
    message("m1", "dm");
    await shut("m1", "prekey-gone", { at: T_BEFORE });
    expect(await retries.candidates(T_SHUT, T_BEFORE)).toEqual([]);
  });
});

describe("a barrier fact", () => {
  it("never moves back", async () => {
    await barrier.note("bob", "roster-checked", T_AFTER);
    await barrier.note("bob", "roster-checked", T_BEFORE);
    // MUTATION: overwritten — a slow pass that began earlier finishes later
    // and claims less than what already ran.
    expect((await barrier.factsFor(["bob"])).get("bob|roster-checked")).toBe(T_AFTER);
  });
});

describe("evaluating", () => {
  it("asks for a permanent refusal at once, one request per sender and class", async () => {
    message("m1", "dm");
    message("m2", "dm");
    await shut("m1", "prekey-gone");
    await shut("m2", "prekey-gone");
    const result = await evaluate();
    expect(result.asked).toBe(2);
    const [req] = requestRows();
    expect(requestRows()).toHaveLength(1);
    expect(req).toMatchObject({ sender_user_id: "bob", class: "prekey", user_action_at: null });
    expect(req.items).toEqual([
      { message_id: "m1", version_id: V1 },
      { message_id: "m2", version_id: V1 },
    ]);
    // Recorded as asked under that request, in the same transaction.
    expect(askedRows().map(r => [r.message_id, r.request_id, r.state])).toEqual([
      ["m1", req.request_id, "asked"],
      ["m2", req.request_id, "asked"],
    ]);
    // MUTATION: asked again on the next evaluation.
    expect((await evaluate()).asked).toBe(0);
  });

  it("waits for a refusal that may heal until everything that could heal it ran after", async () => {
    message("m1", "dm");
    await shut("m1", "no-session");
    let result = await evaluate();
    // MUTATION: no barrier — a handshake on its way, and the sender repairs a
    // session nothing broke.
    expect(result).toMatchObject({ asked: 0, waiting: 1 });
    expect(result.needs).toEqual({
      rosters: ["bob"],
      reopens: [],
      conversations: [],
      catchUp: true,
    });
    // Facts from before it shut do not count.
    await caughtUpAndChecked({ sender: "bob" }, T_BEFORE);
    expect((await evaluate()).asked).toBe(0);
    await caughtUpAndChecked({ sender: "bob" });
    result = await evaluate();
    expect(result.asked).toBe(1);
    expect(requestRows()[0].class).toBe("session");
  });

  it("waits, for a group, on the conversation's key pull", async () => {
    message("m1", "g");
    await shut("m1", "awaiting-key");
    await caughtUpAndChecked({ sender: "bob" });
    const result = await evaluate();
    // MUTATION: a direct barrier for a group — the key the pull would bring
    // is asked of its author instead.
    expect(result).toMatchObject({ asked: 0, waiting: 1 });
    expect(result.needs).toEqual({
      rosters: [],
      reopens: [],
      conversations: ["g"],
      catchUp: false,
    });
    await barrier.note("g", "keys-pulled", T_AFTER);
    // The group class is asked of its author's pair door: a
    // `grp.control` deposit row, never the server's queue.
    queue = new RetryRequestQueue(outbox, async () => "delivery");
    expect((await evaluate()).asked).toBe(1);
    const rows = f.raw
      .prepare(`SELECT payload FROM outbox WHERE op = 'grp.control'`)
      .all() as Array<{ payload: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toMatchObject({
      type: "retry.request",
      peer_user_id: "bob",
      body: { class: "group" },
    });
  });

  it("goes only where presence goes, unless the user opened that conversation", async () => {
    message("m1", "dm");
    await shut("m1", "prekey-gone");
    // MUTATION: no presence rule — a stranger learns this device is running.
    expect(await evaluate({ presence: false })).toMatchObject({ asked: 0, withoutPresence: 1 });
    expect(requestRows()).toEqual([]);
    // Another conversation opened: still not this one.
    expect((await evaluate({ presence: false, userAction: "g" })).asked).toBe(0);
    expect((await evaluate({ presence: false, userAction: "dm" })).asked).toBe(1);
    expect(requestRows()[0].user_action_at).toBe(NOW);
  });

  it("asks a sibling device of this account without presence", async () => {
    message("m1", "dm", "me");
    await shut("m1", "not-addressed-to-this-device");
    expect((await evaluate({ presence: false })).asked).toBe(1);
  });

  it("asks nothing in a conversation erased from this device", async () => {
    message("m1", "dm");
    await shut("m1", "prekey-gone");
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at) VALUES ('dm', 'me', 'left', NULL, 't')`,
      )
      .run();
    expect((await evaluate()).asked).toBe(0);
    expect(askedRows()).toEqual([]);
  });
});

describe("the queue", () => {
  const item = (n: number) => ({ message_id: `m${String(n).padStart(3, "0")}`, version_id: V1 });

  it("merges into the waiting row of the same sender and class, up to what one control holds", async () => {
    // The bound is the control's capacity, never the reader's 200: a request
    // of 200 items was one no control could carry, refused at its plan.
    const per = retryRequestItemsPerControl(dmControlCapacity("retry.request"));
    // Every field at its bound, the widest item 64 + 40 characters: 2 (`dm-control-bounds`).
    expect(per).toBe(2);
    const placed = await f.db.runInTransaction(async tx => {
      const a = await queue.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass: "session",
        items: Array.from({ length: per + 1 }, (_, i) => item(i)),
        userActionAt: null,
      });
      const b = await queue.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass: "session",
        items: [item(per + 1)],
        userActionAt: NOW,
      });
      const c = await queue.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass: "prekey",
        items: [item(900)],
        userActionAt: null,
      });
      return [a, b, c];
    });
    const rows = requestRows();
    // MUTATION (the bound 200): one row of per + 1 items, a request no control holds.
    expect(rows.map(r => [r.class, r.items.length, r.user_action_at])).toEqual(
      expect.arrayContaining([
        ["prekey", 1, null],
        ["session", per, null],
        ["session", 2, NOW],
      ]),
    );
    expect(rows).toHaveLength(3);
    // The second note joined the row with room, and nothing else.
    expect(placed[1].map(p => p.items.length)).toEqual([1]);
    const partial = rows.find(r => r.class === "session" && r.user_action_at === NOW);
    expect(placed[1][0].requestId).toBe(partial?.request_id);
  });

  it("never adds to a row the flusher has already tried", async () => {
    await f.db.runInTransaction(tx =>
      queue.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass: "session",
        items: [item(1)],
        userActionAt: null,
      }),
    );
    f.raw
      .prepare(`UPDATE outbox SET attempts = 1 WHERE op IN (?, ?)`)
      .run(DM_CONTROL_OP, GROUP_CONTROL_OP);
    await f.db.runInTransaction(tx =>
      queue.note(tx, {
        conversationId: "dm",
        senderUserId: "bob",
        retryClass: "session",
        items: [item(2)],
        userActionAt: null,
      }),
    );
    // MUTATION: added to a tried row — what the flusher sends was read before.
    expect(
      requestRows()
        .map(r => r.items.map(i => i.message_id))
        .sort(),
    ).toEqual([["m001"], ["m002"]]);
  });
});

describe("a newer version not sealed to this device", () => {
  it("is asked for while the opened copy keeps its text, and is moot once the row moves past it", async () => {
    message("m1", "dm");
    f.raw.prepare(`UPDATE messages SET server_seq = 5 WHERE message_id = 'm1'`).run();
    await f.db.runInTransaction(tx =>
      retries.notePendingVersion(
        {
          messageId: "m1",
          versionId: V2,
          reason: "not-addressed-to-this-device",
          seq: 9,
          editedAt: T_SHUT,
        },
        T_SHUT,
        tx,
      ),
    );
    // MUTATION: only the open state read — the edit never reaches this device.
    expect(
      (await retries.candidates(T_BEFORE, T_BEFORE)).map(c => [c.message_id, c.version_id]),
    ).toEqual([["m1", V2]]);
    expect((await evaluate()).asked).toBe(1);
    expect(requestRows()[0]).toMatchObject({ class: "address" });
    expect(requestRows()[0].items).toEqual([{ message_id: "m1", version_id: V2 }]);

    message("m2", "dm");
    f.raw.prepare(`UPDATE messages SET server_seq = 12 WHERE message_id = 'm2'`).run();
    await f.db.runInTransaction(tx =>
      retries.notePendingVersion(
        {
          messageId: "m2",
          versionId: V2,
          reason: "not-addressed-to-this-device",
          seq: 9,
          editedAt: T_SHUT,
        },
        T_SHUT,
        tx,
      ),
    );
    // A later version opened here since: nothing to ask.
    expect((await retries.candidates(T_BEFORE, T_BEFORE)).map(c => c.message_id)).not.toContain(
      "m2",
    );
  });

  it("is never landed over a version the row moved to since, and is gone once landed", async () => {
    const V3 = "c".repeat(32);
    const messages = new MessageRepository(f.db as never);
    message("m1", "dm");
    f.raw.prepare(`UPDATE messages SET server_seq = 5 WHERE message_id = 'm1'`).run();
    await f.db.runInTransaction(tx =>
      retries.notePendingVersion(
        {
          messageId: "m1",
          versionId: V2,
          reason: "not-addressed-to-this-device",
          seq: 9,
          editedAt: T_SHUT,
        },
        T_SHUT,
        tx,
      ),
    );
    expect(await f.db.runInTransaction(tx => retries.pendingVersion("m1", tx))).toMatchObject({
      version_id: V2,
    });
    // The live apply lands a later edit, sealed to this device.
    f.raw
      .prepare(`UPDATE messages SET version_id = ?, server_seq = 10 WHERE message_id = 'm1'`)
      .run(V3);
    // MUTATION: the pending row read without the row's place — the answer for
    // the older edit lands, and moves the row back to older text.
    expect(await f.db.runInTransaction(tx => retries.pendingVersion("m1", tx))).toBeNull();
    // MUTATION: the advance without the seq guard.
    const back = await f.db.runInTransaction(tx =>
      messages.advanceToResentVersion(
        { messageId: "m1", fromVersionId: V3, toVersionId: V2, editedAt: T_SHUT, seq: 9 },
        tx,
      ),
    );
    expect(back).toBe(false);
    expect(f.raw.prepare(`SELECT version_id FROM messages WHERE message_id = 'm1'`).get()).toEqual({
      version_id: V3,
    });

    message("m3", "dm");
    f.raw.prepare(`UPDATE messages SET server_seq = 5 WHERE message_id = 'm3'`).run();
    await f.db.runInTransaction(tx =>
      retries.notePendingVersion(
        {
          messageId: "m3",
          versionId: V2,
          reason: "not-addressed-to-this-device",
          seq: 9,
          editedAt: T_SHUT,
        },
        T_SHUT,
        tx,
      ),
    );
    const forward = await f.db.runInTransaction(tx =>
      messages.advanceToResentVersion(
        { messageId: "m3", fromVersionId: V1, toVersionId: V2, editedAt: T_SHUT, seq: 9 },
        tx,
      ),
    );
    expect(forward).toBe(true);
    expect(
      f.raw.prepare(`SELECT version_id, server_seq FROM messages WHERE message_id = 'm3'`).get(),
    ).toEqual({
      version_id: V2,
      server_seq: 9,
    });
    // MUTATION: the pending row kept — it is asked for again, though it landed.
    expect(
      f.raw.prepare(`SELECT 1 FROM message_pending_versions WHERE message_id = 'm3'`).get(),
    ).toBeUndefined();
  });
});

describe("what lifts the presence rule", () => {
  it("a user's action — never past a block", async () => {
    message("m1", "dm");
    await shut("m1", "prekey-gone");
    // MUTATION: the block inside the presence check only — opening a blocked
    // chat tells the other side this device is running.
    expect(await evaluate({ blocked: true, userAction: "dm" })).toMatchObject({
      asked: 0,
      withoutPresence: 1,
    });
  });

  it("for a few minutes, not for as long as the row waits", async () => {
    const key = nacl.sign.keyPair();
    const wire = (at: string | null, nowMs: number) =>
      signRetryRequest(
        {
          request_id: V1,
          conversation_id: "dm",
          sender_user_id: "bob",
          class: "session",
          items: [],
          user_action_at: at,
        },
        {
          userId: "me",
          loadDevice: async () => ({
            deviceId: "pixel-me",
            secretKey: key.secretKey,
            suite: CURRENT_SUITE.id,
          }),
          requestedAtIso: () => NOW,
          deviceNowMs: () => nowMs,
        },
      );
    expect((await wire(NOW, Date.parse(NOW) + 60_000)).user_action).toBe(true);
    // MUTATION: the flag kept — a tap goes out hours later, after the user
    // turned incognito on.
    expect((await wire(NOW, Date.parse(NOW) + 11 * 60_000)).user_action).toBe(false);
    expect((await wire(null, Date.parse(NOW))).user_action).toBe(false);
  });
});

describe("asking again", () => {
  it("never on the word of a lagging read: the transaction checks what was asked", async () => {
    message("m1", "dm");
    await shut("m1", "prekey-gone");
    expect((await evaluate()).asked).toBe(1);
    // The candidates read again as if the commit were not visible yet.
    const stale = await retries.candidates(T_BEFORE, T_BEFORE);
    const lagging = Object.assign(Object.create(retries), {
      candidates: async () =>
        stale.length > 0
          ? stale
          : [
              {
                message_id: "m1",
                version_id: V1,
                conversation_id: "dm",
                sender_id: "bob",
                reason: "prekey-gone",
                detail: "prekey-gone",
                first_recorded_at: T_SHUT,
                held: null,
              },
            ],
    });
    const result = await evaluateRetries(
      { nowIso: NOW, userAction: null },
      {
        db: f.db,
        selfUserId: "me",
        retries: lagging,
        barrier,
        requests: queue,
        presenceShared: async () => true,
        blockedWith: async () => false,
        isConversationClosed,
      },
    );
    // MUTATION: no check in the transaction — the same version under a second
    // request, which reopens the server's owed session.
    expect(result.asked).toBe(0);
    expect(requestRows()).toHaveLength(1);
  });
});

describe("what a waiting version asks for", () => {
  it("a reopen alone, when the roster was checked and the reopen failed", async () => {
    message("m1", "dm");
    await shut("m1", "no-session");
    await barrier.note(SELF, "synced", T_AFTER);
    await barrier.note(SELF, "mailbox-drained", T_AFTER);
    await barrier.note("bob", "roster-checked", T_AFTER);
    // MUTATION: a roster fetch for a failed reopen — a fetch every 30 s for
    // as long as the reopen keeps failing.
    expect((await evaluate()).needs).toEqual({
      rosters: [],
      reopens: ["bob"],
      conversations: [],
      catchUp: false,
    });
  });

  it("what is asked is checked again inside the transaction that queues it", async () => {
    message("m1", "dm");
    await f.db.runInTransaction(tx =>
      retries.markAsked(
        {
          items: [{ message_id: "m1", version_id: V1 }],
          conversationId: "dm",
          senderUserId: "bob",
          retryClass: "prekey",
          requestId: "r1",
        },
        NOW,
        tx,
      ),
    );
    // MUTATION: the candidates' word taken — read on a lagging connection,
    // they can name what the previous evaluation just asked.
    expect(
      await f.db.runInTransaction(tx =>
        retries.notAskedIn(
          [
            { message_id: "m1", version_id: V1 },
            { message_id: "m1", version_id: V2 },
          ],
          T_BEFORE,
          tx,
        ),
      ),
    ).toEqual([{ message_id: "m1", version_id: V2 }]);
  });
});

describe("signing a request", () => {
  it("is this device's signature over the server's bytes, at the time of the attempt", async () => {
    const key = nacl.sign.keyPair();
    const payload = {
      request_id: V1,
      conversation_id: "dm",
      sender_user_id: "bob",
      class: "session" as const,
      items: [{ message_id: "m1", version_id: V2 }],
      user_action_at: NOW,
    };
    const wire = await signRetryRequest(payload, {
      userId: "me",
      loadDevice: async () => ({
        deviceId: "pixel-me",
        secretKey: key.secretKey,
        suite: CURRENT_SUITE.id,
      }),
      requestedAtIso: () => NOW,
      deviceNowMs: () => Date.parse(NOW),
    });
    expect(wire).toMatchObject({
      request_id: V1,
      sender_device_id: "pixel-me",
      requested_at: NOW,
      user_action: true,
    });
    const bytes = retryRequestBytes({
      suite: CURRENT_SUITE.id,
      requestId: V1,
      userId: "me",
      deviceId: "pixel-me",
      conversationId: "dm",
      senderUserId: "bob",
      retryClass: "session",
      items: payload.items,
      requestedAt: NOW,
    });
    expect(nacl.sign.detached.verify(bytes, fromBase64(wire.sig as string), key.publicKey)).toBe(
      true,
    );
  });
});

describe("what this device answered, as a sender", () => {
  it("is answered once, and an answer whose row failed may be given again", async () => {
    const answers = new RetryAnswerRepository(f.db as never);
    message("m1", "dm", "me");
    const rec = {
      messageId: "m1",
      versionId: V1,
      requesterDeviceId: "pixel-b",
      requesterUserId: "bob",
      requestId: "r1",
      kind: "resend" as const,
    };
    await f.db.runInTransaction(tx => answers.record(rec, NOW, tx));
    expect(await f.db.runInTransaction(tx => answers.answered("m1", V1, "pixel-b", tx))).toBe(true);
    // MUTATION: keyed without the device — one device's answer silences another's request.
    expect(await f.db.runInTransaction(tx => answers.answered("m1", V1, "tablet-b", tx))).toBe(
      false,
    );
    expect(
      await answers.forget([{ message_id: "m1", version_id: V1, requester_device_id: "pixel-b" }]),
    ).toBe(1);
    expect(await f.db.runInTransaction(tx => answers.answered("m1", V1, "pixel-b", tx))).toBe(
      false,
    );
  });

  it("repairs a session with one device once a minute, three times a day", async () => {
    const answers = new RetryAnswerRepository(f.db as never);
    const t0 = Date.parse(NOW);
    const may = (at: number) =>
      f.db.runInTransaction(tx => answers.mayResetSession("bob", "pixel-b", at, tx));
    expect(await may(t0)).toBe(true);
    await f.db.runInTransaction(tx =>
      answers.recordReset("bob", "pixel-b", new Date(t0).toISOString(), tx),
    );
    // MUTATION: no minute bound — a requester resets this device's session in a loop.
    expect(await may(t0 + 30_000)).toBe(false);
    expect(await may(t0 + 61_000)).toBe(true);
    for (const k of [1, 2]) {
      await f.db.runInTransaction(tx =>
        answers.recordReset("bob", "pixel-b", new Date(t0 + k * 120_000).toISOString(), tx),
      );
    }
    // MUTATION: no daily bound.
    expect(await may(t0 + 10 * 60_000)).toBe(false);
    expect(await may(t0 + 25 * 60 * 60_000)).toBe(true);
  });

  it("knows which roster of an account it held at a time", async () => {
    const answers = new RetryAnswerRepository(f.db as never);
    for (const [v, at] of [
      [1, "2026-10-01T00:00:00.000Z"],
      [2, "2026-10-10T00:00:00.000Z"],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO roster_held_versions (user_id, roster_version, held_from) VALUES ('bob', ?, ?)`,
        )
        .run(v, at);
    }
    expect(await answers.heldVersionAt("bob", "2026-09-30T00:00:00.000Z")).toBeNull();
    expect(await answers.heldVersionAt("bob", "2026-10-05T00:00:00.000Z")).toBe(1);
    expect(await answers.heldVersionAt("bob", NOW)).toBe(2);
  });
});

describe("when a roster version was first held", () => {
  it("is written when the roster lands, and kept when the same version lands again", async () => {
    const { PeerTrustRepository } = await import("@/data/repositories/PeerTrustRepository");
    const trust = new PeerTrustRepository(f.db as never);
    const row = (version: number, fetchedAt: string) => ({
      peer_user_id: "bob",
      roster_version: version,
      roster_blob: "{}",
      account_sig: "s",
      cosig: "c",
      expires_at: "2026-12-01T00:00:00.000Z",
      fetched_at: fetchedAt,
    });
    await f.db.runInTransaction(tx => trust.acceptRoster(row(1, "2026-10-01T00:00:00.000Z"), tx));
    await f.db.runInTransaction(tx => trust.acceptRoster(row(2, "2026-10-10T00:00:00.000Z"), tx));
    // An older one served later lands nothing, and records nothing.
    await f.db.runInTransaction(tx => trust.acceptRoster(row(1, "2026-10-12T00:00:00.000Z"), tx));
    // MUTATION: not written — every message to a device never sealed to is
    // declined, "no roster then".
    expect(
      f.raw
        .prepare(
          `SELECT roster_version, held_from FROM roster_held_versions ORDER BY roster_version`,
        )
        .all(),
    ).toEqual([
      { roster_version: 1, held_from: "2026-10-01T00:00:00.000Z" },
      { roster_version: 2, held_from: "2026-10-10T00:00:00.000Z" },
    ]);
  });
});
