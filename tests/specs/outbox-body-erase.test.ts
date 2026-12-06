/**
 * A message's body never outlives its send in the outbox.
 *
 * A send or an edit row carries the message's own copy (`self_sealed`, a queued seal's
 * `seal.self_sealed`, a sealed edit's `own_copy`), and once sealed or planned the ciphertext and
 * the event sealed under this device's key. A SYNCED row lives SYNCED_RETENTION_MS (7 days) for
 * what reads its ids, so the body of a message the user deleted stayed on the device for up to a
 * week. Now: the settle (SYNCED, or refused for good) erases the body, except while a group row's
 * jobs wait for a door (it seals from its plan again when the door arrives); and the erase of a
 * deleted message erases every settled row's body for it, the waiting jobs with it. A deleted own
 * message leaves no body anywhere in the database.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { BODY_ROW, OutboxRepository } from "@/data/repositories/OutboxRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { DM_SEND_OP } from "@/core/use-cases/dm/sendDm";
import { DM_EDIT_OP } from "@/core/use-cases/dm/editDm";
import { GRP_EDIT_OP, GRP_SEND_OP, readdressKeyPrefix } from "@/core/use-cases/groups/grpPlanners";
import { QUEUED_EDIT_OP, QUEUED_SEND_OP } from "@/core/use-cases/messages/queuedSend";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import { RETRY_RESEND_DEPOSIT } from "@/infrastructure/sync/retryAnswers";
import { editIdempotencyKey } from "@/shared/editState";
import { setMediaAccount } from "@/shared/mediaPaths";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "me";
const T0 = "2026-11-23T10:00:00.000Z";
/** The body, as every form it rests in carries it: what no byte of the database may hold. */
const CANARY = "anc3:walnut-body-canary";

let db: TestDb;
let repo: OutboxRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new OutboxRepository(db as never, ME);
  setMediaAccount(ME);
});
afterEach(() => {
  db.close();
  setMediaAccount(null);
});

