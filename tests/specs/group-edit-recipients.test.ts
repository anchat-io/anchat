/**
 * An edit of a private group's message carries the whole new text, so it goes only to the
 * members who could have been sent the original: those ACCEPTED at the log rev the original
 * was first sealed at, and those invited at or before it and accepted since (whom the bounded
 * re-address sent it). Nobody invited after it. A device that cannot prove where the original
 * was sealed sends the edit to nobody and says so by name.
 *
 * REAL: the group log (`World`: applier, builder, writer over the TS double of the server), the
 * owner's device's SQLite, its `GroupLogStore`, the membership port the composition root wires
 * (`makeGroupMembershipSource`), the `grp.*` planners, the group content appliers, and the local
 * migration chain. STANDING IN: the chain's sealer (a counter), this device's own seal.
 */
import { DatabaseSync } from "node:sqlite";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";
import {
  EDIT_POSITION_UNKNOWN,
  GRP_EDIT_OP,
  GRP_SEND_OP,
  grpContentPlanners,
  grpEditPayload,
  grpSendPayload,
  type GrpContentOp,
} from "@/core/use-cases/groups/grpPlanners";
import { DmRowRefusedError, type GroupRowPlanner } from "@/infrastructure/delivery/interfaces";
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";
import { groupContentAppliers } from "@/infrastructure/delivery/groupEventApplier";
import { encodeGroupMessage, readGroupContent } from "@/data/crypto/v2/groupEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { AttachmentRepository } from "@/data/repositories/AttachmentRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { canEditMessage } from "@/shared/messageHelpers";
import { POSITION_PER_MS } from "@/infrastructure/delivery/dmClock";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { rowToDecryptedMessage } from "@/presentation/hooks/useMessages";
import { accountOf, CONV, World, type Device } from "../helpers/groupLogWorld";

const OWN = accountOf("own");
const M1 = accountOf("m1");
const M2 = accountOf("m2");
const NOW_MS = Date.parse("2026-11-12T10:00:05.000Z");
const SENT_AT = "2026-11-12T10:00:00.000Z";

const selfSealed = (text: string) =>
  `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;
const ownSeal = {
  async sealForSelf(text: string) {
    return selfSealed(text);
  },
  async openOwn(s: string) {
    return JSON.parse(Buffer.from(s.slice(5), "base64").toString());
  },
  async sealAttachmentKey(hex: string) {
    return hex;
  },
  async openAttachmentKey(s: string) {
    return s;
  },
};

beforeEach(() => {
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

function planners(d: Device): Map<GrpContentOp, GroupRowPlanner> {
  return new Map(
    grpContentPlanners({
      messageRepo: new MessageRepository(d.db as never),
      reactionRepo: new MessageReactionRepository(d.db as never),
      pinRepo: new MessagePinRepository(d.db as never),
      outbox: new OutboxRepository(d.db as never, d.account),
      directCrypto: ownSeal as never,
      now: () => NOW_MS,
      groupSealer: {
        async seal() {
          return { payload: new Uint8Array([1]), epoch: 1, messageNumber: 0 };
        },
      },
      membership: makeGroupMembershipSource({ store: d.store }),
      ownCardKey: async () => null,
    }),
  );
}

async function tailOf(d: Device): Promise<number> {
  const s = await d.db.runInTransaction(tx => d.store.load(CONV, tx));
  return s!.tailRev!;
}

/** The owner's own message, laid as the tap lays it, with the log rev given (or none). */
async function ownMessage(d: Device, id: string, logRev: number | null): Promise<void> {
  await d.db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
       content_type, encryption_version, sent_at, version_id, created_seq, server_seq, log_rev)
     VALUES (?, ?, ?, ?, 'TEXT', ?, ?, ?, 1, 1, ?)`,
    [
      id,
      CONV,
      OWN,
      selfSealed("hello"),
      GROUP_V2_ENCRYPTION_VERSION,
      SENT_AT,
      "a".repeat(32),
      logRev,
    ],
  );
}

async function queue(d: Device, op: GrpContentOp, payload: Record<string, unknown>) {
  const outbox = new OutboxRepository(d.db as never, d.account);
  const { outbox_id } = await d.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: `${op}:${Math.random()}`,
      conversation_id: CONV,
      payload,
    }),
  );
  return (await outbox.findById(outbox_id)) as OutboxRow;
}

