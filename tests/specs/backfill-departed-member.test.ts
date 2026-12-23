/**
 * A member who left while this device was away, or before it was linked, does not stay in the
 * group on it.
 *
 * Seen on a second device: "Someone is in this group that nobody added", and one member more than
 * every other device counted. The server's snapshot states only who is in a group now and the
 * device applied it as upserts: a member who left had no row in the page, so the row this device
 * still held stayed active, and the cursor seeded past the departure never pulled it (a plain
 * sign-out used to re-run the snapshot from 0 over the same database; a device a week behind
 * runs the same snapshot). A device that never held the row was seated by the admins' topic
 * replaying a week of approvals from 0. A sign-out now keeps the snapshot's marks with the
 * database: the sign-in runs no snapshot, and the departure arrives as its own event.
 *
 * The REAL runner over real SQLite, the real participant, conversation and sync-state
 * repositories; the server's pages scripted.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
const mockPages: { next: Array<Record<string, unknown>>; asked: number } = { next: [], asked: 0 };
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: async () => {
    mockPages.asked += 1;
    const page = mockPages.next.shift();
    if (!page) throw new Error("no page scripted");
    return page;
  },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import {
  applyBackfillPage,
  newHeldRows,
  runBackfill,
  runInitialBackfill,
  runMembersSnapshotOnce,
} from "@/infrastructure/sync/backfillSnapshot";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  closeUnlistedMembers,
  ConversationParticipantRepository,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { GroupBanRepository } from "@/data/repositories/GroupBanRepository";
import { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { PROFILE_WANTED } from "@/data/repositories/userStub";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";

const ME = "me";
const G = "g1";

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

const member = (userId: string, seq: number, over: Record<string, unknown> = {}) => ({
  participant_id: `p-${userId}`,
  conversation_id: G,
  user_id: userId,
  role: "MEMBER",
  acceptance_status: "ACCEPTED",
  joined_at: "t",
  left_at: null,
  invited_by: null,
  requested_by: null,
  ghost_trail_exempt: 0,
  server_seq: seq,
  ...over,
});

/** One page of the group: its listed members, the conversation's tip, and whether the list is complete. */
const page = (
  listed: Array<Record<string, unknown>>,
  tip: number | null,
  opts: { stated?: boolean; extraTips?: Record<string, number> } = {},
) => ({
  cursor: null,
  conversations: [
    {
      conversation_id: G,
      conversation_type: "GROUP",
      is_public: 1,
      crypto_model: "archive",
      seq_domain: "server",
      server_seq: 1,
      created_by: "a",
    },
  ],
  participants: listed,
  topic_tips: {
    ...(tip === null ? {} : { [`conversation/${G}`]: tip }),
    ...(opts.extraTips ?? {}),
  },
  topic_tips_unread: [],
  ...(opts.stated === false ? {} : { participant_lists: [G] }),
});

const held = (userId: string) =>
  db.raw
    .prepare(
      `SELECT left_at, left_seq, server_seq FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(G, userId) as
    { left_at: string | null; left_seq: number | null; server_seq: number } | undefined;
const active = async () => (await participants.listActive(G)).map(p => p.user_id).sort();
const floor = () =>
  (
    db.raw
      .prepare(`SELECT members_stated_seq FROM conversations WHERE conversation_id = ?`)
      .get(G) as {
      members_stated_seq: number | null;
    }
  ).members_stated_seq;

/** What `clearAllCaches` does to AsyncStorage on any sign-out. */
async function signOutSweep(): Promise<void> {
  const keys = (await AsyncStorage.getAllKeys()).filter(key => !keptBySignOut(key));
  await AsyncStorage.multiRemove(keys);
}

/** What this device held before it signed out: me, a, b and se, all active at seq 5, cursor 5. */
async function heldBefore() {
  mockPages.next = [page([member(ME, 2), member("a", 3), member("b", 4), member("se", 5)], 5)];
  await runInitialBackfill(infra(), ME);
  expect(await active()).toEqual(["a", "b", ME, "se"].sort());
  // A plain sign-out keeps the database, and sweeps the settings store.
  await signOutSweep();
}

const conversationCursor = () =>
  (
    db.raw
      .prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`)
      .get(`conversation/${G}`) as { last_seq: number }
  ).last_seq;