let n = 0;
function row(
  op: string,
  key: string,
  payload: Record<string, unknown>,
  status: "PENDING" | "INFLIGHT" | "SYNCED" | "FAILED" = "INFLIGHT",
  terminal = 0,
): string {
  const id = `o${++n}`;
  db.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, conversation_id,
                           enqueued_at, user_id, terminal, synced_at)
       VALUES (?, ?, ?, ?, ?, 'c1', ?, ?, ?, ?)`,
    )
    .run(
      id,
      op,
      key,
      JSON.stringify(payload),
      status,
      T0,
      ME,
      terminal,
      status === "SYNCED" ? T0 : null,
    );
  return id;
}

const payloadOf = (id: string) =>
  JSON.parse(
    (
      db.raw.prepare(`SELECT payload FROM outbox WHERE outbox_id = ?`).get(id) as {
        payload: string;
      }
    ).payload,
  ) as Record<string, unknown>;

/** The plan a delivery row carries once planned (`DepositScheduler.planRow`). */
const planned = {
  type: "message.new",
  event_id: "e1",
  conversation_id: "c1",
  body_sealed: CANARY,
  peers: ["bob"],
  own_copy: true,
  to_device: null,
};

function dmSend(messageId = "m1", status: "INFLIGHT" | "SYNCED" = "INFLIGHT"): string {
  return row(
    DM_SEND_OP,
    messageId,
    {
      message_id: messageId,
      conversation_id: "c1",
      peer_user_id: "bob",
      sender_id: ME,
      version_id: "v1",
      sent_at: T0,
      self_sealed: CANARY,
      position: 4,
      planned,
    },
    status,
  );
}

function awaitingJob(outboxId: string): void {
  db.raw
    .prepare(
      `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device, mailbox_id,
                                 own_copy, not_before_ms, state, awaiting_since_ms, class)
       VALUES (?, ?, 'carol', '', '', 0, 0, 'AWAITING_DOOR', 1, 'group')`,
    )
    .run(`j-${outboxId}`, outboxId);
}

/** Every text value of every table: the canary is in none of them. */
function canaryAnywhere(): string[] {
  const tables = db.raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all() as Array<{ name: string }>;
  const hits: string[] = [];
  for (const { name } of tables) {
    for (const r of db.raw.prepare(`SELECT * FROM "${name}"`).all() as Array<
      Record<string, unknown>
    >) {
      if (JSON.stringify(r).includes(CANARY.slice(5))) hits.push(name);
    }
  }
  return hits;
}

describe("a settled send or edit row keeps no body", () => {
  it("names every op that carries a body by the ops' own constants", () => {
    const sql = BODY_ROW("o");
    for (const op of [
      DM_SEND_OP,
      DM_EDIT_OP,
      GRP_SEND_OP,
      GRP_EDIT_OP,
      QUEUED_SEND_OP,
      QUEUED_EDIT_OP,
      DM_CONTROL_OP,
      RETRY_RESEND_DEPOSIT,
    ]) {
      expect(sql).toContain(`'${op}'`);
    }
  });

  it("markSynced erases the own copy and the plan's sealed event, and keeps the ids", async () => {
    const id = dmSend();
    await repo.markSynced(id);
    const p = payloadOf(id);
    // MUTATION: markSynced only flips status — the own copy rests 7 days in a SYNCED row.
    expect(p.self_sealed).toBeUndefined();
    expect((p.planned as Record<string, unknown>).body_sealed).toBeUndefined();
    expect(p.body_erased).toBe(true);
    // What a settled row is read for stays: the ids, the version, the position, the plan's peers.
    expect(p).toEqual(expect.objectContaining({ message_id: "m1", version_id: "v1", position: 4 }));
    expect((p.planned as Record<string, unknown>).peers).toEqual(["bob"]);
  });

  it("a public group's sealed send and edit lose the seal, the ciphertext, the own copy and the metadata", async () => {
    const send = row(QUEUED_SEND_OP, "m1", {
      message_id: "m1",
      conversation_id: "c1",
      metadata: CANARY,
      encrypted_content: CANARY,
      seal: { self_sealed: CANARY },
    });
    const edit = row(QUEUED_EDIT_OP, editIdempotencyKey("m1", "v2"), {
      message_id: "m1",
      conversation_id: "c1",
      edit_nonce: "v2",
      encrypted_content: CANARY,
      own_copy: CANARY,
    });
    await repo.markSynced(send);
    await repo.markSynced(edit);
    for (const id of [send, edit]) {
      expect(JSON.stringify(payloadOf(id))).not.toContain(CANARY);
      expect(payloadOf(id).message_id).toBe("m1");
    }
  });

  it("a refusal for good erases it too; a parked row (sent again at boot) keeps it", async () => {
    const refused = dmSend("m1");
    const parked = dmSend("m2");
    await repo.markFailed(refused, "SEND_REFUSED: x");
    await repo.markParked(parked, "out of attempts");
    expect(JSON.stringify(payloadOf(refused))).not.toContain(CANARY);
    // MUTATION: the parked row erased — the boot resends a message with no body.
    expect(payloadOf(parked).self_sealed).toBe(CANARY);
  });

  it("a group row SYNCED with a job waiting for a door keeps its body until it settles again", async () => {
    const id = row(GRP_SEND_OP, "m1", {
      message_id: "m1",
      conversation_id: "c1",
      sender_id: ME,
      version_id: "v1",
      sent_at: T0,
      self_sealed: CANARY,
      planned,
    });
    awaitingJob(id);
    await repo.markSynced(id);
    // MUTATION: erased under a waiting job — the revived row cannot seal from its plan.
    expect(payloadOf(id).self_sealed).toBe(CANARY);
    // The door came, the job went on and the row settled for good.
    db.raw.prepare(`DELETE FROM deposit_jobs WHERE outbox_id = ?`).run(id);
    await repo.markSynced(id);
    expect(JSON.stringify(payloadOf(id))).not.toContain(CANARY);
  });

  it("a contact's resend loses its bound body; another device mail keeps its own", async () => {
    const resend = row(DM_CONTROL_OP, "r1", {
      type: RETRY_RESEND_DEPOSIT,
      peer_user_id: "bob",
      body: { message_id: "m1", version_id: "v1", self_sealed: CANARY },
    });
    const other = row(DM_CONTROL_OP, "r2", {
      type: "profile.grant",
      body: { self_sealed: "anc3:profile-mail" },
    });
    await repo.markSynced(resend);
    await repo.markSynced(other);
    expect(JSON.stringify(payloadOf(resend))).not.toContain(CANARY);
    expect((payloadOf(other).body as Record<string, unknown>).self_sealed).toBe(
      "anc3:profile-mail",
    );
  });
});

describe("the erase of a deleted own message leaves no body anywhere, the outbox included", () => {
  function seedMessage(): void {
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at,
                               server_seq, created_seq)
         VALUES ('m1', 'c1', ?, ?, ?, 5, 5)`,
      )
      .run(ME, CANARY, T0);
  }

  it("every settled send, edit, re-address and resend of it; its waiting jobs go too", async () => {
    seedMessage();
    // Settled before this build erased at settle (or SYNCED under a waiting job): bodies in place.
    const send = row(
      GRP_SEND_OP,
      "m1",
      { message_id: "m1", self_sealed: CANARY, planned },
      "SYNCED",
    );
    awaitingJob(send);
    const readdress = row(
      GRP_SEND_OP,
      `${readdressKeyPrefix("m1")}v1:carol`,
      { message_id: "m1", self_sealed: CANARY },
      "SYNCED",
    );
    const dmEdit = row(
      DM_EDIT_OP,
      editIdempotencyKey("m1", "v2"),
      { message_id: "m1", self_sealed: CANARY },
      "FAILED",
      1,
    );
    const grpEdit = row(
      GRP_EDIT_OP,
      editIdempotencyKey("m1", "v3"),
      { message_id: "m1", self_sealed: CANARY },
      "SYNCED",
    );
    const resend = row(
      DM_CONTROL_OP,
      "r1",
      { type: RETRY_RESEND_DEPOSIT, body: { message_id: "m1", self_sealed: CANARY } },
      "SYNCED",
    );
    // Another message's row is not touched.
    const other = row(
      DM_SEND_OP,
      "m10",
      { message_id: "m10", self_sealed: "anc3:another-message" },
      "SYNCED",
    );

    const messages = new MessageRepository(db as never);
    await db.runInTransaction(tx => messages.deleteFromSync("m1", T0, 9, tx as never));

    // MUTATION: the erase leaves the outbox alone — the deleted text rests in a SYNCED row.
    expect(canaryAnywhere()).toEqual([]);
    for (const id of [send, readdress, dmEdit, grpEdit, resend])
      expect(payloadOf(id).body_erased).toBe(true);
    // A deleted message is not delivered when a door arrives.
    expect(
      (db.raw.prepare(`SELECT COUNT(*) AS n FROM deposit_jobs`).get() as { n: number }).n,
    ).toBe(0);
    expect(payloadOf(other).self_sealed).toBe("anc3:another-message");
    expect(db.emitted.map(e => e.topic)).toContain("db.erasure_checkpoint_owed");
  });

  it("a row still on its way is left to its own settle, which erases it", async () => {
    seedMessage();
    const inflight = dmSend("m1", "INFLIGHT");
    const messages = new MessageRepository(db as never);
    await db.runInTransaction(tx => messages.deleteFromSync("m1", T0, 9, tx as never));
    // The planner reads it, finds the message deleted, and settles it moot.
    expect(payloadOf(inflight).self_sealed).toBe(CANARY);
    await repo.markSynced(inflight);
    expect(canaryAnywhere()).toEqual([]);
  });
});