const editRow = (d: Device, id: string, version = "b".repeat(32)) =>
  queue(
    d,
    GRP_EDIT_OP,
    grpEditPayload({
      message_id: id,
      conversation_id: CONV,
      sender_id: OWN,
      version_id: version,
      edited_at: "2026-11-12T10:00:04.000Z",
      self_sealed: selfSealed("fixed"),
    }),
  );

/** Both answers a scheduler can ask of an edit's planner: who it goes to, and the plan's peers. */
async function bothAnswers(d: Device, row: OutboxRow) {
  const p = planners(d).get(GRP_EDIT_OP)!;
  const recipients = await d.db.runInTransaction(tx => p.recipients(row, tx));
  const plan = await d.db.runInTransaction(tx => p.plan(row, tx));
  return {
    recipients: recipients.map(r => r.userId).sort(),
    peers: [...plan.peers].sort(),
    ownCopy: plan.ownCopy,
  };
}

async function join(w: World, user: "m1" | "m2"): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

describe("an edit reaches only the members who could read the original", () => {
  it("an edit goes to the members who were sent the original, and to no one invited after it", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    await ownMessage(own, "m-1", await tailOf(own));
    await join(w, "m2");
    const out = await bothAnswers(own, await editRow(own, "m-1"));
    // MUTATION: recipients from the head now — the member invited after the message reads
    //   the edit's whole text.
    expect(out.peers).toEqual([M1]);
    // This account's other devices hold the original: they get the edit.
    expect(out.ownCopy).toBe(true);
  });

  it("a member invited before the message and accepted after it receives the edit", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    await w.invite("own", "m2");
    await w.quiesce();
    await w.deliver("m2");
    const own = w.devices.get("own")!;
    // Sealed while m2 was invited: the re-address sent it the original on its accept.
    await ownMessage(own, "m-2", await tailOf(own));
    await w.accept("m2");
    await w.quiesce();
    const out = await bothAnswers(own, await editRow(own, "m-2"));
    // MUTATION: the floor branch dropped — m2 holds the original and never reads its edit.
    expect(out.peers).toEqual([M1, M2].sort());
  });

  it("the scheduler's recipients and the plan's peers are the same set", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    await ownMessage(own, "m-3", await tailOf(own));
    await w.invite("own", "m2");
    await w.quiesce();
    await w.deliver("m2");
    await ownMessage(own, "m-4", await tailOf(own));
    await w.accept("m2");
    await w.quiesce();
    for (const id of ["m-3", "m-4"]) {
      const out = await bothAnswers(
        own,
        await editRow(own, id, (id === "m-3" ? "3" : "4").repeat(32)),
      );
      // MUTATION: the reach applied in one of the two only — the edit is refused by one and
      //   sent by the other, or sent to half the members.
      expect(out.recipients).toEqual(out.peers);
    }
  });

  it("a member removed and invited again after the message does not receive its edit", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    await join(w, "m2");
    const own = w.devices.get("own")!;
    // Sent while m1 was a member: it read the original then.
    await ownMessage(own, "m-11", await tailOf(own));
    // Removed (its copy of the group erased), then asked back in after the message.
    await w.enqueue("own", { kind: "remove", userIds: [M1], ban: false });
    await w.quiesce();
    await join(w, "m1");
    const out = await bothAnswers(own, await editRow(own, "m-11"));
    // MUTATION: the seal's membership first — m1, asked back in after the message, reads the
    //   edit's whole text of something said before its new invite.
    expect(out.peers).toEqual([M2]);
    expect(out.recipients).toEqual(out.peers);
  });

  it("a member whose floor this device does not hold, but who was a member at the seal, receives it", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    await ownMessage(own, "m-5", await tailOf(own));
    // This device lost the record of m1's invite (its floor is unknown here).
    await own.db.execute(
      `DELETE FROM group_log_peers WHERE conversation_id = ? AND account_id = ?`,
      [CONV, M1],
    );
    const out = await bothAnswers(own, await editRow(own, "m-5"));
    // MUTATION: the seal's membership unread — a recipient of the original is left out.
    expect(out.peers).toEqual([M1]);
  });

  it("an edit of a message whose position this device cannot prove is refused by name and sent to nobody; the held text is restored", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    const repo = new MessageRepository(own.db as never);
    const p = planners(own).get(GRP_EDIT_OP)!;
    // No log rev on the row (a copy from another device received before it was kept).
    await ownMessage(own, "m-6", null);
    await own.db.runInTransaction(tx =>
      repo.editLocal("m-6", selfSealed("fixed"), "2026-11-12T10:00:04.000Z", "b".repeat(32), tx),
    );
    const row = await editRow(own, "m-6");
    // MUTATION: an unknown position falls back to every member — the edit reaches a member
    //   invited after the original.
    await expect(own.db.runInTransaction(tx => p.plan(row, tx))).rejects.toEqual(
      new DmRowRefusedError(GRP_EDIT_OP, EDIT_POSITION_UNKNOWN),
    );
    await expect(own.db.runInTransaction(tx => p.recipients(row, tx))).rejects.toBeInstanceOf(
      DmRowRefusedError,
    );
    // A rev this device holds no membership at (it anchored after the message): the same.
    await ownMessage(own, "m-7", 0);
    await own.db.execute(`DELETE FROM group_log_membership WHERE conversation_id = ? AND rev = 0`, [
      CONV,
    ]);
    const row7 = await editRow(own, "m-7");
    await expect(own.db.runInTransaction(tx => p.plan(row7, tx))).rejects.toBeInstanceOf(
      DmRowRefusedError,
    );
    // The refusal settles as any refusal does, by its own name: the text before the edit is back.
    await own.db.runInTransaction(tx =>
      p.onPeerJobsSettled(row, "refused", tx, EDIT_POSITION_UNKNOWN),
    );
    const after = await own.db.get<{
      encrypted_content: string;
      edit_state: string;
      edit_failed_reason: string;
    }>(
      `SELECT encrypted_content, edit_state, edit_failed_reason FROM messages WHERE message_id = 'm-6'`,
    );
    expect(after).toEqual({
      encrypted_content: selfSealed("hello"),
      edit_state: "FAILED",
      edit_failed_reason: EDIT_POSITION_UNKNOWN,
    });
  });
});

