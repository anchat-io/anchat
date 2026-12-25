/**
 * A direct message that arrives before its chat is laid on this device is kept, not dropped.
 *
 * A returning device opens its mailbox before it reads what its siblings changed meanwhile:
 * a chat accepted on another phone (or a request still hidden while its requester's tier is
 * judged) is not laid here yet when the peer's first messages are opened. Their session has
 * already stepped, so the opened event is the only copy there is: it was dropped and the chat
 * appeared later without them. It is now kept (`dm-pending`), sealed like every opened wait,
 * and applied in the wake of the transaction that lays the conversation; from an account with
 * no relation here it is dropped by name, as before.
 *
 * The DM appliers and the waiting rows over real SQLite (applier seam as `dm-content-plane`);
 * the release by `projectDm`, the bound, and the migration that admits the new reason.
 */
import { DatabaseSync } from "node:sqlite";
import { dmContentAppliers } from "@/infrastructure/delivery/dmEventApplier";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { newContact } from "@/infrastructure/delivery/doorKeeper";
import { encodeDmMessage, decodeDmEvent } from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  CONTACT_WAITS_DUE,
  makeRoomForDmPending,
  releaseDmWaits,
} from "@/data/repositories/DepositWaitingRepository";
import { projectDm } from "@/core/use-cases/dm/dmRelation";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const STRANGER = "55555555-5555-4555-8555-555555555555";
const DM = "33333333-3333-4333-8333-333333333333";
const OTHER_DM = "44444444-4444-4444-8444-444444444444";
const NOW_MS = Date.parse("2026-10-28T10:00:05.000Z");
const DEPOSITED_MIN = Math.floor(NOW_MS / 60_000);

let f: LocalDbFixture;
let warn: jest.SpyInstance;

