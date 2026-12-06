/**
 * Clear chat in a DM deletes, for everyone, every message this
 * account sent, with every file it stored — through the existing `dm.delete`
 * deposits, never one row per message, never the peer's messages.
 */

import {
  clearChunkSize,
  clearOwnDmMessages,
  DM_CLEAR_NOT_A_DM,
  ownClearableDmMessageIds,
} from "@/core/use-cases/dm/clearDm";
import { sendTextMessage } from "@/core/use-cases/messages/sendMessage";
import { dmContentPlanners } from "@/core/use-cases/dm/registrations";
import type { DmPlannerDeps } from "@/core/use-cases/dm/sendDm";
import { dmDeleteIdsPerControl } from "@/data/crypto/v2/dmControlBounds";
import { DM_DELETE_MAX_IDS, dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "11111111-1111-4111-8111-111111111111";
const PEER = "22222222-2222-4222-8222-222222222222";
const DM = "33333333-3333-4333-8333-333333333333";
const GROUP = "44444444-4444-4444-8444-444444444444";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  const conv = f.raw.prepare(
    `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'ACTIVE', ?, 't', 't')`,
  );
  conv.run(DM, "DIRECT", ME);
  conv.run(GROUP, "GROUP", ME);
  for (const c of [DM, GROUP]) {
    for (const user of [ME, PEER]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
           VALUES (?, ?, ?, 't')`,
        )
        .run(`p-${c}-${user}`, c, user);
    }
  }
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await f.close();
});

/** A message that reached the peer (its send settled long ago). */
function delivered(
  id: string,
  sender: string,
  over: { conversation?: string; contentType?: string; deletedAt?: string } = {},
): void {
  f.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
                             sent_at, deleted_at, server_seq, created_seq, client_status)
       VALUES (?, ?, ?, 'x', ?, ?, ?, 1, 1, 'SENT')`,
    )
    .run(
      id,
      over.conversation ?? DM,
      sender,
      over.contentType ?? "TEXT",
      `2026-11-20T10:00:${id.padStart(2, "0").slice(-2)}.000Z`,
      over.deletedAt ?? null,
    );
}

function storedFile(attachmentId: string, messageId: string): void {
  f.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, encrypted_file_url,
                                        client_upload_status)
       VALUES (?, ?, 'IMAGE', ?, 'UPLOADED')`,
    )
    .run(attachmentId, messageId, `cid-${attachmentId}`);
}

const outbox = () => new OutboxRepository(f.db as never, ME);
const deps = () => ({
  db: f.db,
  messageRepo: new MessageRepository(f.db as never),
  outbox: outbox(),
  discardSealed: async () => {},
});
const clear = (conversationId = DM) =>
  clearOwnDmMessages({ conversationId, userId: ME }, deps() as never);

const rows = (op: string) =>
  f.raw.prepare(`SELECT * FROM outbox WHERE op = ? ORDER BY rowid`).all(op) as Array<{
    outbox_id: string;
    parent_outbox_id: string | null;
    payload: string;
  }>;
const live = () =>
  (
    f.raw
      .prepare(`SELECT message_id FROM messages WHERE deleted_at IS NULL ORDER BY message_id`)
      .all() as Array<{ message_id: string }>
  ).map(r => r.message_id);

describe("Clear chat deletes this account's messages of the DM, for everyone", () => {
  it("names every own message in one dm.delete to the peer, and leaves the peer's alone", async () => {
    for (const id of ["1", "2", "3"]) delivered(id, ME);
    for (const id of ["4", "5"]) delivered(id, PEER);
    delivered("6", ME, { contentType: "SYSTEM" });
    delivered("7", ME, { deletedAt: "2026-11-20T11:00:00.000Z" });

    expect(await ownClearableDmMessageIds(f.db, DM, ME)).toEqual(["1", "2", "3"]);
    const result = await clear();

    expect(result).toEqual({ deleted: ["1", "2", "3"], skipped: [] });
    // MUTATION: the peer's messages or a server notice in the list — ours to delete only.
    expect(live()).toEqual(["4", "5", "6"]);
    const del = rows("dm.delete");
    // MUTATION: one row per message — the ticket's "never one row per message".
    expect(del).toHaveLength(1);
    expect(JSON.parse(del[0].payload)).toMatchObject({
      conversation_id: DM,
      peer_user_id: PEER,
      message_ids: ["1", "2", "3"],
    });
  });

  it("releases the files it stored, as a child of the delete, and none of the peer's", async () => {
    delivered("1", ME);
    delivered("2", PEER);
    storedFile("att-mine", "1");
    storedFile("att-theirs", "2");

    await clear();

    const release = rows("attachment.release");
    expect(release).toHaveLength(1);
    expect(JSON.parse(release[0].payload)).toEqual({ attachment_ids: ["att-mine"] });
    // MUTATION: the release with no parent — files gone before the peer is told,
    // and a refused delete restores messages whose files are already released.
    expect(release[0].parent_outbox_id).toBe(rows("dm.delete")[0].outbox_id);
  });

  it("cuts a long chat into rows of what one control carries, never one per message", async () => {
    const perControl = Math.min(
      DM_DELETE_MAX_IDS,
      dmDeleteIdsPerControl(dmControlCapacity("message.deleted")),
    );
    const n = perControl * 2 + 3;
    for (let i = 0; i < n; i++) delivered(`m${String(i).padStart(4, "0")}`, ME);

    await clear();

    const del = rows("dm.delete").map(r => JSON.parse(r.payload).message_ids as string[]);
    expect(del.map(ids => ids.length)).toEqual([perControl, perControl, 3]);
    expect(del.flat()).toHaveLength(n);
    expect(live()).toEqual([]);
  });

  it("takes back a message that never left the phone, and tells the peer nothing of it", async () => {
    delivered("1", ME);
    await sendTextMessage(
      {
        conversationId: DM,
        conversationType: "DIRECT",
        recipientUserId: PEER,
        userId: ME,
        text: "not yet sent",
        messageId: "unsent",
        sentAt: "2026-11-20T10:59:00.000Z",
        versionId: "a".repeat(32),
      } as never,
      {
        db: f.db,
        encryption: {} as never,
        directCrypto: { sealForSelf: async () => "self:x" } as never,
        messageRepo: new MessageRepository(f.db as never),
        receiptRepo: new MessageReceiptRepository(f.db as never),
        outbox: outbox(),
      } as never,
    );
    expect(rows("dm.send")).toHaveLength(1);

    const result = await clear();

    expect(result.deleted.sort()).toEqual(["1", "unsent"]);
    // MUTATION: the unplanned send kept — the peer receives a message the person cleared.
    expect(rows("dm.send")).toHaveLength(0);
    expect(
      f.raw.prepare(`SELECT 1 FROM messages WHERE message_id = 'unsent'`).get(),
    ).toBeUndefined();
    expect(JSON.parse(rows("dm.delete")[0].payload).message_ids).toEqual(["1"]);
  });

  it("is idempotent: a second clear finds nothing and queues nothing", async () => {
    delivered("1", ME);
    await clear();
    const again = await clear();
    expect(again).toEqual({ deleted: [], skipped: [] });
    expect(rows("dm.delete")).toHaveLength(1);
  });

  it("a delete the peer refused puts the cleared messages back", async () => {
    delivered("1", ME);
    delivered("2", ME);
    await clear();
    const planners = (): Map<string, ReturnType<typeof dmContentPlanners>[number][1]> => {
      const d: DmPlannerDeps = {
        messageRepo: new MessageRepository(f.db as never),
        reactionRepo: new MessageReactionRepository(f.db as never),
        pinRepo: new MessagePinRepository(f.db as never),
        outbox: outbox(),
        directCrypto: {} as never,
        now: () => Date.parse("2026-11-20T12:00:00.000Z"),
      };
      return new Map(dmContentPlanners(d));
    };
    const row = () => f.raw.prepare(`SELECT * FROM outbox WHERE op = 'dm.delete'`).get() as never;
    await f.db.runInTransaction(tx =>
      planners().get("dm.delete")!.onPeerJobsSettled(row(), "refused", tx),
    );
    // MUTATION: nothing restored — hidden here, alive at the peer.
    expect(live()).toEqual(["1", "2"]);
  });

  it("refuses by name anything that is not a DM", async () => {
    delivered("g1", ME, { conversation: GROUP });
    await expect(clear(GROUP)).rejects.toMatchObject({ code: DM_CLEAR_NOT_A_DM });
    expect(rows("dm.delete")).toHaveLength(0);
    expect(live()).toEqual(["g1"]);
  });
});

/**
 * A long chat is cleared in chunks, each its own transaction: one transaction of
 * about eight statements a message held the write lane past its bound for a
 * chat of thousands. Interrupted between chunks, it leaves every earlier chunk
 * whole and the rest untouched, and the next clear goes on from there.
 */
describe("Clear chat of a long DM: chunks, each its own transaction", () => {
  const ownMessages = (n: number) => {
    for (let i = 0; i < n; i++) delivered(`m${String(i).padStart(4, "0")}`, ME);
  };

  it("holds the lane one chunk at a time, deletes every message, at one moment", async () => {
    const size = clearChunkSize();
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(100);
    const n = size * 2 + 5;
    ownMessages(n);
    const transactions = jest.spyOn(f.db, "runInTransaction");

    const result = await clear();

    expect(result.deleted).toHaveLength(n);
    expect(live()).toEqual([]);
    // MUTATION: the whole clear in one deleteMessages — one transaction over every message.
    expect(transactions).toHaveBeenCalledTimes(3);
    const payloads = rows("dm.delete").map(r => JSON.parse(r.payload));
    expect(payloads.flatMap(p => p.message_ids)).toHaveLength(n);
    // MUTATION: each chunk its own clock — one clear standing at several moments.
    expect(new Set(payloads.map(p => p.deleted_at)).size).toBe(1);
  });

  it("interrupted after a chunk, keeps that chunk whole; the next clear finishes the rest", async () => {
    const size = clearChunkSize();
    const n = size * 2 + 5;
    ownMessages(n);
    const real = f.db.runInTransaction.bind(f.db);
    let calls = 0;
    jest.spyOn(f.db, "runInTransaction").mockImplementation((async (fn: never) => {
      calls++;
      if (calls === 2) throw new Error("killed between chunks");
      return real(fn);
    }) as never);

    await expect(clear()).rejects.toThrow("killed between chunks");
    // The first chunk landed whole: its messages deleted, their deposits queued.
    expect(live()).toHaveLength(n - size);
    expect(rows("dm.delete").flatMap(r => JSON.parse(r.payload).message_ids)).toHaveLength(size);

    jest.restoreAllMocks();
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const again = await clear();
    expect(again.deleted).toHaveLength(n - size);
    expect(live()).toEqual([]);
    // Every message named once across both runs: nothing sent twice, nothing lost.
    const named = rows("dm.delete").flatMap(r => JSON.parse(r.payload).message_ids as string[]);
    expect(named).toHaveLength(n);
    expect(new Set(named).size).toBe(n);
  });
});