describe("the row's log position", () => {
  it("is written once, by the send and by the receive, and an edit never moves it", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    const logRevOf = async (id: string) =>
      (await own.db.get<{ log_rev: number | null }>(
        `SELECT log_rev FROM messages WHERE message_id = ?`,
        [id],
      ))!.log_rev;
    // The send: the plan writes the head it seals at.
    await own.db.execute(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at, version_id)
       VALUES ('m-8', ?, ?, ?, 'TEXT', ?, ?, ?)`,
      [CONV, OWN, selfSealed("hello"), GROUP_V2_ENCRYPTION_VERSION, SENT_AT, "a".repeat(32)],
    );
    const sealedAt = await tailOf(own);
    const send = await queue(
      own,
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-8",
        conversation_id: CONV,
        sender_id: OWN,
        version_id: "a".repeat(32),
        sent_at: SENT_AT,
        self_sealed: selfSealed("hello"),
      }),
    );
    await own.db.runInTransaction(tx => planners(own).get(GRP_SEND_OP)!.plan(send, tx));
    expect(await logRevOf("m-8")).toBe(sealedAt);
    // The head moves; an edit is planned at the new head and leaves the row's rev as it was.
    await join(w, "m2");
    expect(await tailOf(own)).toBeGreaterThan(sealedAt);
    const edit8 = await editRow(own, "m-8");
    await own.db.runInTransaction(tx => planners(own).get(GRP_EDIT_OP)!.plan(edit8, tx));
    // MUTATION: the edit's own head stored — the next edit reaches members invited since.
    expect(await logRevOf("m-8")).toBe(sealedAt);

    // The receive: a co-member's message keeps the rev its body names, its edit does not move it.
    const appliers = new Map(
      groupContentAppliers({
        infra: () =>
          ({
            messageRepo: new MessageRepository(own.db as never),
            attachmentRepo: new AttachmentRepository(own.db as never),
            directCrypto: ownSeal,
          }) as never,
        membership: makeGroupMembershipSource({ store: own.store }),
        selfUserId: OWN,
        onMessageCardKey: async () => undefined,
      }),
    );
    const position = NOW_MS * POSITION_PER_MS;
    const deliver = async (
      purpose: "message" | "edit",
      rev: number,
      at: number,
      version: string,
    ) => {
      const read = readGroupContent(
        encodeGroupMessage(
          {
            suite: CURRENT_SUITE.id,
            senderUserId: M1,
            conversationId: CONV,
            messageId: "m-9",
            versionId: version,
            purpose,
            sentAtMs: Math.floor(at / POSITION_PER_MS),
            addressed: [],
            rosterVersions: [],
          },
          {
            text: purpose,
            position: at,
            logAt: { rev, entryHash: "a".repeat(64) },
            meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
          },
        ),
      );
      await own.db.runInTransaction(tx =>
        appliers.get(read.type)!.apply(
          {
            type: read.type,
            eventId: "e".repeat(32),
            conversationId: CONV,
            position: at,
            depositKind: 0x20,
            body: read,
            sender: { userId: M1, deviceId: "d1" },
            sealedAtMs: NOW_MS,
            depositedMin: Math.floor(NOW_MS / 60_000),
            mailboxSeq: 1,
          },
          tx,
        ),
      );
    };
    await deliver("message", sealedAt, position, "d".repeat(32));
    // MUTATION: not kept on arrival — this account's own copy from another device is never
    //   editable here, and a co-member's row knows nothing of where it was sealed.
    expect(await logRevOf("m-9")).toBe(sealedAt);
    await deliver("edit", sealedAt + 5, position + 10, "e".repeat(32));
    expect(await logRevOf("m-9")).toBe(sealedAt);
    // A later arrival naming another rev (a replay, a re-address) leaves the first one.
    // MUTATION: overwritten on every arrival — the row's rev moves after it was kept.
    await own.db.runInTransaction(tx =>
      new MessageRepository(own.db as never).upsertFromSync(
        {
          message_id: "m-9",
          conversation_id: CONV,
          sender_id: M1,
          encrypted_content: selfSealed("again"),
          content_type: "TEXT",
          encryption_version: GROUP_V2_ENCRYPTION_VERSION,
          sent_at: SENT_AT,
          server_seq: position + 20,
          created_seq: position,
          server_timestamp: NOW_MS,
          version_id: "f".repeat(32),
          log_rev: sealedAt + 7,
        } as never,
        tx,
      ),
    );
    expect(await logRevOf("m-9")).toBe(sealedAt);
    // An edit of a row that knows no rev (laid before the rev was kept) names none either.
    await own.db.execute(`UPDATE messages SET log_rev = NULL WHERE message_id = 'm-9'`);
    // MUTATION: the edit's `logAt` kept — the row takes the edit's head, later than the original's.
    await deliver("edit", sealedAt + 5, position + 30, "1".repeat(32));
    expect(await logRevOf("m-9")).toBeNull();
  });

  it("a sent message, as the chat draws it, offers Edit", async () => {
    const w = new World();
    await w.create();
    await join(w, "m1");
    const own = w.devices.get("own")!;
    await own.db.execute(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
         content_type, encryption_version, sent_at, version_id)
       VALUES ('m-10', ?, ?, ?, 'TEXT', ?, ?, ?)`,
      [CONV, OWN, selfSealed("hello"), GROUP_V2_ENCRYPTION_VERSION, SENT_AT, "a".repeat(32)],
    );
    const send = await queue(
      own,
      GRP_SEND_OP,
      grpSendPayload({
        message_id: "m-10",
        conversation_id: CONV,
        sender_id: OWN,
        version_id: "a".repeat(32),
        sent_at: SENT_AT,
        self_sealed: selfSealed("hello"),
      }),
    );
    await own.db.runInTransaction(tx => planners(own).get(GRP_SEND_OP)!.plan(send, tx));
    const row = await new MessageRepository(own.db as never).findByIdEnriched("m-10");
    const drawn = rowToDecryptedMessage(row!, "hello");
    // MUTATION: the row's log position not carried to what the chat draws — no sent message of
    //   a private group is ever offered Edit.
    expect(drawn.log_rev).toBe(await tailOf(own));
    expect(canEditMessage(drawn, OWN, new Date(Date.parse(SENT_AT) + 60_000))).toBe(true);
  });

  it("the menu offers no edit where the use case would refuse it", () => {
    const base = {
      sender_id: OWN,
      content_type: "TEXT",
      deleted_at: null,
      sent_at: SENT_AT,
      encryption_version: GROUP_V2_ENCRYPTION_VERSION,
    };
    const now = new Date(Date.parse(SENT_AT) + 60_000);
    // MUTATION: not checked — the menu offers an edit the planner then refuses by name.
    expect(canEditMessage({ ...base, created_seq: 7, log_rev: null }, OWN, now)).toBe(false);
    expect(canEditMessage({ ...base, created_seq: 7, log_rev: 3 }, OWN, now)).toBe(true);
    // This device's own send not planned yet: its plan writes the rev before the edit's runs.
    expect(canEditMessage({ ...base, created_seq: null, log_rev: null }, OWN, now)).toBe(true);
    // Any other conversation is untouched.
    expect(
      canEditMessage({ ...base, encryption_version: 4, created_seq: 7, log_rev: null }, OWN, now),
    ).toBe(true);
  });
});