beforeAll(() => {
  for (const m of ["warn", "info", "log"] as const) {
    jest.spyOn(console, m).mockImplementation(() => {});
  }
});
beforeEach(async () => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db as never);
  mockPages.next = [];
  mockPages.asked = 0;
  await AsyncStorage.clear();
});
afterEach(() => db.close());

describe("the snapshot converges a departure this device missed", () => {
  it("a sign-out across the departure: the sign-in runs no snapshot, and the departure lands as its event", async () => {
    await heldBefore();
    const asked = mockPages.asked;
    // A sign-in: a new stack over the same database. No page is scripted.
    // MUTATION: the done mark swept with the settings store — the sign-in asks a page again.
    expect(await runInitialBackfill(infra(), ME)).toBe("done");
    expect(mockPages.asked).toBe(asked);
    // The cursor stands before the departure ("se" left at seq 7), so the delta pass pulls it.
    expect(conversationCursor()).toBe(5);
    await participants.upsertFromSync(
      member("se", 7, { left_at: "t7" }) as ParticipantSyncInput,
      db.tx() as never,
    );
    expect(await active()).toEqual(["a", "b", ME].sort());
    expect(held("se")?.left_at).not.toBeNull();
  });

  it("a device a week behind: the gap's snapshot closes the member the list leaves out, at the tip", async () => {
    await heldBefore();
    // "se" left at seq 7; the page lists the three who remain, read at tip 9.
    mockPages.next = [page([member(ME, 2), member("a", 3), member("b", 4)], 9)];
    await runBackfill(infra(), ME);
    // MUTATION: no sweep — "se" stays active, the count one too many, the alarm red.
    expect(await active()).toEqual(["a", "b", ME].sort());
    // Closed with the tip as its committed end: the sender-key retirement reads it.
    // MUTATION: closed without a seq — `left_seq` empty, the retired chain never read as ended.
    expect(held("se")).toMatchObject({ left_seq: 9, server_seq: 9 });
    expect(held("se")?.left_at).not.toBeNull();
    expect(floor()).toBe(9);
  });

  it("the closed member's sender-key chain reads as ended by the member leaving", async () => {
    await heldBefore();
    db.raw
      .prepare(
        `INSERT INTO sender_keys (conversation_id, sender_user_id, sender_device_id, epoch, sealed_state, updated_at)
         VALUES (?, 'se', 'se-1', 1, 'x', '2000-01-01T00:00:00.000Z')`,
      )
      .run(G);
    mockPages.next = [page([member(ME, 2), member("a", 3), member("b", 4)], 9)];
    await runBackfill(infra(), ME);
    const chains = await new SenderKeyRepository(db as never).listRetiredPeerChains(
      ME,
      "me-1",
      new Date(Date.now() + 60_000).toISOString(),
      db.tx() as never,
    );
    expect(chains).toEqual([
      expect.objectContaining({ sender_user_id: "se", ended_by: "member-left" }),
    ]);
  });
});

