/**
 * Opening a group's history writes the bodies of rows already held, and nothing the chat list
 * orders by: a reopened row changes no conversation's latest activity, no read position, no
 * unread count and no reaction mark. The list may draw the opened text; it must not move a row.
 *
 * Guard over `writeReopenedRow` and the archive reconcile's reopen.
 */
jest.mock("@/core/use-cases/archive/receiveArchiveMessage", () => ({
  receiveArchiveMessage: jest.fn(),
}));

import { logger } from "@/infrastructure/logger";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  GROUP,
  KEY_ID,
  ME,
  archiveReconcileHarness,
  installReader,
  openedOf,
  storeWaiting,
} from "../helpers/archiveReconcileHarness";

let db: TestDb;
const rowNumber = new Map<string, number>();

beforeEach(() => {
  db = makeTestDb();
  rowNumber.clear();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  installReader(rowNumber);
});
afterEach(() => {
  jest.restoreAllMocks();
  db.close();
});

/** What the chat list orders and badges by, for this group. */
const listFacts = () => ({
  conversation: db.raw
    .prepare(
      `SELECT last_message_at, updated_at, status FROM conversations WHERE conversation_id = ?`,
    )
    .get(GROUP),
  participants: db.raw
    .prepare(
      `SELECT user_id, last_read_seq, last_read_message_id, last_seen_mention_at,
              last_seen_reaction_at
         FROM conversation_participants WHERE conversation_id = ? ORDER BY user_id`,
    )
    .all(GROUP),
  reactions: db.raw.prepare(`SELECT COUNT(*) AS n FROM message_reactions`).get(),
});

describe("opening history moves no row of the chat list", () => {
  it("reopened rows change no latest activity, read position, unread or reaction mark", async () => {
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by,
           created_at, updated_at, last_message_at)
         VALUES (?, 'GROUP', 'ACTIVE', 'a', 't', 't', '2026-12-01T09:00:00.000Z')`,
      )
      .run(GROUP);
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id,
           acceptance_status, joined_at, last_read_seq)
         VALUES ('p-me', ?, ?, 'ACCEPTED', 't', 2)`,
      )
      .run(GROUP, ME);
    const ids = storeWaiting(db, rowNumber, ["a", "b", "a"]);
    const h = archiveReconcileHarness(db, new Set(["a", "b"]));
    const before = listFacts();

    h.keys.add(KEY_ID);
    expect(await h.crypto.reconcile(GROUP)).toBe(ids.length);
    expect(openedOf(db, ids)).toEqual(ids);
    expect(listFacts()).toEqual(before);
  });
});
