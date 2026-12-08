/**
 * From the tap to the card: an account asks to join a public group, the server answers with the
 * group's owner and admins, and the requester's card goes to their devices — over the rows the
 * app itself writes, with the database as a device has it.
 *
 * Nothing here is arranged by hand between the request and the card:
 *   - the request is written by `writeJoinRequest`, the write the join screen makes, from the
 *     group as discovery answers it;
 *   - the answer is settled by the real outbox flusher, with SYNCED;
 *   - the commit's own `conversations_changed` runs the distribution, as the app wires it;
 *   - the distribution reads the admins' devices through the real key road (`keysByRelation`)
 *     and the real relation decider.
 *
 * And the database has TWO connections, as on a device: plain reads go to a read connection
 * that can lag the commit which woke the reader. The specs before this one ran on a single
 * connection, where a read always shows the last commit, and answered the device read from a
 * list: both hid a requester whose card never left because the owner it had just been told about
 * was read as a stranger a moment after the answer was stored.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as fs from "node:fs";
import * as path from "node:path";
import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { writeJoinRequest } from "@/core/use-cases/groups/writeJoinRequest";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import {
  bindPlaneOf,
  committedReadRelationOf,
  readRelationOf,
  relationOf,
  wantRelationOf,
} from "@/infrastructure/delivery/planeOf";
import { rosterRefreshByRelation } from "@/infrastructure/delivery/keysByRelation";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeLanedTestDb, type LanedTestDb } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  SELF,
  SELF_DEVICE,
  makeHarness,
  type Harness,
} from "../helpers/profileDistributionHarness";

const GROUP = "0b6f2f0e-7c1d-4a55-9d3e-2f1f6f3a9c10";
const OWNER = "owner-account";
const ADMIN = "admin-account";
const MEMBER = "plain-member";

/** A public group as `discovery.search-groups` answers it to an account that is not in it. */
const FROM_SEARCH = {
  conversation_id: GROUP,
  conversation_type: "GROUP",
  name: "Open group",
  description: null,
  public_description: "Anyone may ask",
  avatar_url: null,
  public_avatar_cid: null,
  is_public: 1,
  crypto_model: "archive",
  screenshot_block_enabled: 0,
  join_allowed_tiers: "",
  slug: "open-group",
  status: "ACTIVE",
  created_by: OWNER,
  created_at: "2026-12-01T10:00:00.000Z",
  updated_at: "2026-12-01T10:00:00.000Z",
  last_message_at: null,
};
/** The same group as `discovery.find-by-slug` answers it (a link): fewer columns, no model. */
const FROM_LINK = {
  conversation_id: GROUP,
  conversation_type: "GROUP",
  name: "Open group",
  description: null,
  public_description: "Anyone may ask",
  avatar_url: null,
  public_avatar_cid: null,
  is_public: 1,
  screenshot_block_enabled: 0,
  join_allowed_tiers: "",
  slug: "open-group",
  status: "ACTIVE",
  created_by: OWNER,
  created_at: "2026-12-01T10:00:00.000Z",
};

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

interface World {
  ldb: LanedTestDb;
  h: Harness;
  conversations: ConversationRepository;
  participants: ConversationParticipantRepository;
  /** An account's roster, read on the road its relation names (the app's key road). */
  rosterOf: (userId: string) => Promise<unknown>;
  /** Every key read that went to the server or a door, as `plane:account`. */
  keyReads: string[];
  /** The key reads that were refused as "no relation" (what a device logs as not shared). */
  refused: string[];
  unbind: () => void;
  stopWiring: () => void;
}
let w: World;
let open = false;

/**
 * The stack, as the app builds it: two connections, the real decider bound to the database,
 * the admins' devices read through the key road, and every `conversations_changed` running the
 * distribution. `wired: false` leaves the distribution unwired (the app is not running it yet).
 */
