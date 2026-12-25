/**
 * A request or invitation of this account that ended while the device was away does not stay
 * pending on it.
 *
 * The snapshot states only rows that still stand, and the device applies a page as upserts of the
 * rows it lists: its own request rejected while it was away was never listed again, so it stayed
 * "pending" for good and the group refused a new request from the screen. Page 0 now states every conversation where the account's own row still stands; an
 * own pending row held before the call, in a server conversation the list leaves out, is closed
 * as a withdrawal leaves it.
 *
 * The REAL runner over real SQLite, the real participant, conversation and sync-state
 * repositories; the server's pages scripted.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
type ScriptedPage = Record<string, unknown> | (() => Promise<Record<string, unknown>>);
const mockPages: { next: ScriptedPage[]; asked: number } = { next: [], asked: 0 };
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: async () => {
    mockPages.asked += 1;
    const page = mockPages.next.shift();
    if (!page) throw new Error("no page scripted");
    return typeof page === "function" ? page() : page;
  },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { runBackfill, runInitialBackfill } from "@/infrastructure/sync/backfillSnapshot";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  type ParticipantSyncInput,
  OPEN_JOIN_REQUEST_SQL,
} from "@/data/repositories/ParticipantRoomRepositories";
import { GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import { GROUP_INVITATIONS_SQL } from "@/data/sql/groupInvitations";

const ME = "me";

let db: TestDb;
let participants: ConversationParticipantRepository;

function infra() {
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
      db: { ...db, runInTransaction: <T>(fn: (t: unknown) => Promise<T>) => fn(db.tx()) },
      syncStateRepo: new SyncStateRepository(db as never),
      conversationRepo: new ConversationRepository(db as never),
      participantRepo: participants,
      groupBanRepo: new GroupBanRepository(db as never),
      syncEngine: { subscribeTopic: () => undefined },
      emitter: {
        emit: () => undefined,
        emitImmediate: () => undefined,
        runCoalesced: async (fn: () => Promise<void>) => fn(),
      },
      isThisDeviceMember: () => false,
      enqueueSenderKeyPull: () => undefined,
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  ) as never;
}

/** A group this device holds: a public one the server holds, or one held on devices only. */
function group(id: string, domain: "server" | "author" = "server", type = "GROUP") {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, is_public, seq_domain)
       VALUES (?, ?, ?, 'owner', 't', 't', ?, ?)`,
    )
    .run(id, type, `name of ${id}`, domain === "server" ? 1 : 0, domain);
}

const row = (conversationId: string, seq: number | null, over: Record<string, unknown> = {}) => ({
  participant_id: `p-${conversationId}`,
  conversation_id: conversationId,
  user_id: ME,
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: "2026-12-01T00:00:00.000Z",
  left_at: null,
  invited_by: null,
  requested_by: ME,
  ghost_trail_exempt: 0,
  server_seq: seq,
  ...over,
});

async function hold(
  conversationId: string,
  seq: number | null,
  over: Record<string, unknown> = {},
): Promise<void> {
  await participants.upsertFromSync(
    row(conversationId, seq, over) as ParticipantSyncInput,
    db.tx() as never,
  );
}
const request = (conversationId: string, seq: number | null = 5) => hold(conversationId, seq);
const invitation = (conversationId: string, seq: number | null = 5) =>
  hold(conversationId, seq, { requested_by: null, invited_by: "owner" });

/** Page 0 of an account with nothing else to serve, naming the conversations it still stands in. */
const page0 = (open?: string[], over: Record<string, unknown> = {}) => ({
  cursor: null,
  conversations: [],
  participants: [],
  topic_tips: {},
  topic_tips_unread: [],
  ...(open === undefined ? {} : { own_open_conversations: open }),
  ...over,
});

function ownRequest(
  conversationId: string,
  status: string,
  over: { syncedAt?: string | null; terminal?: number; attemptedAt?: string | null } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, terminal, attempts, conversation_id, enqueued_at, last_attempt_at, synced_at, user_id)
       VALUES (?, 'join-request.create', ?, '{}', ?, ?, 0, ?, '2026-12-01T00:00:00.000Z', ?, ?, ?)`,
    )
    .run(
      `ob-${conversationId}`,
      `k-${conversationId}`,
      status,
      over.terminal ?? 0,
      conversationId,
      over.attemptedAt ?? null,
      over.syncedAt ?? null,
      ME,
    );
}