describe("what the sweep never closes", () => {
  it("a member above the tip, a list with no tip, a list not stated complete, the own row, another's open request", async () => {
    await heldBefore();
    // An open join request this device holds as an admin (the admins' topic's).
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, requested_by, server_seq)
         VALUES ('p-req', ?, 'req', 'MEMBER', 'PENDING', 't', 'req', 6)`,
      )
      .run(G);
    // A member admitted after the tip the list was read at.
    await participants.upsertFromSync(member("late", 12) as ParticipantSyncInput, db.tx() as never);

    // No tip read with the conversation: nothing proves who left before the read.
    mockPages.next = [page([member(ME, 2), member("a", 3)], null)];
    await runBackfill(infra(), ME);
    expect(await active()).toEqual(["a", "b", "late", ME, "se"].sort());

    // An older server: no list is stated complete.
    // MUTATION: the key not required — an old server's page closes members it never meant to.
    mockPages.next = [page([member(ME, 2), member("a", 3)], 9, { stated: false })];
    await runBackfill(infra(), ME);
    expect(await active()).toEqual(["a", "b", "late", ME, "se"].sort());

    // Stated, at tip 9: b and se go; "late" (seq 12) and the open request stay.
    mockPages.next = [page([member(ME, 2), member("a", 3)], 9)];
    await runBackfill(infra(), ME);
    // MUTATION: the tip bound dropped — a member admitted after the read is closed.
    expect(await active()).toEqual(["a", "late", ME].sort());
    expect(held("req")?.left_at).toBeNull();
  });

  it("a page that does not list this account as an accepted member closes nobody", async () => {
    await heldBefore();
    // A requester's page: its own PENDING row alone (a server that named the group anyway).
    mockPages.next = [page([member(ME, 8, { acceptance_status: "PENDING", requested_by: ME })], 9)];
    await runBackfill(infra(), ME);
    // MUTATION: the own row not required — a requester's one-row page closes every member held.
    expect(await active()).toEqual(["a", "b", "se"].sort());
  });
});

describe("the sweep, by itself", () => {
  it("answers the members it closed: none above the tip, none listed, never the own row", async () => {
    await heldBefore();
    await participants.upsertFromSync(member("late", 12) as ParticipantSyncInput, db.tx() as never);
    const closed = await closeUnlistedMembers(db.tx() as never, participants, {
      conversationId: G,
      selfUserId: ME,
      keep: ["a"],
      atOrBelowSeq: 9,
      leftAt: "t9",
    });
    // MUTATION: the tip bound dropped — a member admitted after the read is named as closed.
    expect(closed.sort()).toEqual(["b", "se"]);
    expect(
      await closeUnlistedMembers(db.tx() as never, participants, {
        conversationId: G,
        selfUserId: ME,
        keep: [],
        atOrBelowSeq: 9,
        leftAt: "t9",
      }),
    ).toEqual([]);
  });
});

describe("an older event seats nobody a complete list left out", () => {
  const approved = (seq: number): ParticipantSyncInput =>
    member("se", seq, { requested_by: "se" }) as ParticipantSyncInput;

  it("an empty device: the list at tip 9 without 'se'; their approval at seq 4 replayed from the admins' topic seats nobody", async () => {
    mockPages.next = [page([member(ME, 2), member("a", 3), member("b", 4)], 9)];
    await runInitialBackfill(infra(), ME);
    await participants.upsertFromSync(approved(4), db.tx() as never);
    // MUTATION: the floor not asked — the replay seats a member who left before this link.
    expect(held("se")).toBeUndefined();
    expect(await active()).toEqual(["a", "b", ME].sort());
  });

  it("a re-join after the floor lands, and a departure or a request at any seq is never refused", async () => {
    mockPages.next = [page([member(ME, 2), member("a", 3)], 9)];
    await runInitialBackfill(infra(), ME);
    await participants.upsertFromSync(approved(11), db.tx() as never);
    expect(await active()).toEqual(["a", ME, "se"].sort());
    // An open request below the floor is the admins' topic's rule, not this one.
    await participants.upsertFromSync(
      member("asker", 5, {
        acceptance_status: "PENDING",
        requested_by: "asker",
      }) as ParticipantSyncInput,
      db.tx() as never,
    );
    expect(held("asker")).toBeDefined();
  });

  it("a member it seats is asked for its profile; one it refuses is not", async () => {
    mockPages.next = [page([member(ME, 2), member("a", 3)], 9)];
    await runInitialBackfill(infra(), ME);
    db.emitted.length = 0;
    await participants.upsertFromSync(approved(4), db.tx() as never);
    expect(db.emitted.map(e => e.topic)).not.toContain(PROFILE_WANTED);
    await participants.upsertFromSync(approved(12), db.tx() as never);
    expect(db.emitted.map(e => e.topic)).toContain(PROFILE_WANTED);
  });
});

describe("the admins' topic starts where its page read it", () => {
  it("registered at the page's tip of the admins' topic, not at 0; unread, at 0", async () => {
    const admins = `group/${G}/admins`;
    const page1 = {
      ...page([member(ME, 2, { role: "ADMIN" }), member("a", 3)], 9, {
        extraTips: { [admins]: 21 },
      }),
      group_bans: [],
      group_ban_lists: [G],
    };
    // The page alone, before the run seeds anything after its last page: the topic is
    // registered, and the engine subscribes to it, as the page commits.
    await applyBackfillPage(page1 as never, infra(), ME, new Date().toISOString(), newHeldRows());
    const cursor = () =>
      (
        db.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(admins) as {
          last_seq: number;
        }
      ).last_seq;
    // MUTATION: registered at 0 — a week of approvals replays over the stated members.
    expect(cursor()).toBe(21);

    db.raw.prepare(`DELETE FROM local_sync_state WHERE topic = ?`).run(admins);
    mockPages.next = [
      {
        ...page([member(ME, 2, { role: "ADMIN" }), member("a", 3)], 9),
        group_bans: [],
        group_ban_lists: [G],
        topic_tips_unread: [admins],
      },
    ];
    await runBackfill(infra(), ME);
    expect(cursor()).toBe(0);
  });
});

describe("once per device after the update", () => {
  /** The participants reconcile, scripted: what the server's whole list of a group says. */
  const reconciler = (opts: { fail?: boolean } = {}) => {
    const read: string[] = [];
    return {
      read,
      reconcile: async (cid: string) => {
        read.push(cid);
        if (opts.fail) throw new Error("offline");
        await participants.markLeftLocal(cid, "se", "t9", db.tx() as never, 9);
      },
    };
  };
  const before = async () => {
    // The snapshot this device ran before the update: no list stated complete, no mark.
    mockPages.next = [
      page([member(ME, 2), member("a", 3), member("b", 4), member("se", 5)], 5, { stated: false }),
    ];
    await runInitialBackfill(infra(), ME);
  };

  it("each group is read whole, once, and the departed member closed — no whole snapshot", async () => {
    await before();
    const r = reconciler();
    // No page is scripted: a whole snapshot would throw here.
    // MUTATION: a whole snapshot again — every start against an older server runs one.
    // MUTATION: not run — the departed member stays until someone opens the group.
    expect(await runMembersSnapshotOnce(infra(), ME, r.reconcile)).toBe(true);
    expect(r.read).toEqual([G]);
    expect(await active()).toEqual(["a", "b", ME].sort());
    expect(await runMembersSnapshotOnce(infra(), ME, r.reconcile)).toBe(false);
    expect(r.read).toEqual([G]);
  });

  it("a group read while offline leaves the mark unwritten, and the next start reads it again", async () => {
    await before();
    // MUTATION: the mark written whatever failed — a group read offline is never converged.
    expect(await runMembersSnapshotOnce(infra(), ME, reconciler({ fail: true }).reconcile)).toBe(
      true,
    );
    const r = reconciler();
    expect(await runMembersSnapshotOnce(infra(), ME, r.reconcile)).toBe(true);
    expect(r.read).toEqual([G]);
    expect(await runMembersSnapshotOnce(infra(), ME, r.reconcile)).toBe(false);
  });

  it("no snapshot done yet: the initial one converges, nothing more runs", async () => {
    expect(await runMembersSnapshotOnce(infra(), ME, reconciler().reconcile)).toBe(false);
  });

  it("a server that states the lists: a whole run of them writes the mark, empty pages too", async () => {
    mockPages.next = [{ cursor: null, conversations: [], participant_lists: [] }];
    await runInitialBackfill(infra(), ME);
    expect(await runMembersSnapshotOnce(infra(), ME, reconciler().reconcile)).toBe(false);
  });

  it("the composition root runs it after the first catch-up of each start", () => {
    const root = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    // MUTATION: not wired — the stale rows wait for a gap.
    expect(root).toMatch(
      /await catchUp\(\);[\s\S]{0,1600}runMembersSnapshotOnce\(live, membersUser, cid =>\s*reconcileConversationParticipants\(live, cid\)/,
    );
  });
});