async function world(opts: { wired?: boolean } = {}): Promise<World> {
  const ldb = await makeLanedTestDb({ separateReadConnection: true });
  const keyReads: string[] = [];
  const refused: string[] = [];
  const verdict = { anchor: "matched", roster: "unchanged", rosterVersion: 1 } as const;
  const rosterOf = rosterRefreshByRelation({
    selfUserId: SELF,
    // What the composition root hands the key road.
    // MUTATION: `readRelationOf` — the read connection's answer; with it the lagging spec below
    //   sends no card and settles the owner as unreachable.
    readRelationOf: committedReadRelationOf,
    account: async id => (keyReads.push(`account:${id}`), verdict),
    door: async id => (keyReads.push(`door:${id}`), verdict),
  });
  const h = await makeHarness({
    db: ldb,
    relationOf,
    wantRelationOf,
    // A device list is read after the account's roster, on the road its relation names.
    devicesGate: async userId => {
      try {
        await rosterOf(userId);
      } catch (err) {
        if (err instanceof NoSharedConversationError) refused.push(`${userId}:${err.reason}`);
        throw err;
      }
    },
  });
  const unbind = bindPlaneOf({ selfUserId: SELF, db: h.db, closing: () => false });
  const stopWiring =
    opts.wired === false
      ? () => undefined
      : ldb.emitter.on("conversations_changed", () => h.dist.requestReconcile("conversations"));
  h.setDevices(OWNER, ["o-1"]);
  h.setDevices(ADMIN, ["a-1", "a-2"]);
  h.setDevices(MEMBER, ["m-1"]);
  open = true;
  return {
    ldb,
    h,
    conversations: new ConversationRepository(h.db as never),
    participants: new ConversationParticipantRepository(h.db as never),
    rosterOf,
    keyReads,
    refused,
    unbind,
    stopWiring,
  };
}

afterEach(async () => {
  if (!open) return;
  open = false;
  w.stopWiring();
  w.unbind();
  await w.h.db.close();
});

/** The join screen's write: what `useJoinRequest` does once its checks pass. */
async function ask(
  discovered: Record<string, unknown> = FROM_SEARCH,
  at = "2026-12-03T14:11:40.000Z",
) {
  const held = await w.participants.find(GROUP, SELF);
  const heldLocally = (await w.conversations.findById(GROUP)) !== null;
  await w.h.db.runInTransaction(tx =>
    writeJoinRequest(
      {
        conversationRepo: w.conversations,
        participantRepo: w.participants,
        outboxRepo: w.h.outbox,
        profileKeyRepo: w.h.keys,
      },
      {
        conversationId: GROUP,
        userId: SELF,
        participantId: held?.participant_id ?? "5d0c3c3a-1111-4222-8333-444455556666",
        requestedAt: at,
        heldLocally,
        discovered,
      },
      tx,
    ),
  );
}

