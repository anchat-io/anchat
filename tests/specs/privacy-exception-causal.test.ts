/**
 * Privacy exceptions across devices.
 *
 * Three client halves of one rule — a grant must have known about the last
 * decision on its flag, and every device must be able to see what the server
 * enforces:
 *
 *   - a GRANT is queued with `base_seq`, how far this device had read the
 *     user's feed when the user decided, fixed in the decision's own
 *     transaction; a revoke carries none and always applies (the server judges
 *     it: serverless/conversation-privacy-exception-set);
 *   - the outbox names the deciding device on that op, because the server
 *     judges a grant against the last decision of ANOTHER device;
 *   - a new device (or one whose cursor fell behind the 7-day retention window)
 *     learns the exceptions from the backfill snapshot, written as the live
 *     apply writes them, and a conversation erased from this device gets none.
 *
 * RULE FOR THIS FILE: every assertion traces to that rule.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setConversationPrivacyException } from "@/core/use-cases/conversations";
import { GRANT_DECIDED_ELSEWHERE } from "@/core/use-cases/conversations/rollbackRefusedPrivacyException";
import { ConversationPrivacyExceptionRepository } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import {
  applyBackfillPage,
  applyUserGlobalSets,
  newHeldRows,
} from "@/infrastructure/sync/backfillSnapshot";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const USER = "user-1";
const CONV = "conv-1";
const FEED = `user/${USER}/feed`;

let f: LocalDbFixture;
let clock = 0;

beforeEach(async () => {
  f = await makeLocalDb();
  clock = 0;
});
afterEach(async () => {
  await f.close();
});

const now = () => new Date(Date.UTC(2026, 9, 30, 12, 0, clock++));

const setCursor = (topic: string, seq: number) =>
  new SyncStateRepository(f.db as never).setLastSeq(topic, seq);

describe("a grant is queued with the feed position it was decided at", () => {
  const deps = () => ({
    db: f.db,
    privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
    outbox: new OutboxRepository(f.db as never, USER),
    now,
  });
  const payloads = () =>
    (f.raw.prepare(`SELECT payload FROM outbox ORDER BY rowid`).all() as { payload: string }[]).map(
      r => JSON.parse(r.payload) as Record<string, unknown>,
    );
  const set = (
    flag: "ghostTrailExempt" | "voiceMaskExempt" | "walletCloakExempt",
    value: boolean,
  ) => setConversationPrivacyException({ conversationId: CONV, userId: USER, flag, value }, deps());

  it("carries the user's feed cursor as base_seq", async () => {
    await setCursor(FEED, 17);

    await set("walletCloakExempt", true);

    // MUTATION: base_seq left out, or taken from another topic.
    expect(payloads()[0]).toMatchObject({ wallet_cloak_exempt: 1, base_seq: 17 });
  });

  it("is 0 on a device that has read nothing of the feed: a real position, not a missing one", async () => {
    await set("ghostTrailExempt", true);

    // MUTATION: absent for an unseeded cursor - the server cannot tell "read
    // nothing" from "old build" and would refuse a grant that did nothing wrong.
    expect(payloads()[0]).toHaveProperty("base_seq", 0);
  });

  it("reads the account's own feed, never another topic's cursor", async () => {
    await setCursor("user/someone-else/feed", 99);
    await setCursor(`user/${USER}/settings`, 55);
    await setCursor(FEED, 4);

    await set("voiceMaskExempt", true);

    expect(payloads()[0]).toHaveProperty("base_seq", 4);
  });

  it("is fixed with the decision: the feed moving on afterwards changes nothing queued", async () => {
    await setCursor(FEED, 8);
    await set("walletCloakExempt", true);

    await setCursor(FEED, 40);

    // The row is sent as stored, on every retry: a base re-read at send time
    // would make a grant queued before a revoke look as if it had seen it.
    expect(payloads()[0]).toHaveProperty("base_seq", 8);
  });

  it("is carried by a grant only; a revoke is judged by nothing", async () => {
    await setCursor(FEED, 12);
    await set("walletCloakExempt", true);

    await set("walletCloakExempt", false);

    // MUTATION: base_seq on a revoke - the server would have to decide
    // whether a revoke "knew" something, which it never does.
    expect(payloads()[1]).not.toHaveProperty("base_seq");
    expect(payloads()[1]).toHaveProperty("wallet_cloak_exempt", 0);
  });

  it("two grants decided at different positions each keep their own", async () => {
    await setCursor(FEED, 3);
    await set("ghostTrailExempt", true);
    await setCursor(FEED, 9);
    await set("voiceMaskExempt", true);

    expect(payloads().map(p => p.base_seq)).toEqual([3, 9]);
  });
});

describe("the client and the server name the refusal the same way", () => {
  it("is the reason the function refuses a stale grant with", () => {
    const rules = readFileSync(
      join(__dirname, "..", "..", "serverless", "conversation-privacy-exception-set", "rules.go"),
      "utf8",
    );

    // MUTATION: either side renamed alone - the user is told "could not be
    // saved" for what is really "changed on another device".
    expect(rules).toContain(`const staleGrantReason = "${GRANT_DECIDED_ELSEWHERE}"`);
  });
});

describe("the backfill snapshot carries the exceptions", () => {
  const ROW = {
    conversation_id: CONV,
    user_id: USER,
    ghost_trail_exempt: 1,
    voice_mask_exempt: 0,
    wallet_cloak_exempt: 1,
    updated_at: "2026-10-01T10:00:00.000Z",
    server_seq: null,
    member_seq: 5,
  };
  const infra = () =>
    ({
      db: f.db,
      privacyExceptionRepo: new ConversationPrivacyExceptionRepository(f.db as never),
      syncStateRepo: new SyncStateRepository(f.db as never),
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
    }) as never;
  const rows = () =>
    f.raw
      .prepare(
        `SELECT conversation_id AS c, ghost_trail_exempt AS g, voice_mask_exempt AS v,
                wallet_cloak_exempt AS w, member_seq AS m
           FROM conversation_privacy_exceptions ORDER BY conversation_id`,
      )
      .all();
  const close = (conversationId: string) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
         VALUES (?, ?, 'removed', NULL, 't', NULL)`,
      )
      .run(conversationId, USER);
  const reopen = (conversationId: string) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
         VALUES (?, ?, ?, 'MEMBER', 't', NULL, 'ACCEPTED', NULL)`,
      )
      .run(`${conversationId}:${USER}`, conversationId, USER);

  it("a device that holds none learns them, with the membership each belongs to", async () => {
    await applyUserGlobalSets(
      {
        privacy_exceptions: [ROW, { ...ROW, conversation_id: "conv-2", member_seq: 9 }],
        cursor: null,
      },
      infra(),
      USER,
      newHeldRows(),
    );

    // MUTATION: the key not read - a new device shows an empty list while the
    // server enforces the exceptions, and the user cannot revoke them.
    expect(rows()).toEqual([
      { c: "conv-1", g: 1, v: 0, w: 1, m: 5 },
      { c: "conv-2", g: 1, v: 0, w: 1, m: 9 },
    ]);
  });

  it("is written whole, as the live apply writes it: the server's flags replace the stale local ones", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_privacy_exceptions
           (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, member_seq)
         VALUES (?, ?, 0, 1, 0, 'earlier', 1)`,
      )
      .run(CONV, USER);

    await applyUserGlobalSets(
      { privacy_exceptions: [ROW], cursor: null },
      infra(),
      USER,
      newHeldRows(),
    );

    expect(rows()).toEqual([{ c: "conv-1", g: 1, v: 0, w: 1, m: 5 }]);
  });

  it("a page without the key writes nothing: not read is not none", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_privacy_exceptions
           (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, member_seq)
         VALUES (?, ?, 1, 0, 0, 'earlier', 1)`,
      )
      .run(CONV, USER);

    await applyUserGlobalSets({ cursor: null }, infra(), USER, newHeldRows());

    expect(rows()).toHaveLength(1);
  });

  it("an empty list deletes nothing: an exception still in the outbox is not on the server yet", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_privacy_exceptions
           (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, member_seq)
         VALUES (?, ?, 1, 0, 0, 'earlier', 1)`,
      )
      .run(CONV, USER);

    await applyUserGlobalSets(
      { privacy_exceptions: [], cursor: null },
      infra(),
      USER,
      newHeldRows(),
    );

    // MUTATION: a reconcile that deletes what the snapshot omits.
    expect(rows()).toHaveLength(1);
  });

  it("a row without its membership is an error, never membership 0", async () => {
    // member_seq 0 would be ended by ANY leave, including one from before every
    // membership - the exception would vanish while the server keeps it.
    await expect(
      applyUserGlobalSets(
        { privacy_exceptions: [{ ...ROW, member_seq: undefined }], cursor: null },
        infra(),
        USER,
        newHeldRows(),
      ),
    ).rejects.toThrow(/member_seq/);
    expect(rows()).toEqual([]);
  });

  it("a conversation erased from this device gets none, until a page reopens it", async () => {
    close(CONV);
    const held = newHeldRows();

    await applyUserGlobalSets(
      { privacy_exceptions: [ROW, { ...ROW, conversation_id: "conv-2" }], cursor: null },
      infra(),
      USER,
      held,
    );

    // MUTATION: the closed-conversation check dropped - a tombstoned
    // conversation gets a row it can never list or revoke.
    expect(rows().map(r => (r as { c: string }).c)).toEqual(["conv-2"]);
    expect(held.exceptions).toHaveLength(1);

    // Still erased on a later page: still held.
    await applyBackfillPage({ conversations: [], cursor: null } as never, infra(), USER, "t", held);
    expect(rows().map(r => (r as { c: string }).c)).toEqual(["conv-2"]);
    expect(held.exceptions).toHaveLength(1);

    // A page that reopened it (the re-join landed): the held row is written.
    reopen(CONV);
    await applyBackfillPage({ conversations: [], cursor: null } as never, infra(), USER, "t", held);
    expect(rows().map(r => (r as { c: string }).c)).toEqual(["conv-1", "conv-2"]);
    expect(held.exceptions).toHaveLength(0);
  });
});