beforeEach(async () => {
  f = await makeLocalDb();
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

const appliers = () =>
  new Map(
    dmContentAppliers({
      selfUserId: () => ME,
      infra: () =>
        ({
          messageRepo: new MessageRepository(f.db as never),
          receiptRepo: new MessageReceiptRepository(f.db as never),
          reactionRepo: new MessageReactionRepository(f.db as never),
          messagePinRepo: new MessagePinRepository(f.db as never),
          participantRepo: new ConversationParticipantRepository(f.db as never),
        }) as never,
    }),
  );

const position = NOW_MS * POSITION_PER_MS + 5;
const messageBody = (messageId: string, sender = PEER, conversationId = DM) =>
  encodeDmMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: sender,
      conversationId,
      messageId,
      versionId: "b".repeat(32),
      purpose: "message",
      sentAtMs: Math.floor(position / POSITION_PER_MS),
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "hello",
      position,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

async function deliver(sender: string, conversationId = DM, id = "m-1") {
  return f.db.runInTransaction(tx =>
    appliers()
      .get("message.new")!
      .apply(
        {
          type: "message.new",
          eventId: "e".repeat(32),
          depositKind: 0x02,
          body: decodeDmEvent(messageBody(id, sender, conversationId), 1),
          sender: { userId: sender, deviceId: "dev-1" },
          depositedMin: DEPOSITED_MIN,
          mailboxSeq: 1,
        },
        tx,
      ),
  );
}

function contact(peer: string, state: "requested_in" | "active" | "closed") {
  const body = newContact({
    conversationId: DM,
    generation: 1,
    state,
    at: NOW_MS,
    previous: null,
  });
  f.raw
    .prepare(
      `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
       VALUES (?, 'contact', ?, 1, 1, 1, ?, 0)`,
    )
    .run(`r-${peer}`, peer, JSON.stringify(body));
}

const dropped = (reason: string) =>
  warn.mock.calls.some(([name, fields]) => name === "dm.event_dropped" && fields.reason === reason);

function keep(id: string, conversationId: string, seq: number, sender = PEER, nextTry = 9e15) {
  f.raw
    .prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES (?, ?, 1, 'opened', NULL, ?, ?, 'dm-pending', ?, 1)`,
    )
    .run(
      id,
      seq,
      JSON.stringify({ sealed_event: "x", dm_conversation: conversationId }),
      sender,
      nextTry,
    );
}

const due = (now: number) =>
  (
    f.raw
      .prepare(`SELECT wait_id FROM deposits_waiting WHERE next_try_ms <= ? ORDER BY mailbox_seq`)
      .all(now) as Array<{ wait_id: string }>
  ).map(r => r.wait_id);

describe("an event for a chat this device does not hold yet", () => {
  it("is kept when its sender has a relation here that is not closed", async () => {
    contact(PEER, "requested_in");
    const answer = await deliver(PEER);
    // MUTATION: dropped — the first messages of a chat accepted on a sibling are lost here.
    expect(answer).toEqual({ park: "dm-pending", dmConversation: DM });
    expect(dropped("DM_UNKNOWN_CONVERSATION")).toBe(false);
  });

  it("is kept when it is this account's own copy", async () => {
    expect(await deliver(ME)).toEqual({ park: "dm-pending", dmConversation: DM });
  });

  it("is dropped by name from an account with no relation here, as before", async () => {
    // MUTATION: kept for anyone — any readable stranger fills the device for 30 days.
    expect(await deliver(STRANGER)).toBeUndefined();
    expect(dropped("DM_UNKNOWN_CONVERSATION")).toBe(true);
  });

  it("is dropped by name from a relation that is closed", async () => {
    contact(PEER, "closed");
    expect(await deliver(PEER)).toBeUndefined();
    expect(dropped("DM_UNKNOWN_CONVERSATION")).toBe(true);
  });

  it("this account's own copy is dropped when a contact record says the chat was closed", async () => {
    contact(PEER, "closed");
    // MUTATION: not read — an own copy of a chat closed on a sibling and never laid here is kept
    //   for 30 days and never released.
    expect(await deliver(ME)).toBeUndefined();
    expect(dropped("DM_UNKNOWN_CONVERSATION")).toBe(true);
  });

  it("is dropped when a co-member record says the chat ended, the peer still in a group", async () => {
    const body = {
      ...newContact({
        conversationId: `co-member:${PEER}`,
        generation: 1,
        state: "co_member",
        at: NOW_MS,
        previous: null,
      }),
      ended_conv: DM,
    };
    f.raw
      .prepare(
        `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
         VALUES ('r-co', 'contact', ?, 1, 1, 1, ?, 0)`,
      )
      .run(PEER, JSON.stringify(body));
    expect(await deliver(PEER)).toBeUndefined();
    expect(await deliver(ME)).toBeUndefined();
  });

  it("only the newest record counts: a chat closed in an older one and open again is kept", async () => {
    contact(PEER, "closed");
    f.raw
      .prepare(
        `INSERT INTO account_records_local (record_id, kind, key, epoch, version, set_at, body, deleted)
         VALUES ('r-peer-2', 'contact', ?, 2, 1, 2, ?, 0)`,
      )
      .run(
        PEER,
        JSON.stringify(
          newContact({
            conversationId: DM,
            generation: 2,
            state: "requested_in",
            at: NOW_MS,
            previous: null,
          }),
        ),
      );
    expect(await deliver(ME)).toEqual({ park: "dm-pending", dmConversation: DM });
  });
});

describe("laying the chat releases what was kept for it", () => {
  it("makes that chat's kept events due in the laying transaction, and only that chat's", async () => {
    keep("w-1", DM, 1);
    keep("w-2", DM, 2);
    keep("w-other", OTHER_DM, 3);
    const emitted: string[] = [];
    await f.db.runInTransaction(async tx => {
      const realEmit = tx.emit.bind(tx);
      tx.emit = ((name: string, ...rest: unknown[]) => {
        emitted.push(name);
        return (realEmit as (...a: unknown[]) => unknown)(name, ...rest);
      }) as never;
      await projectDm(tx, {
        selfUserId: ME,
        peerUserId: PEER,
        conversationId: DM,
        state: "active",
        at: new Date(NOW_MS).toISOString(),
      });
    });
    // MUTATION: not released — the kept messages wait out the retention and are lost.
    expect(due(Date.now())).toEqual(["w-1", "w-2"]);
    expect(emitted).toContain(CONTACT_WAITS_DUE);
  });

  it("releases nothing twice", async () => {
    keep("w-1", DM, 1);
    const first = await f.db.runInTransaction(tx => releaseDmWaits(tx, DM, 1_000));
    const again = await f.db.runInTransaction(tx => releaseDmWaits(tx, DM, 1_000));
    expect([first, again]).toEqual([1, 0]);
  });

  it("a kept event is never due by the clock alone", async () => {
    keep("w-1", DM, 1);
    // Ten minutes, a day: nothing asks it again before its chat is laid.
    expect(due(NOW_MS + 10 * 60_000)).toEqual([]);
    expect(due(NOW_MS + 24 * 3_600_000)).toEqual([]);
  });
});

describe("the bound per sender", () => {
  it("past the bound the sender's oldest kept event goes, and only that sender's", async () => {
    keep("w-1", DM, 1);
    keep("w-2", DM, 2);
    keep("w-3", DM, 3);
    keep("w-x", OTHER_DM, 4, STRANGER);
    const gone = await f.db.runInTransaction(tx => makeRoomForDmPending(tx, PEER, 3));
    // MUTATION: no bound — nothing goes.
    expect(gone).toEqual([1]);
    expect(
      (
        f.raw.prepare(`SELECT wait_id FROM deposits_waiting ORDER BY mailbox_seq`).all() as Array<{
          wait_id: string;
        }>
      ).map(r => r.wait_id),
    ).toEqual(["w-2", "w-3", "w-x"]);
  });
});

describe("the table admits the new reason, every row kept", () => {
  it("a database migrated before it keeps its waits through the rebuild", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    const before = LOCAL_MIGRATIONS.filter(m => m.version < 372);
    const rebuild = LOCAL_MIGRATIONS.filter(m => m.version >= 372);
    for (const m of before) db.exec(m.sql);
    db.prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES ('held-1', 7, 1, 'held', 'mbx', '{}', 'u', 'sender-unknown', 5, 2)`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
             payload, sender_user_id, reason, next_try_ms, created_ms)
           VALUES ('dm-1', 8, 1, 'opened', NULL, '{}', 'u', 'dm-pending', 5, 2)`,
        )
        .run(),
    ).toThrow(/CHECK/);
    for (const m of rebuild) db.exec(m.sql);
    expect(db.prepare(`SELECT wait_id, mailbox_id, reason FROM deposits_waiting`).all()).toEqual([
      { wait_id: "held-1", mailbox_id: "mbx", reason: "sender-unknown" },
    ]);
    db.prepare(
      `INSERT INTO deposits_waiting (wait_id, mailbox_seq, deposited_min, form, mailbox_id,
         payload, sender_user_id, reason, next_try_ms, created_ms)
       VALUES ('dm-1', 8, 1, 'opened', NULL, '{}', 'u', 'dm-pending', 5, 2)`,
    ).run();
    // The indexes are back.
    const indexes = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'deposits_waiting' ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map(r => r.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "idx_deposits_waiting_due",
        "idx_deposits_waiting_held",
        "idx_deposits_waiting_sender",
        "idx_deposits_waiting_woken",
      ]),
    );
  });
});