/** The server's answer reaches the outbox: the real flusher sends the row and settles its ack. */
async function answered(admins: string[] = [ADMIN, OWNER]) {
  const base = makeDeps(makeOutbox([]), async () => ({})).deps;
  const flusher = OutboxFlusher.create(
    {
      ...base,
      outbox: w.h.outbox,
      db: w.ldb.db,
      emitter: w.ldb.emitter,
      sentCallCount: () => 0,
      recordJoinRequestAdmins: (input: never, tx: never) =>
        settleJoinRequestAdmins(w.h.keys, input, tx),
      rpc: {
        invoke: async (op: string) => {
          // Only the request is answered here; the mail the card rides is read off the outbox.
          if (op !== "join-request.create") throw new Error(`not answered in this spec: ${op}`);
          return { ok: true, admin_user_ids: admins };
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  await flusher.start();
  const status = () =>
    (
      w.ldb.raw
        .prepare(`SELECT status FROM outbox WHERE op = 'join-request.create' ORDER BY rowid DESC`)
        .get() as { status: string }
    ).status;
  for (let i = 0; i < 200 && status() !== "SYNCED"; i += 1) {
    await new Promise(r => setTimeout(r, 5));
  }
  await flusher.stop();
  expect(status()).toBe("SYNCED");
  await w.h.settle();
}

const cards = () =>
  // Queued a few at a time (`JOIN_ADMIN_GRANTS_AT_ONCE`): their order is no fact.
  w.h
    .mail()
    .map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier])
    .sort((a, b) => `${a[0]}/${a[1]}`.localeCompare(`${b[0]}/${b[1]}`));
const ALL_ASKED = [
  [ADMIN, "a-1", PROFILE_TIER_CARD],
  [ADMIN, "a-2", PROFILE_TIER_CARD],
  [OWNER, "o-1", PROFILE_TIER_CARD],
];

async function wantFrom(userId: string, deviceId: string, dist = w.h.dist) {
  const bytes = encodeProfileWant({
    requesterUserId: userId,
    requesterDeviceId: deviceId,
    ownerUserId: SELF,
    tierWanted: PROFILE_TIER_FULL,
    epochHeld: 0,
  });
  const out = await w.h.db.runInTransaction(tx =>
    dist.receive({
      selfDeviceId: SELF_DEVICE,
      kind: MAIL_KIND_PROFILE_WANT,
      bytes,
      session: { userId, deviceId },
      tx,
    }),
  );
  out.after();
  await w.h.settle();
}

describe("the rows a join request really leaves on the requester's device", () => {
  it.each([
    ["found by search", FROM_SEARCH],
    ["opened from a link", FROM_LINK],
  ])(
    "a group %s: a pending row of its own, the group's row, and the admins the server named",
    async (_n, discovered) => {
      w = await world();
      await w.h.giveRoot(1);
      await ask(discovered);
      await answered();
      const mine = w.ldb.raw
        .prepare(
          `SELECT acceptance_status, requested_by, left_at, role FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ?`,
        )
        .get(GROUP, SELF);
      expect(mine).toEqual({
        acceptance_status: "PENDING",
        requested_by: SELF,
        left_at: null,
        role: "MEMBER",
      });
      const group = w.ldb.raw
        .prepare(
          `SELECT conversation_type, deleted_at, is_public FROM conversations WHERE conversation_id = ?`,
        )
        .get(GROUP);
      expect(group).toEqual({ conversation_type: "GROUP", deleted_at: null, is_public: 1 });
      const named = w.ldb.raw
        .prepare(
          `SELECT admin_user_id FROM profile_join_admins WHERE conversation_id = ? ORDER BY 1`,
        )
        .all(GROUP);
      // The owner is on the server's list, not only the admins.
      expect(named).toEqual([{ admin_user_id: ADMIN }, { admin_user_id: OWNER }]);
      // The requester holds nobody else's row of the group: it sees nothing of it.
      const others = w.ldb.raw
        .prepare(`SELECT COUNT(*) AS c FROM conversation_participants WHERE user_id != ?`)
        .get(SELF);
      expect(others).toEqual({ c: 0 });
      // And over those rows the decider relates the requester to the people asked, alone.
      for (const asked of [OWNER, ADMIN]) {
        expect([
          await relationOf(asked),
          await readRelationOf(asked),
          await committedReadRelationOf(asked),
        ]).toEqual(["account", "account", "account"]);
      }
      expect(await committedReadRelationOf(MEMBER)).toBe("none");
    },
  );
});

describe("request, answer, card: nothing in between is done by hand", () => {
  it.each([
    ["found by search", FROM_SEARCH],
    ["opened from a link", FROM_LINK],
  ])(
    "a group %s: the answer's own commit sends the card to every device of the owner and admins",
    async (_n, discovered) => {
      w = await world();
      await w.h.giveRoot(1);
      await ask(discovered);
      // Asked, not answered: nobody is named yet, nothing is read and nothing is sent.
      await w.h.dist.reconcile([{ automatic: true }]);
      expect(cards()).toEqual([]);
      expect(w.keyReads).toEqual([]);

      await answered();
      expect(cards()).toEqual(ALL_ASKED);
      // Their rosters were read from the server, as the requester the server knows it to be.
      expect([...w.keyReads].sort()).toEqual([`account:${ADMIN}`, `account:${OWNER}`]);
      expect(w.refused).toEqual([]);
    },
  );

  it("a member the server did not name is given nothing, and its keys are never asked for", async () => {
    w = await world();
    await w.h.giveRoot(1);
    await ask();
    await answered([OWNER]);
    await wantFrom(MEMBER, "m-1");
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
    expect(w.keyReads).toEqual([`account:${OWNER}`]);
  });
});

describe("the read connection lags the answer's commit, as it does on a device", () => {
  it("the card still goes: who is related is read from what is committed", async () => {
    w = await world();
    await w.h.giveRoot(1);
    await ask();
    // A read is still open on the read connection when the answer lands: it stays on the
    // moment before the admins were named.
    const release = w.ldb.read!.holdSnapshot();
    await answered();
    // The lag is real: a plain read does not see the owner yet, the committed one does.
    expect(await readRelationOf(OWNER)).toBe("none");
    expect(await committedReadRelationOf(OWNER)).toBe("account");
    // MUTATION: the key road asked on the read connection — the owner is "no relation, nothing
    //   asked", settled as unreachable, and no card is queued for anyone.
    expect(w.refused).toEqual([]);
    expect(cards()).toEqual(ALL_ASKED);
    release();
    expect(await readRelationOf(OWNER)).toBe("account");
  });

  it("the admin device that asks while the read connection lags is verified and answered", async () => {
    w = await world({ wired: false });
    await w.h.giveRoot(1);
    await ask();
    const release = w.ldb.read!.holdSnapshot();
    await answered([OWNER]);
    // Its want is opened only once its account's roster is held: that read goes first.
    // MUTATION: asked on the read connection — "no relation", the want is never opened.
    await expect(w.rosterOf(OWNER)).resolves.toMatchObject({ anchor: "matched" });
    expect(w.keyReads).toEqual([`account:${OWNER}`]);
    await wantFrom(OWNER, "o-1");
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
    release();
  });
});

describe("a request that was answered before this start of the app", () => {
  it("the first pass of the start sends the card: nothing waits for a new request", async () => {
    // The answer was stored while nothing ran the distribution (an older build, or the app
    // killed between the answer and the pass).
    w = await world({ wired: false });
    await w.h.giveRoot(1);
    await ask();
    await answered();
    expect(cards()).toEqual([]);
    // A start: a service with no memory, and the pass every start asks for.
    const started = w.h.newDist();
    started.requestReconcile("admitted");
    await w.h.settle();
    expect(cards()).toEqual(ALL_ASKED);
    expect(w.refused).toEqual([]);
  });

  it("an admin device whose want arrives after the start is answered with the card", async () => {
    w = await world({ wired: false });
    await ask();
    await answered([OWNER]);
    // No root yet at the first pass (a start before the profile keys are back): nothing to give.
    const started = w.h.newDist();
    started.requestReconcile("admitted");
    await w.h.settle();
    expect(cards()).toEqual([]);
    await w.h.giveRoot(1);
    await wantFrom(OWNER, "o-1", started);
    expect(cards()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
  });
});

describe("it ends with the request", () => {
  it("withdrawn: the people it asked are strangers again, and nothing more is read or sent", async () => {
    w = await world();
    await w.h.giveRoot(1);
    await ask();
    await answered();
    const before = cards().length;
    const readsBefore = w.keyReads.length;
    // The withdrawal the join screen writes.
    await w.h.db.runInTransaction(tx =>
      w.participants.markLeftLocal(GROUP, SELF, "2026-12-03T14:20:00.000Z", tx),
    );
    await w.h.settle();
    expect(await committedReadRelationOf(OWNER)).toBe("none");
    expect(await relationOf(OWNER)).toBe("none");
    await wantFrom(OWNER, "o-1");
    await w.h.dist.reconcile([{ automatic: true }]);
    expect(cards().length).toBe(before);
    expect(w.keyReads.length).toBe(readsBefore);
  });

  it("asked again after a withdrawal: the new answer sends the card again", async () => {
    w = await world();
    await w.h.giveRoot(1);
    await ask();
    await answered([OWNER]);
    await w.h.db.runInTransaction(tx =>
      w.participants.markLeftLocal(GROUP, SELF, "2026-12-03T14:20:00.000Z", tx),
    );
    await w.h.settle();
    await ask(FROM_SEARCH, "2026-12-03T14:25:00.000Z");
    await answered([OWNER]);
    expect(await committedReadRelationOf(OWNER)).toBe("account");
    expect(cards().filter(c => c[0] === OWNER).length).toBeGreaterThanOrEqual(1);
    expect(w.refused).toEqual([]);
  });
});

describe("the app's own wiring", () => {
  const read = (file: string) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

  it("the join screen writes the request through the write these specs drive", () => {
    const hook = read("src/presentation/hooks/useJoinRequest.ts");
    expect(hook).toContain("writeJoinRequest(");
    expect(hook).not.toContain("participantRepo.insertLocal(");
  });

  // That the app hands every key road the committed read is held where the key roads are
  // listed, in account-plane-ops-guard.test.ts.
});
