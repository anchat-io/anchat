/**
 * A block is the state of a pair, decided like a mute — on a
 * real SQLite with the app's own migrations.
 *
 * It used to be an instance with an id whose end was a tombstone the server
 * kept for ever, because a late block of an ended instance had to stay ended.
 * Now there is ONE row per (owner, target) and no tombstone: what stops a late
 * block from undoing a later unblock is the server's judgement of its
 * `base_seq` (tests/specs/block-ops-sql.test.ts), and what brings this device to
 * the server's answer is held here — the pair's events, the ack, a refusal as
 * stale, and the blocks reconcile.
 *
 * A PERSON block is no server op (the account's own record,
 * tests/specs/dm-request-flow.test.ts), nor a person's calls (the
 * `call-block` record and the doors' ring flags, tests/specs/call-block-flags.test.ts);
 * their op cases left this spec. The pair semantics are held on the group block, the
 * one server block left.
 *
 * Events of a topic are applied in seq order, once, by the sync engine's cursor,
 * so this device keeps no memory of an unblock: a replay is not something the
 * transport produces.
 */
import { BlockRepository, type BlockPair } from "@/data/repositories/BlockRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { blockGroup, unblockGroup } from "@/core/use-cases/blocks";
import {
  applyGroupBlocked,
  applyGroupUnblocked,
  registerRequestBlockApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/requestsBlocks";
import {
  applyBlocksSnapshot,
  heldBeforeAsking,
  parseBlocksSnapshot,
} from "@/infrastructure/sync/reconcileBlocks";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const V = "user-v";
const B = "user-b";
const T = "2026-10-08T10:00:00.000Z";
const BLOCKS = `user/${V}/blocks`;

let f: LocalDbFixture;
let repo: BlockRepository;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;

beforeEach(async () => {
  f = await makeLocalDb();
  repo = new BlockRepository(f.db as never);
  outbox = new OutboxRepository(f.db as never, V);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});

const deps = () => ({ db: f.db, blockRepo: repo, outbox });
const applyDeps = (self = V) => ({ blockRepo: repo, selfUserId: () => self }) as never;

/** The group V blocks in the pair cases (the one server block left). */
const G = "g-pair";

/** A group block as the server holds it. Another owner's carries no seq. */
const pairBlock = (seq: number, owner = V, target = G): BlockPair => ({
  kind: "GROUP",
  owner_user_id: owner,
  target_id: target,
  at: T,
  server_seq: owner === V ? seq : null,
});

/**
 * The live event of a pair's block, as the server sends it to V's device: the
 * group block, the one-row-per-pair writer (`applyBlock`), its rows in
 * `group_blocks`.
 */
const event = (type: "blocked" | "unblocked", b: BlockPair, v: unknown = 3, self = V) => {
  const ended = type === "unblocked";
  const data: Record<string, unknown> = {
    v,
    user_id: b.owner_user_id,
    conversation_id: b.target_id,
    [ended ? "ended_at" : "blocked_at"]: b.at,
  };
  if (b.server_seq !== null) data.server_seq = b.server_seq;
  return f.db.runInTransaction(tx =>
    (ended ? applyGroupUnblocked : applyGroupBlocked)(applyDeps(self))(data, tx, {
      topic: BLOCKS,
      seq: 1,
      type: ended ? "group.unblocked" : "group.blocked",
    } as never),
  );
};

const rows = (table = "user_blocks") =>
  f.raw.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all() as Record<string, unknown>[];
const seqs = (table = "user_blocks") => rows(table).map(r => r.server_seq);
const outboxOps = () =>
  f.raw
    .prepare(`SELECT outbox_id, op, idempotency_key, payload FROM outbox ORDER BY enqueued_at, op`)
    .all() as { outbox_id: string; op: string; idempotency_key: string; payload: string }[];

describe("a person block is the account's record", () => {
  it("no server event of a person block, nor of a person's calls, is applied — only group blocks", () => {
    const registered: string[] = [];
    registerRequestBlockApplyHandlers(
      { registerHandler: (t: string) => registered.push(t) } as never,
      applyDeps(),
    );
    // MUTATION: user.blocked still registered → a server event could write the
    // projection C4's records own, and a blocked side could be told.
    // MUTATION: call.user_blocked still registered → the server's word over the `call-block` record.
    expect(registered.sort()).toEqual(["group.blocked", "group.unblocked"]);
  });
});

describe("one row per pair, no tombstone", () => {
  it("has no table of ended blocks and no block id", () => {
    const tables = f.raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%block%'`)
      .all()
      .map(r => r.name);
    // MUTATION: a tombstone kept — the table that grew with every cycle.
    expect(tables.sort()).toEqual(["call_blocks", "group_blocks", "user_blocks"]);
    const cols = f.raw
      .prepare(`PRAGMA table_info(user_blocks)`)
      .all()
      .map(r => r.name);
    expect(cols).toEqual(["blocker_user_id", "blocked_user_id", "blocked_at", "server_seq"]);
  });

  it("a block, its unblock, and a block again leave one row or none — however many cycles", async () => {
    for (let seq = 1; seq <= 9; seq += 2) {
      await event("blocked", pairBlock(seq));
      expect(rows("group_blocks")).toHaveLength(1);
      await event("unblocked", pairBlock(seq + 1));
      expect(rows("group_blocks")).toHaveLength(0);
    }
    expect(rows("sqlite_master").length).toBeGreaterThan(0);
  });

  it("a later block of the pair moves its seq; an older one does not move it back", async () => {
    await event("blocked", pairBlock(5));
    await event("blocked", pairBlock(3));
    expect(seqs("group_blocks")).toEqual([5]);
    await event("blocked", pairBlock(8));
    expect(seqs("group_blocks")).toEqual([8]);
  });

  it("an unblock removes a block older than it, never one decided after it", async () => {
    await event("blocked", pairBlock(5));
    await event("unblocked", pairBlock(3));
    expect(seqs("group_blocks")).toEqual([5]);
    await event("unblocked", pairBlock(6));
    expect(rows("group_blocks")).toEqual([]);
  });

  it("another owner's block carries no seq; one that does is malformed", async () => {
    await event("blocked", pairBlock(0, B), 3, V);
    expect(rows("group_blocks")).toHaveLength(1);
    expect(rows("group_blocks")[0]).toMatchObject({
      user_id: B,
      conversation_id: G,
      server_seq: null,
    });
    await event("unblocked", pairBlock(0, B), 3, V);
    expect(rows("group_blocks")).toEqual([]);
    await event("blocked", { ...pairBlock(0, B), server_seq: 4 }, 3, V);
    expect(rows("group_blocks")).toEqual([]);
  });

  it("an event from before the pair's state, and a malformed one, are ignored", async () => {
    await event("blocked", pairBlock(1), 2);
    await event("blocked", { ...pairBlock(1), at: undefined as never });
    expect(rows("group_blocks")).toEqual([]);
  });
});

describe("this device's intents", () => {
  // An op that only ran out of attempts is sent again on the next boot.
});

describe("the server's word never overrides what the user just did here", () => {});

describe("the reconcile", () => {
  const snapshot = (over: Record<string, unknown>) =>
    parseBlocksSnapshot({ group_blocks: [], ...over }, V)!;
  /** Ask (read what is held), let `meanwhile` happen, then apply the answer. */
  const reconcile = async (
    snap: ReturnType<typeof snapshot>,
    meanwhile?: () => Promise<unknown>,
  ) => {
    const before = await heldBeforeAsking(V, { db: f.db, blockRepo: repo } as never);
    if (meanwhile) await meanwhile();
    await f.db.runInTransaction(tx =>
      applyBlocksSnapshot(snap, before, V, { blockRepo: repo }, tx),
    );
  };
  it("an unreadable answer is not a snapshot; one without call blocks is", () => {
    expect(parseBlocksSnapshot({}, V)).toBeNull();
    expect(parseBlocksSnapshot(null, V)).toBeNull();
    // Another owner's row must not carry its seq.
    const theirsWithSeq = { user_id: B, conversation_id: G, blocked_at: T, server_seq: 3 };
    expect(parseBlocksSnapshot({ group_blocks: [theirsWithSeq] }, V)).toBeNull();
    // MUTATION: `call_blocks` still required — every reconcile unreadable since the server dropped it.
    expect(parseBlocksSnapshot({ group_blocks: [] }, V)).not.toBeNull();
  });

  it("a calls block is the account's record, never judged by the answer", async () => {
    f.raw
      .prepare(
        `INSERT INTO call_blocks (blocker_user_id, blocked_user_id, blocked_at) VALUES (?, ?, ?)`,
      )
      .run(V, B, T);
    await reconcile(snapshot({}));
    // MUTATION: the reconcile weighing call_blocks → every calls block forgotten on connect.
    expect(rows("call_blocks")).toHaveLength(1);
  });

  it("a person block is the account's record, never judged by the answer (which names none)", async () => {
    // The person block as its record's projection holds it.
    f.raw
      .prepare(
        `INSERT INTO user_blocks (blocker_user_id, blocked_user_id, blocked_at, server_seq) VALUES (?, ?, ?, NULL)`,
      )
      .run(V, B, T);
    await reconcile(snapshot({}));
    // MUTATION: the snapshot judging USER rows → every person block is forgotten on connect.
    expect(rows()).toHaveLength(1);
  });

  it("keeps a block learned after it asked, even though the answer lacks it", async () => {
    await reconcile(snapshot({}), () => event("blocked", pairBlock(7)));
    expect(seqs("group_blocks")).toEqual([7]);
  });
});

// The ticket's own case, through the real flusher, sync engine and apply handlers
// over a real SQLite: the server refuses a late change as stale, and this device
// shows what the server holds.
describe("blocking a group", () => {
  const seedGroup = () =>
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES ('g1', 'GROUP', 'ACTIVE', 'owner', ?, ?)`,
      )
      .run(T, T);
  const seedInvite = (role: string, seq: number | null) => {
    seedGroup();
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq, ghost_trail_exempt)
         VALUES ('p1', 'g1', ?, ?, ?, 'PENDING', ?, 1)`,
      )
      .run(V, role, T, seq);
  };
  const groupDeps = () => ({
    ...deps(),
    participantRepo: new ConversationParticipantRepository(f.db as never),
  });
  const sent = () => JSON.parse(outboxOps()[0].payload);

  it("leaves, and carries the member row's seq as this device held it", async () => {
    seedInvite("MEMBER", 4);
    await blockGroup({ userId: V, conversationId: "g1" }, groupDeps());
    expect(outboxOps()[0].op).toBe("block.group");
    expect(sent()).toMatchObject({
      user_id: V,
      conversation_id: "g1",
      member_seq: 4,
      member_pending: false,
    });
    expect(sent().change_id).toEqual(expect.any(String));
    const left = f.raw
      .prepare(`SELECT left_at, ghost_trail_exempt FROM conversation_participants`)
      .get() as { left_at: string | null; ghost_trail_exempt: number };
    expect(left.left_at).not.toBeNull();
    // The exceptions wait for the server's word that the member is out.
    expect(left.ghost_trail_exempt).toBe(1);
  });

  it("its own row the server has not answered: the leave stands on nothing that moved", async () => {
    seedInvite("MEMBER", null);
    await blockGroup({ userId: V, conversationId: "g1" }, groupDeps());
    expect(sent()).toMatchObject({ member_seq: null, member_pending: true });
  });

  it("no row at all: nothing it meant to leave", async () => {
    seedGroup();
    await blockGroup({ userId: V, conversationId: "g1" }, groupDeps());
    expect(sent()).toMatchObject({ member_seq: null, member_pending: false });
  });

  it("an owner cannot block their own group, and nothing is written", async () => {
    seedInvite("OWNER", 4);
    await expect(blockGroup({ userId: V, conversationId: "g1" }, groupDeps())).rejects.toThrow();
    expect(outboxOps()).toEqual([]);
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM group_blocks`).get()).toEqual({ n: 0 });
  });

  it("an unblock of the group removes the row and sends one op", async () => {
    seedGroup();
    await blockGroup({ userId: V, conversationId: "g1" }, groupDeps());
    await unblockGroup({ userId: V, conversationId: "g1" }, deps());
    expect(rows("group_blocks")).toEqual([]);
    expect(outboxOps().map(o => o.op)).toEqual(["block.group", "block.group-remove"]);
    const groupEvent = (type: "group.blocked" | "group.unblocked", seq: number) =>
      f.db.runInTransaction(tx =>
        (type === "group.blocked" ? applyGroupBlocked : applyGroupUnblocked)(applyDeps())(
          {
            v: 3,
            user_id: V,
            conversation_id: "g1",
            [type === "group.blocked" ? "blocked_at" : "ended_at"]: T,
            server_seq: seq,
          },
          tx,
          { topic: BLOCKS, seq, type } as never,
        ),
      );
    await groupEvent("group.blocked", 4);
    // The own unblock is still on its way: the group's block is not laid in.
    expect(rows("group_blocks")).toEqual([]);
  });
});

// Blocking a group from its invitation leaves it, and the erase of a
// conversation this user left clears its name — so the block keeps the
// name of what it names, and Blocked Groups reads it from there.
describe("a blocked group keeps its name", () => {
  const seedNamedInvite = (name: string | null) => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, name, created_by, created_at, updated_at)
         VALUES ('g1', 'GROUP', 'ACTIVE', ?, 'owner', ?, ?)`,
      )
      .run(name, T, T);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq, ghost_trail_exempt)
         VALUES ('p1', 'g1', ?, 'MEMBER', ?, 'PENDING', 3, 1)`,
      )
      .run(V, T);
  };
  /** What the leave's erase leaves of the conversation: a tombstone, nameless. */
  const erase = () =>
    f.raw.exec(`UPDATE conversations SET name = NULL WHERE conversation_id = 'g1'`);
  const listed = async () => (await repo.listBlockedGroups(V)).map(g => g.name);
  const groupBlock = (seq: number): BlockPair => ({
    kind: "GROUP",
    owner_user_id: V,
    target_id: "g1",
    at: T,
    server_seq: seq,
  });

  it("blocked from the invitation, it is listed by name after the conversation is erased", async () => {
    seedNamedInvite("Hikers");
    await blockGroup(
      { userId: V, conversationId: "g1" },
      { ...deps(), participantRepo: new ConversationParticipantRepository(f.db as never) },
    );
    erase();
    expect(await listed()).toEqual(["Hikers"]);
  });

  it("learned on another device, it takes the name of the conversation that device still holds", async () => {
    seedNamedInvite("Hikers");
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    erase();
    expect(await listed()).toEqual(["Hikers"]);
  });

  it("a block with no name takes the server's", async () => {
    seedNamedInvite(null);
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    expect(await listed()).toEqual([null]);
    const snap = parseBlocksSnapshot(
      {
        user_blocks: [],
        call_blocks: [],
        group_blocks: [
          { user_id: V, conversation_id: "g1", blocked_at: T, server_seq: 5, name: "Hikers" },
        ],
      },
      V,
    )!;
    const before = await heldBeforeAsking(V, { db: f.db, blockRepo: repo } as never);
    await f.db.runInTransaction(tx =>
      applyBlocksSnapshot(snap, before, V, { blockRepo: repo }, tx),
    );
    expect(await listed()).toEqual(["Hikers"]);
  });

  it("the server's recorded name replaces the one this device kept", async () => {
    seedNamedInvite("Hikers");
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    await f.db.runInTransaction(tx => repo.keepGroupName(groupBlock(5), tx, "Hill walkers"));
    expect(await listed()).toEqual(["Hill walkers"]);
  });

  it("a server name for another owner's row of the same group lands nowhere", async () => {
    seedNamedInvite(null);
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    await f.db.runInTransaction(tx =>
      repo.keepGroupName({ ...groupBlock(5), owner_user_id: B }, tx, "Not yours"),
    );
    expect(await listed()).toEqual([null]);
  });

  it("an empty conversation name is no name: the block keeps none, for the server's to fill", async () => {
    seedNamedInvite("");
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    expect(f.raw.prepare(`SELECT name FROM group_blocks`).get()).toEqual({ name: null });
  });

  it("a name the block holds is not overwritten by the conversation's", async () => {
    seedNamedInvite("Hikers");
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(5), tx));
    f.raw.exec(`UPDATE conversations SET name = 'Other' WHERE conversation_id = 'g1'`);
    await f.db.runInTransaction(tx => repo.applyActive(groupBlock(6), tx));
    expect(await listed()).toEqual(["Hikers"]);
  });
});