const ownRow = (conversationId: string) =>
  db.raw
    .prepare(
      `SELECT acceptance_status, left_at, server_seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conversationId, ME) as
    { acceptance_status: string; left_at: string | null; server_seq: number | null } | undefined;
const isOpen = (conversationId: string) => ownRow(conversationId)?.left_at === null;
const openRequests = () =>
  (
    db.raw
      .prepare(
        `SELECT conversation_id FROM conversation_participants
          WHERE user_id = ? AND ${OPEN_JOIN_REQUEST_SQL} ORDER BY conversation_id`,
      )
      .all(ME) as Array<{ conversation_id: string }>
  ).map(r => r.conversation_id);
const invitations = () =>
  (db.raw.prepare(GROUP_INVITATIONS_SQL).all(ME) as Array<{ conversation_id: string }>).map(
    r => r.conversation_id,
  );

beforeAll(() => {
  for (const m of ["warn", "info", "log"] as const) {
    jest.spyOn(console, m).mockImplementation(() => {});
  }
});
beforeEach(() => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db as never);
  mockPages.next = [];
  mockPages.asked = 0;
});
afterEach(() => db.close());

describe("page 0's list closes the own pending rows it leaves out", () => {
  it("a request rejected while away is no longer pending, and the group can be asked again", async () => {
    group("g-rejected");
    await request("g-rejected");
    expect(openRequests()).toEqual(["g-rejected"]);
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: the closing step removed — the request stays pending for good.
    expect(openRequests()).toEqual([]);
    // The screens re-read from the close's own emits, for that conversation.
    expect(db.emitted).toEqual(
      expect.arrayContaining([
        { topic: "conversations_changed", payload: { conversationId: "g-rejected" } },
        { topic: "conversation_meta_changed:g-rejected", payload: undefined },
      ]),
    );
    // Closed as a withdrawal leaves it: still PENDING, left, its seq untouched.
    expect(ownRow("g-rejected")).toEqual({
      acceptance_status: "PENDING",
      left_at: expect.any(String),
      server_seq: 5,
    });
  });

  it("an invitation revoked while away leaves the invitations", async () => {
    group("g-revoked");
    await invitation("g-revoked");
    expect(invitations()).toEqual(["g-revoked"]);
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: only the account's own requests read before the call — the invitation stays.
    expect(invitations()).toEqual([]);
  });

  it("a page with no list closes nothing", async () => {
    group("g-1");
    await request("g-1");
    group("g-2");
    await invitation("g-2");
    // A server that does not state the list: page 0 without the key.
    mockPages.next = [page0(undefined)];

    await runBackfill(infra(), ME);

    // MUTATION: an absent key read as `[]`.
    expect(isOpen("g-1")).toBe(true);
    expect(isOpen("g-2")).toBe(true);
  });

  it("rows are judged against page 0's answer alone, never a later page's", async () => {
    group("g-1");
    await request("g-1");
    // Page 0 without the list, then a page that names one (no server sends it there).
    mockPages.next = [page0(undefined, { cursor: 1 }), page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: the rows kept past page 0 — judged against a later page's list.
    expect(mockPages.asked).toBe(2);
    expect(isOpen("g-1")).toBe(true);
  });

  it("a request and an invitation the list names stay open", async () => {
    group("g-asked");
    await request("g-asked");
    group("g-invited");
    await invitation("g-invited");
    group("g-ended");
    await request("g-ended");
    mockPages.next = [page0(["g-asked", "g-invited"])];

    await runBackfill(infra(), ME);

    // MUTATION: every row read before the call closed.
    expect(isOpen("g-asked")).toBe(true);
    expect(isOpen("g-invited")).toBe(true);
    expect(isOpen("g-ended")).toBe(false);
  });

  it("a request whose create is unsettled stays; one settled after the call stays; one settled before is closed", async () => {
    group("g-unsettled");
    await request("g-unsettled", null);
    ownRequest("g-unsettled", "INFLIGHT");
    group("g-parked");
    await request("g-parked", null);
    ownRequest("g-parked", "FAILED");
    group("g-settled-after");
    await request("g-settled-after", null);
    // Settled while page 0 was in flight: later than the call.
    ownRequest("g-settled-after", "SYNCED", { syncedAt: "2999-01-01T00:00:00.000Z" });
    group("g-settled-before");
    await request("g-settled-before", null);
    ownRequest("g-settled-before", "SYNCED", { syncedAt: "2000-01-01T00:00:00.000Z" });
    group("g-refused");
    await request("g-refused", null);
    ownRequest("g-refused", "FAILED", { terminal: 1 });
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: the outbox guard dropped — a request the server may have taken after the
    // list was read is closed under the user.
    expect(isOpen("g-unsettled")).toBe(true);
    expect(isOpen("g-parked")).toBe(true);
    expect(isOpen("g-settled-after")).toBe(true);
    expect(isOpen("g-settled-before")).toBe(false);
    // A request refused for good holds nothing on the server.
    expect(isOpen("g-refused")).toBe(false);
  });

  it("a row the server restated while page 0 was in flight stays", async () => {
    group("g-moved");
    await request("g-moved", 5);
    group("g-still");
    await request("g-still", 5);
    mockPages.next = [
      async () => {
        // Between the read and the answer, the row is stated again at a newer seq: something
        // the list's read could not know of.
        await hold("g-moved", 9);
        return page0([]);
      },
    ];

    await runBackfill(infra(), ME);

    // MUTATION: the "same seq" check dropped — a row that heard something newer than the
    // list is closed.
    expect(isOpen("g-moved")).toBe(true);
    expect(ownRow("g-moved")?.server_seq).toBe(9);
    expect(isOpen("g-still")).toBe(false);
  });

  it("a private group's invitation and a DM request are never closed", async () => {
    group("g-private", "author");
    await invitation("g-private");
    group("dm-1", "author", "DIRECT");
    await hold("dm-1", null, { requested_by: "peer" });
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: the `seq_domain` filter dropped — rows no server list can ever name, closed.
    expect(isOpen("g-private")).toBe(true);
    expect(isOpen("dm-1")).toBe(true);
  });

  it("a room's row is never judged: the list names groups alone", async () => {
    group("room-1", "server", "CHANNEL");
    await invitation("room-1");
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    // MUTATION: the GROUP filter dropped — a row of a kind the list never names, closed.
    expect(isOpen("room-1")).toBe(true);
  });

  it("a row already declined keeps its status and seq; the closed one keeps its seq", async () => {
    group("g-declined");
    await hold("g-declined", 7, {
      acceptance_status: "DECLINED",
      left_at: "2026-12-02T00:00:00.000Z",
    });
    group("g-open");
    await request("g-open", 4);
    mockPages.next = [page0([])];

    await runBackfill(infra(), ME);

    expect(ownRow("g-declined")).toEqual({
      acceptance_status: "DECLINED",
      left_at: "2026-12-02T00:00:00.000Z",
      server_seq: 7,
    });
    // MUTATION: closed by an upsert of a closed row instead of a withdrawal's mark.
    expect(ownRow("g-open")).toMatchObject({ acceptance_status: "PENDING", server_seq: 4 });
    expect(ownRow("g-open")?.left_at).not.toBeNull();
  });

  it("a request approved meanwhile is never closed, and its later page seats the member", async () => {
    group("g-approved");
    await request("g-approved", 5);
    let openWhenPage1Asked: boolean | null = null;
    mockPages.next = [
      page0(["g-approved"], { cursor: 1 }),
      async () => {
        openWhenPage1Asked = isOpen("g-approved");
        return {
          cursor: null,
          conversations: [
            {
              conversation_id: "g-approved",
              conversation_type: "GROUP",
              is_public: 1,
              crypto_model: "archive",
              seq_domain: "server",
              server_seq: 1,
              created_by: "owner",
            },
          ],
          participants: [row("g-approved", 8, { acceptance_status: "ACCEPTED" })],
          topic_tips: {},
          topic_tips_unread: [],
        };
      },
    ];

    await runBackfill(infra(), ME);

    // MUTATION: the list narrowed to pending rows — the approved request closed in between.
    expect(openWhenPage1Asked).toBe(true);
    expect(ownRow("g-approved")).toMatchObject({
      acceptance_status: "ACCEPTED",
      left_at: null,
      server_seq: 8,
    });
  });

  it("a resumed run asks no page 0 and closes nothing", async () => {
    group("g-1");
    await request("g-1");
    // An interrupted initial run, resumed at page 1.
    db.raw
      .prepare(`INSERT INTO snapshot_marks (id, resume_cursor, resume_tips) VALUES (1, 1, ?)`)
      .run(JSON.stringify({ lowest: {}, unread: [] }));
    // A later page that names a list (no server sends one there): read only for page 0.
    mockPages.next = [page0([])];

    await runInitialBackfill(infra(), ME);

    // MUTATION: the rows read before any page.
    expect(mockPages.asked).toBe(1);
    expect(isOpen("g-1")).toBe(true);
  });

  it("after the close, a re-invitation at a higher seq opens the row again", async () => {
    group("g-again");
    await invitation("g-again", 5);
    mockPages.next = [page0([])];
    await runBackfill(infra(), ME);
    expect(isOpen("g-again")).toBe(false);

    // The next statement of the row: invited again, at seq 6.
    await invitation("g-again", 6);

    // MUTATION: a seq written by the close — the re-invitation is taken for an older one.
    expect(isOpen("g-again")).toBe(true);
    expect(invitations()).toEqual(["g-again"]);
  });
});

describe("the requests cursor is not seeded past a request still on its way", () => {
  const REQUESTS = `user/${ME}/requests`;
  const requestsCursor = () =>
    (
      db.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(REQUESTS) as
        { last_seq: number } | undefined
    )?.last_seq;

  it("a request kept for a create sent and not settled leaves the requests topic unseeded", async () => {
    group("g-unsettled");
    await request("g-unsettled", null);
    ownRequest("g-unsettled", "PENDING", { attemptedAt: "2026-12-01T00:00:01.000Z" });
    mockPages.next = [page0([], { topic_tips: { [REQUESTS]: 12 } })];

    await runBackfill(infra(), ME);

    expect(isOpen("g-unsettled")).toBe(true);
    // MUTATION: the topic seeded anyway — an answer to that request, after the list's read
    // and at or below 12, never pulled.
    expect(requestsCursor()).toBeUndefined();
  });

  it("a create parked after it was sent still leaves the topic unseeded", async () => {
    group("g-parked");
    await request("g-parked", null);
    ownRequest("g-parked", "FAILED", { attemptedAt: "2026-12-01T00:00:01.000Z" });
    mockPages.next = [page0([], { topic_tips: { [REQUESTS]: 12 } })];

    await runBackfill(infra(), ME);

    expect(isOpen("g-parked")).toBe(true);
    expect(requestsCursor()).toBeUndefined();
  });

  it("a create never sent keeps its row open and the topic seeded", async () => {
    group("g-held");
    await request("g-held", null);
    // Waiting behind the profile's publish, or held while suspended: never attempted.
    ownRequest("g-held", "PENDING");
    mockPages.next = [page0([], { topic_tips: { [REQUESTS]: 12 } })];

    await runBackfill(infra(), ME);

    expect(isOpen("g-held")).toBe(true);
    // MUTATION: a create never sent counted — the topic left unseeded for nothing.
    expect(requestsCursor()).toBe(12);
  });

  it("a request tapped after the device's read and answered before the server's leaves the topic unseeded", async () => {
    mockPages.next = [
      async () => {
        // Tapped while page 0 was in flight, sent and settled, and refused before the list was
        // read: on no list, its answer below the tip.
        group("g-late");
        await request("g-late", null);
        ownRequest("g-late", "SYNCED", {
          attemptedAt: "2999-01-01T00:00:00.000Z",
          syncedAt: "2999-01-01T00:00:00.000Z",
        });
        return page0([], { topic_tips: { [REQUESTS]: 12 } });
      },
    ];

    await runBackfill(infra(), ME);

    // Not a row read before the call: not closed here; its refusal is pulled.
    expect(isOpen("g-late")).toBe(true);
    // MUTATION: asked of the rows read before the call alone — the topic seeded past the refusal.
    expect(requestsCursor()).toBeUndefined();
  });

  it("with nothing kept, the requests topic is seeded where page 0 read it", async () => {
    group("g-rejected");
    await request("g-rejected");
    mockPages.next = [page0([], { topic_tips: { [REQUESTS]: 12 } })];

    await runBackfill(infra(), ME);

    expect(isOpen("g-rejected")).toBe(false);
    expect(requestsCursor()).toBe(12);
  });
});
