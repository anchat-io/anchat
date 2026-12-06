/**
 * A message past 30 days reaches a device WITHOUT its receipt, and nothing
 * on the device notices.
 *
 * `prune-message-bodies` now deletes the server's `message_receipts` rows at
 * the bodies' horizon, so a history page or a snapshot that serves an old
 * message serves no SENT receipt with it. A device stores the receipts it is
 * given and reads none back: the ticks and "seen" are the participants' read
 * cursors, the unread counts the cursors against `created_seq`, and a synced
 * row is SENT by itself. This holds that on REAL SQLite with the real message,
 * receipt and range repositories: a page with an old message and no receipt is
 * stored, drawn and counted exactly as one with its receipt, and nothing is
 * queued to send again.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReceiptRepository } from "@/data/repositories/MessageReceiptRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { applyMessageHistoryPage } from "@/infrastructure/sync/backfillSnapshot";

const ME = "me";
const BOB = "bob";
const CONV = "c1";
const DAY = 86_400_000;
const NOW = Date.now();

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, 'DIRECT', ?, 't', 't')`,
    )
    .run(CONV, ME);
  // This account's cursor stands on its own old message (seq 10): bob's after
  // it is unread.
  db.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, joined_at, last_read_message_id, last_read_seq, acceptance_status)
       VALUES (?, ?, ?, 't', 'old-mine', 10, 'ACCEPTED')`,
    )
    .run(`${CONV}:${ME}`, CONV, ME);
  db.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, joined_at, acceptance_status)
       VALUES (?, ?, ?, 't', 'ACCEPTED')`,
    )
    .run(`${CONV}:${BOB}`, CONV, BOB);
});
afterEach(() => db.close());

/** The real repositories; anything else (the opens, the side tables) answers nothing. */
function pageInfra() {
  const anything = (): unknown =>
    new Proxy(
      {},
      {
        get: (_t, key) =>
          key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
      },
    );
  return new Proxy(
    {
      db,
      messageRepo: new MessageRepository(db as never),
      receiptRepo: new MessageReceiptRepository(db as never),
      syncStateRepo: new SyncStateRepository(db as never),
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
      enqueueSenderKeyPull: () => undefined,
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  ) as never;
}

/** A server `messages` row as messages-history serves it. */
const served = (id: string, sender: string, seq: number, ageDays: number, body: string) => ({
  message_id: id,
  conversation_id: CONV,
  sender_id: sender,
  // Past 30 days the server has blanked the body too (the hard cap).
  encrypted_content: body,
  content_type: "TEXT",
  encryption_version: 3,
  sent_at: new Date(NOW - ageDays * DAY).toISOString(),
  server_seq: seq,
  created_seq: seq,
  server_timestamp: NOW - ageDays * DAY,
  version_id: null,
});

const sentReceipt = (messageId: string, sender: string, ageDays: number) => ({
  receipt_id: `${messageId}:${sender}:sent`,
  message_id: messageId,
  conversation_id: CONV,
  user_id: sender,
  status: "SENT",
  timestamp: new Date(NOW - ageDays * DAY).toISOString(),
  server_seq: null,
});

async function applyPage(): Promise<number> {
  return applyMessageHistoryPage(pageInfra(), CONV, {
    messages: [
      // Older than 30 days: no receipt served (pruned), body blanked.
      served("old-mine", ME, 10, 40, ""),
      served("old-bob", BOB, 11, 35, ""),
      // Younger: its receipt still served.
      served("young-mine", ME, 12, 2, "x"),
    ],
    receipts: [sentReceipt("young-mine", ME, 2)],
    reactions: [],
    from_seq: 10,
    to_seq: 12,
  });
}

it("stores every message of the page, the receipt-less ones SENT, and only the receipts it was given", async () => {
  expect(await applyPage()).toBe(3);

  const rows = db.raw
    .prepare(`SELECT message_id, client_status, server_seq FROM messages ORDER BY created_seq`)
    .all()
    .map(r => ({ ...(r as object) }));
  // MUTATION: a synced row's status taken from a receipt it lacks — an old
  // own message drawn as PENDING (the clock) or FAILED.
  expect(rows).toEqual([
    { message_id: "old-mine", client_status: "SENT", server_seq: 10 },
    { message_id: "old-bob", client_status: "SENT", server_seq: 11 },
    { message_id: "young-mine", client_status: "SENT", server_seq: 12 },
  ]);
  // MUTATION: a receipt made up for a message the server served without one.
  expect(
    db.raw
      .prepare(`SELECT message_id, user_id, status FROM message_receipts`)
      .all()
      .map(r => ({ ...(r as object) })),
  ).toEqual([{ message_id: "young-mine", user_id: ME, status: "SENT" }]);
  // MUTATION: an own message without its SENT receipt taken for unsent — sent
  // again through the outbox.
  expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual({ n: 0 });
});

it("draws the receipt-less messages in the chat and counts bob's by the cursor", async () => {
  await applyPage();
  const messages = new MessageRepository(db as never);

  const list = await messages.listByConversationEnriched(CONV, { lo: 0, hi: null });
  // MUTATION: the enriched read joined to the receipts — the old messages
  // gone from the chat.
  expect(list.map(r => [r.message_id, r.client_status])).toEqual([
    ["young-mine", "SENT"],
    ["old-bob", "SENT"],
    ["old-mine", "SENT"],
  ]);
  // The single-row patch answers the same for a receipt-less row.
  expect((await messages.findByIdEnriched("old-mine"))!.client_status).toBe("SENT");

  // Unread: bob's message after the cursor (seq 10), whatever its receipt.
  expect(await messages.getTotalUnreadCount(ME)).toBe(1);
});

it("a page carrying the same messages WITH their receipts leaves the same chat", async () => {
  await applyPage();
  const without = await new MessageRepository(db as never).listByConversationEnriched(CONV, {
    lo: 0,
    hi: null,
  });
  // The same old messages served again with the receipts they had before the
  // prune: nothing the chat shows changes.
  await applyMessageHistoryPage(pageInfra(), CONV, {
    messages: [served("old-mine", ME, 10, 40, ""), served("old-bob", BOB, 11, 35, "")],
    receipts: [sentReceipt("old-mine", ME, 40), sentReceipt("old-bob", BOB, 35)],
    reactions: [],
    from_seq: 10,
    to_seq: 11,
  });
  const withReceipts = await new MessageRepository(db as never).listByConversationEnriched(CONV, {
    lo: 0,
    hi: null,
  });
  expect(withReceipts).toEqual(without);
  expect(await new MessageRepository(db as never).getTotalUnreadCount(ME)).toBe(1);
});
