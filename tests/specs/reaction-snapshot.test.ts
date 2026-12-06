/**
 * The snapshot and the history page carry removals, on real
 * SQLite.
 *
 * The server deleted a removed reaction's row, so the pages a device catches up
 * from — the backfill snapshot, a conversation's history page — could only say
 * which reactions exist. A device that missed the reaction.removed event (its
 * events pruned, a reinstall) kept the reaction for good. The server now keeps
 * the row, `removed = 1` at the removal's seq (migration 0135), and both pages
 * apply each row through `applySyncedReaction` — present or removed, by the
 * same seq rule as the live events.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { applySyncedReaction } from "@/infrastructure/sync/backfillSnapshot";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const CONV = "conv-1";
const MSG = "m1";
const THEM = "user-them";

let db: TestDb;
let repo: MessageReactionRepository;
beforeEach(async () => {
  db = makeTestDb();
  repo = new MessageReactionRepository(db);
  await db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
     VALUES (?, ?, 'user-me', 'x', '2026-10-23T10:00:00.000Z')`,
    [MSG, CONV],
  );
});
afterEach(() => db.close());

/** A reaction row as the server's page carries it (`SELECT *`). */
const serverRow = (seq: number, removed: 0 | 1, emoji = "👍") => ({
  reaction_id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  message_id: MSG,
  user_id: THEM,
  emoji,
  created_at: "2026-10-23T10:00:00.000Z",
  client_status: "SYNCED",
  server_seq: seq,
  server_timestamp: 0,
  removed,
});

const applyPage = (row: Record<string, unknown>) =>
  db.runInTransaction(tx =>
    applySyncedReaction({ reactionRepo: repo } as never, row, CONV, tx as never),
  );

const visible = async () => (await repo.findByMessageAndUser(MSG, THEM))?.emoji ?? null;

describe("a page's reaction rows", () => {
  it("a removed row takes away the reaction this device still shows", async () => {
    await applyPage(serverRow(10, 0));

    // The removal at 11 was missed; the page carries the row as the server
    // keeps it.
    await applyPage(serverRow(11, 1));

    // MUTATION: a removed row applied as present (the old reading) — the
    // reaction the user took off stays on this device for good.
    expect(await visible()).toBeNull();
  });

  it("a removed row older than what this device holds changes nothing", async () => {
    await applyPage(serverRow(12, 0, "🔥"));
    await applyPage(serverRow(11, 1));

    expect(await visible()).toBe("🔥");
  });

  it("a removed row without its seq is not placed", async () => {
    // The user's own tap, not yet ordered by the server: no seq of its own.
    await db.runInTransaction(tx =>
      repo.insertLocal(
        { reaction_id: "own", message_id: MSG, user_id: THEM, emoji: "🎉", created_at: "t" },
        CONV,
        tx as never,
      ),
    );
    await applyPage({ ...serverRow(11, 1), server_seq: null });

    // MUTATION: a seq-less removal applied — it takes away a reaction it has
    // no order against.
    expect(await visible()).toBe("🎉");
  });

  it("both pages apply their rows through it", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "sync", "backfillSnapshot.ts"),
      "utf8",
    );
    // MUTATION: one page writing reactions on its own again — the next rule
    // given to one is missed by the other (the rule: every writer).
    expect(src.match(/await applySyncedReaction\(/g)).toHaveLength(2);
    expect(src.match(/reactionRepo\.upsertFromSync\(/g)).toHaveLength(1);
  });
});