describe("the migration's backfill", () => {
  it("takes the first seal of a message this device sent, never an edit's head", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_MIGRATIONS_DDL);
    const at = LOCAL_MIGRATIONS.findIndex(m => m.name === "group_message_log_rev");
    expect(at).toBeGreaterThan(0);
    for (const m of LOCAL_MIGRATIONS.slice(0, at)) db.exec(m.sql);
    const msg = db.prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at,
         version_id, is_edited) VALUES (?, 'g', 'me', 'x', 't', ?, ?)`,
    );
    const key = db.prepare(
      `INSERT INTO group_message_keys (message_id, version_id, conversation_id, epoch,
         message_number, sealed_key, signing_public, group_state_hash, created_at, log_rev, log_hash)
       VALUES (?, ?, 'g', ?, 0, 'k', 's', 'h', ?, ?, 'aa')`,
    );
    // Sent here, then re-addressed to a joiner (the same version, the first send's rev kept).
    msg.run("sent", "v0", 0);
    key.run("sent", "v0", 1, "2026-11-01T00:00:00Z", 4);
    key.run("sent", "v0", 2, "2026-11-01T01:00:00Z", 4);
    // Sent here and edited here: the edit's key carries a later head.
    msg.run("edited", "v1", 1);
    key.run("edited", "v0", 1, "2026-11-01T00:00:00Z", 4);
    key.run("edited", "v1", 2, "2026-11-01T02:00:00Z", 9);
    // Sent from another device, edited here: only the edit's key is held.
    msg.run("copy", "v2", 1);
    key.run("copy", "v2", 1, "2026-11-01T03:00:00Z", 11);
    // Sent from another device, edited here and the edit refused: the row is back on the
    // original version, unedited, and holds only the refused edit's key.
    msg.run("refused", "v4", 0);
    key.run("refused", "v5", 1, "2026-11-01T04:00:00Z", 13);
    // Received, never sealed here.
    msg.run("received", "v3", 0);
    // A direct message: nothing of a group's.
    msg.run("dm", "v6", 0);
    db.exec(`CREATE TABLE touched (message_id TEXT);
      CREATE TRIGGER touched_log_rev AFTER UPDATE ON messages
      BEGIN INSERT INTO touched VALUES (new.message_id); END;`);
    db.exec(LOCAL_MIGRATIONS[at].sql);
    const touched = (
      db.prepare(`SELECT message_id FROM touched`).all() as Array<{
        message_id: string;
      }>
    ).map(r => r.message_id);
    // MUTATION: every unedited row rewritten — each DM and received row of the device is
    //   updated on the update, for nothing.
    expect(touched).not.toContain("dm");
    expect(touched).not.toContain("received");
    const revs = Object.fromEntries(
      (
        db.prepare(`SELECT message_id, log_rev FROM messages`).all() as Array<{
          message_id: string;
          log_rev: number | null;
        }>
      ).map(r => [r.message_id, r.log_rev]),
    );
    // MUTATION: the oldest key of any version — "refused" gets the edit's rev 13 and its next
    //   edit reaches every member invited between the original and that edit.
    // MUTATION: edited messages backfilled too — "copy" gets its edit's rev 11 the same way.
    expect(revs).toEqual({
      sent: 4,
      edited: null,
      copy: null,
      refused: null,
      received: null,
      dm: null,
    });
  });
});
