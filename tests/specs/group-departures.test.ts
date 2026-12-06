/**
 * The members who stay close a departure the leaver did not sign (migration
 * 0092, drainGroupDepartures): rotation must not depend on the one who left
 * cooperating. Only a manager closes one — the owner, or an admin — read from
 * the chain's roles; a gone admin is the owner's; a vanished owner the
 * successor's, on the vanish proof.
 */
jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(),
}));
jest.mock("@/core/use-cases/groupState/extendGroupState", () => ({
  extendGroupState: jest.fn(),
}));

import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import {
  DEPARTURE_FALLBACK_MS,
  NOT_MINE_REST_MS,
  drainGroupDepartures,
  firstSigner,
} from "@/core/use-cases/groupState/drainGroupDepartures";
import {
  GroupDepartureOwedRepository,
  type OwedDeparture,
} from "@/data/repositories/GroupDepartureOwedRepository";
import { applyParticipantRemoved } from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const mockRefresh = refreshGroupState as jest.MockedFunction<typeof refreshGroupState>;
const mockExtend = extendGroupState as jest.MockedFunction<typeof extendGroupState>;

const NOW = "2026-10-02T12:00:00.000Z";
const input = { selfUserId: "me", nowIso: NOW };
const SIGNER = {
  accountIdentity: { publicKey: new Uint8Array(32) },
  selfAccountPublicKey: new Uint8Array(32),
};

type Served = { userId: string; role?: string; accepted?: boolean; invited?: boolean };

/**
 * A verified chain listing `chain` under `roles` (this account the owner unless
 * said otherwise, everyone else a member), served with the server's current
 * participants.
 */
const served = (
  chain: string[],
  members: Served[] | null,
  roles: Record<string, string> = { me: "OWNER" },
) =>
  ({
    verdict: {
      kind: "verified",
      members: chain.map(userId => ({ userId, role: roles[userId] ?? "MEMBER" })),
    },
    links: [],
    servedMembers:
      members?.map(m => ({
        userId: m.userId,
        role: m.role ?? "MEMBER",
        accepted: m.accepted ?? true,
        invited: m.invited ?? false,
      })) ?? null,
  }) as never;

const ME_AND_ZOE: Served[] = [{ userId: "me" }, { userId: "zoe" }];

function harness(opts: {
  owed: OwedDeparture[];
  active?: string[];
  inFlight?: boolean;
  proof?: Uint8Array;
  successions?: Array<{ conversationId: string; userId: string }>;
}) {
  const cleared: Array<[string, string]> = [];
  const owedNow: Array<[string, string]> = [];
  const deferred: Array<[string, string[], string]> = [];
  const deps = {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
    owed: {
      list: async () => opts.owed,
      clear: async (c: string, u: string) => {
        cleared.push([c, u]);
      },
      deferUntil: async (c: string, users: string[], until: string) => {
        deferred.push([c, users, until]);
      },
      owe: async (c: string, u: string) => {
        owedNow.push([c, u]);
      },
    },
    pendingSuccessions: async () => opts.successions ?? [],
    activeGroupIds: async () => opts.active ?? ["g1"],
    publishInFlight: async () => opts.inFlight ?? false,
    signer: jest.fn(async () => SIGNER),
    vanishProofOf: jest.fn(async (): Promise<Uint8Array | null> => opts.proof ?? null),
  };
  return {
    deps: deps as never,
    cleared,
    deferred,
    owedNow,
    signer: deps.signer,
    vanishProofOf: deps.vanishProofOf,
  };
}

const owedX = (recordedAt = NOW, nextCheckAt: string | null = null): OwedDeparture => ({
  conversationId: "g1",
  userId: "x",
  recordedAt,
  nextCheckAt,
});

beforeEach(() => {
  mockRefresh.mockReset();
  mockExtend.mockReset();
});

describe("drainGroupDepartures", () => {
  it("is paid by the leaver's own signed link: nothing is proposed", async () => {
    mockRefresh.mockResolvedValue(served(["me", "zoe"], ME_AND_ZOE));
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.paid).toEqual([{ conversationId: "g1", userId: "x", by: "off-chain" }]);
    expect(h.cleared).toEqual([["g1", "x"]]);
  });

  it("drops the member from the head when the server says they are gone and this member signs first", async () => {
    // "me" ranks first of the accepted members ("me" < "zoe").
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], ME_AND_ZOE));
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ conversationId: "g1", remove: ["x"] });
    expect(out.proposed).toEqual([{ conversationId: "g1", seq: 4 }]);
    // Queued is not landed: paid by the pass that reads the head without them.
    expect(h.cleared).toEqual([]);
  });

  it("never signs out a member the server lists — re-added, or re-invited and not yet answered", async () => {
    for (const x of [{ userId: "x" }, { userId: "x", accepted: false, invited: true }]) {
      mockExtend.mockReset();
      mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], [...ME_AND_ZOE, x]));
      const h = harness({ owed: [owedX()] });
      const out = await drainGroupDepartures(input, h.deps);
      expect(mockExtend).not.toHaveBeenCalled();
      expect(out.paid).toEqual([{ conversationId: "g1", userId: "x", by: "back-in-group" }]);
    }
  });

  it("decides nothing when the server did not say who is in the group", async () => {
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], null));
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "membership-unknown" }]);
    expect(h.deferred).toHaveLength(1);
  });

  it("leaves it to the first signer — the owner — and does not look again until that member is overdue", async () => {
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const members = [{ userId: "me" }, { userId: "zed", role: "OWNER" }];
    mockRefresh.mockResolvedValue(
      served(["me", "zed", "x"], members, { zed: "OWNER", me: "ADMIN" }),
    );
    const fresh = harness({ owed: [owedX()] });
    const waited = await drainGroupDepartures(input, fresh.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(waited.waiting).toEqual([{ conversationId: "g1", outcome: "another-signer" }]);
    expect(fresh.deferred).toEqual([
      ["g1", ["x"], new Date(Date.parse(NOW) + DEPARTURE_FALLBACK_MS).toISOString()],
    ]);

    // Before then: not even the chain is read.
    mockRefresh.mockClear();
    const later = new Date(Date.parse(NOW) + 60_000).toISOString();
    const resting = harness({ owed: [owedX(NOW, later)] });
    expect((await drainGroupDepartures(input, resting.deps)).waiting[0].outcome).toBe("not-yet");
    expect(mockRefresh).not.toHaveBeenCalled();

    const old = new Date(Date.parse(NOW) - DEPARTURE_FALLBACK_MS).toISOString();
    const overdue = harness({ owed: [owedX(old)] });
    await drainGroupDepartures(input, overdue.deps);
    expect(mockExtend).toHaveBeenCalledTimes(1);
  });

  it("an invitee not yet in does not sign first", async () => {
    mockRefresh.mockResolvedValue(
      served(
        ["a", "me", "x"],
        [{ userId: "a", role: "OWNER", accepted: false }, { userId: "me" }],
        {
          a: "OWNER",
          me: "ADMIN",
        },
      ),
    );
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const h = harness({ owed: [owedX()] });
    await drainGroupDepartures(input, h.deps);
    expect(mockExtend).toHaveBeenCalledTimes(1);
  });

  it("never races a link of its own still on its way — without a round trip", async () => {
    const h = harness({ owed: [owedX()], inFlight: true });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "own-link-in-flight" }]);
  });

  it("is paid when there is no chain, and when this account left", async () => {
    mockRefresh.mockResolvedValue({
      verdict: { kind: "empty" },
      links: [],
      servedMembers: [],
    } as never);
    const none = harness({ owed: [owedX()] });
    expect((await drainGroupDepartures(input, none.deps)).paid[0].by).toBe("no-chain");

    const left = harness({ owed: [owedX()], active: [] });
    expect((await drainGroupDepartures(input, left.deps)).paid[0].by).toBe("left");
  });

  it("waits on a chain it cannot verify, and one group's failure does not stop another", async () => {
    mockRefresh
      .mockResolvedValueOnce({
        verdict: { kind: "bad-signature", atSeq: 2 },
        links: [],
        servedMembers: ME_AND_ZOE.map(m => ({ ...m, role: "MEMBER", accepted: true })),
      } as never)
      .mockRejectedValueOnce(new Error("TIMEOUT for user-secret"));
    const h = harness({
      owed: [owedX(), { conversationId: "g2", userId: "y", recordedAt: NOW, nextCheckAt: null }],
      active: ["g1", "g2"],
    });
    const out = await drainGroupDepartures(input, h.deps);
    // Categories only: no user id, no error text reaches the log.
    expect(out.waiting).toEqual([
      { conversationId: "g1", outcome: "unverifiable" },
      { conversationId: "g2", outcome: "failed" },
    ]);
    expect(h.cleared).toEqual([]);
  });
});

describe("the seed is read only for a debt that is due", () => {
  it("a debt resting until its next check loads no seed, reads no chain, and names when it falls due", async () => {
    const later = new Date(Date.parse(NOW) + 60_000).toISOString();
    const h = harness({ owed: [owedX(NOW, later)] });
    const out = await drainGroupDepartures(input, h.deps);
    // MUTATION: the signer asked before deciding what is due — the keychain read
    // on every settle that measured.
    expect(h.signer).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "not-yet" }]);
    // MUTATION: nextCheckAt left null — nothing would wake the debt at its time.
    expect(out.nextCheckAt).toBe(later);
  });

  it("a group this account left is paid without the seed", async () => {
    const h = harness({ owed: [owedX()], active: [] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(h.signer).not.toHaveBeenCalled();
    expect(out.paid[0].by).toBe("left");
    expect(out.nextCheckAt).toBeNull();
  });

  it("a due debt loads the seed once and signs with it", async () => {
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], ME_AND_ZOE));
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const h = harness({
      owed: [owedX(), { conversationId: "g2", userId: "y", recordedAt: NOW, nextCheckAt: null }],
      active: ["g1", "g2"],
    });
    const out = await drainGroupDepartures(input, h.deps);
    expect(h.signer).toHaveBeenCalledTimes(1);
    expect(mockRefresh.mock.calls[0][0]).toMatchObject({
      selfAccountPublicKey: SIGNER.selfAccountPublicKey,
    });
    expect((mockExtend.mock.calls[0][1] as { accountIdentity: unknown }).accountIdentity).toBe(
      SIGNER.accountIdentity,
    );
    // Two due groups, one signer: g1 signed, g2's member already off the chain.
    expect(out.proposed).toEqual([{ conversationId: "g1", seq: 4 }]);
    expect(out.paid).toEqual([{ conversationId: "g2", userId: "y", by: "off-chain" }]);
  });

  it("a seed that cannot be loaded fails the pass, not one group", async () => {
    const h = harness({ owed: [owedX()] });
    (h.signer as jest.Mock).mockRejectedValueOnce(new Error("no seed"));
    await expect(drainGroupDepartures(input, h.deps)).rejects.toThrow("no seed");
  });

  it("a deferral this pass writes is the next due time", async () => {
    const members = [{ userId: "me" }, { userId: "zed", role: "OWNER" }];
    mockRefresh.mockResolvedValue(
      served(["me", "zed", "x"], members, { zed: "OWNER", me: "ADMIN" }),
    );
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(out.nextCheckAt).toBe(new Date(Date.parse(NOW) + DEPARTURE_FALLBACK_MS).toISOString());
  });
});

describe("a join request does not keep a leaver in the chain", () => {
  it("a leaver whose own request is pending is still gone, and is signed out", async () => {
    // The leaver sent `join-request.create`: PENDING, but not invited.
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], [...ME_AND_ZOE, { userId: "x", accepted: false }]),
    );
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ remove: ["x"], removeOnlyGone: true });
    expect(out.proposed).toEqual([{ conversationId: "g1", seq: 4 }]);
  });
});

describe("only a manager closes a departure", () => {
  it("a plain member never signs a closing link, and clears its debt", async () => {
    // MUTATION: firstSigner still ranking plain members — a member's device
    // signs a removal every reader refuses.
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], ME_AND_ZOE, { zoe: "OWNER" }));
    const old = new Date(Date.parse(NOW) - DEPARTURE_FALLBACK_MS).toISOString();
    const h = harness({ owed: [owedX(old)] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.paid).toEqual([{ conversationId: "g1", userId: "x", by: "not-a-manager" }]);
    expect(h.cleared).toEqual([["g1", "x"]]);
  });

  it("an admin signs when it ranks first of the managers present", async () => {
    // The owner zoe is not served as present: the admin closes it.
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], [{ userId: "me" }, { userId: "zoe", accepted: false }], {
        zoe: "OWNER",
        me: "ADMIN",
      }),
    );
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const h = harness({ owed: [owedX()] });
    await drainGroupDepartures(input, h.deps);
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ remove: ["x"] });
  });

  it("a gone admin is the owner's alone to close", async () => {
    // MUTATION: an admin closing another admin's departure — refused by every reader.
    const old = new Date(Date.parse(NOW) - DEPARTURE_FALLBACK_MS).toISOString();
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], ME_AND_ZOE, { zoe: "OWNER", me: "ADMIN", x: "ADMIN" }),
    );
    const asAdmin = harness({ owed: [owedX(old)] });
    const waited = await drainGroupDepartures(input, asAdmin.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(waited.waiting).toEqual([{ conversationId: "g1", outcome: "not-mine" }]);

    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], ME_AND_ZOE, { me: "OWNER", x: "ADMIN" }),
    );
    mockExtend.mockResolvedValue({ kind: "extended", seq: 4 });
    const asOwner = harness({ owed: [owedX()] });
    await drainGroupDepartures(input, asOwner.deps);
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ remove: ["x"] });
  });
});

describe("an owner whose account vanished", () => {
  const PROOF = new Uint8Array([1, 2, 3]);
  // x owned the group; the vanish handed it to this account in the rows.
  const handed = [{ userId: "me", role: "OWNER" }, { userId: "zoe" }];
  const chainRoles = { x: "OWNER", me: "ADMIN", zoe: "ADMIN" };

  it("is closed by the successor the rows name, with a succession on the proof", async () => {
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], handed, chainRoles));
    mockExtend.mockResolvedValue({ kind: "extended", seq: 7 });
    const h = harness({ owed: [owedX()], proof: PROOF });
    const out = await drainGroupDepartures(input, h.deps);
    expect(h.vanishProofOf).toHaveBeenCalledWith("x");
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ succeed: { proof: PROOF } });
    expect(mockExtend.mock.calls[0][0]).not.toHaveProperty("remove");
    expect(out.proposed).toEqual([{ conversationId: "g1", seq: 7 }]);
  });

  it("waits while the server holds no vanish to prove it", async () => {
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x"], handed, chainRoles));
    const h = harness({ owed: [owedX()] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "vanish-unproved" }]);
    expect(h.deferred).toHaveLength(1);
  });

  it("is left to the successor by every other admin, who asks for no proof", async () => {
    // MUTATION: any admin signing the succession — they race the successor for one position.
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], [{ userId: "me" }, { userId: "zoe", role: "OWNER" }], chainRoles),
    );
    const old = new Date(Date.parse(NOW) - DEPARTURE_FALLBACK_MS).toISOString();
    const h = harness({ owed: [owedX(old)], proof: PROOF });
    const out = await drainGroupDepartures(input, h.deps);
    expect(h.vanishProofOf).not.toHaveBeenCalled();
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "not-mine" }]);
  });

  it("rests, for the non-successor, past the first signer's hour — never due on every wake", async () => {
    // MUTATION: the debt deferred to recordedAt + the hour, already past — the drain spins at 1 Hz.
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], [{ userId: "me" }, { userId: "zoe", role: "OWNER" }], chainRoles),
    );
    const old = new Date(Date.parse(NOW) - 3 * DEPARTURE_FALLBACK_MS).toISOString();
    const h = harness({ owed: [owedX(old)] });
    const out = await drainGroupDepartures(input, h.deps);
    const rest = new Date(Date.parse(NOW) + NOT_MINE_REST_MS).toISOString();
    expect(h.deferred).toEqual([["g1", ["x"], rest]]);
    expect(out.nextCheckAt).toBe(rest);
  });

  it("does not hold up the other departures: the successor without a proof closes them meanwhile", async () => {
    // MUTATION: the gone-owner branch returning first — a member who left stays
    // listed for as long as the vanish goes unproved.
    mockRefresh.mockResolvedValue(served(["me", "zoe", "x", "y"], handed, chainRoles));
    mockExtend.mockResolvedValue({ kind: "extended", seq: 7 });
    const owedY: OwedDeparture = {
      conversationId: "g1",
      userId: "y",
      recordedAt: NOW,
      nextCheckAt: null,
    };
    const h = harness({ owed: [owedX(), owedY] });
    const out = await drainGroupDepartures(input, h.deps);
    expect(mockExtend.mock.calls[0][0]).toMatchObject({ remove: ["y"] });
    expect(out.proposed).toEqual([{ conversationId: "g1", seq: 7 }]);
    expect(h.deferred).toEqual([
      ["g1", ["x"], new Date(Date.parse(NOW) + 5 * 60 * 1000).toISOString()],
    ]);
  });

  it("is owed from state: a group the rows say this account owns, whose chain names another owner", async () => {
    // MUTATION: the succession owed only by the live hand-over event.
    const h = harness({ owed: [], successions: [{ conversationId: "g1", userId: "x" }] });
    await drainGroupDepartures(input, h.deps);
    expect(h.owedNow).toEqual([["g1", "x"]]);
  });
});

describe("a debt this device may never sign", () => {
  it("rests an hour from now when a gone admin is held by an admin past the first signer's hour", async () => {
    // MUTATION: deferred to recordedAt + the hour — already past, due on every wake.
    const old = new Date(Date.parse(NOW) - 3 * DEPARTURE_FALLBACK_MS).toISOString();
    mockRefresh.mockResolvedValue(
      served(["me", "zoe", "x"], ME_AND_ZOE, { zoe: "OWNER", me: "ADMIN", x: "ADMIN" }),
    );
    const h = harness({ owed: [owedX(old)] });
    const out = await drainGroupDepartures(input, h.deps);
    const rest = new Date(Date.parse(NOW) + NOT_MINE_REST_MS).toISOString();
    expect(mockExtend).not.toHaveBeenCalled();
    expect(out.waiting).toEqual([{ conversationId: "g1", outcome: "not-mine" }]);
    expect(h.deferred).toEqual([["g1", ["x"], rest]]);
    expect(out.nextCheckAt).toBe(rest);
  });
});

describe("firstSigner", () => {
  it("ranks the owner, then admins — each by user id — and never a plain member", () => {
    expect(firstSigner([{ userId: "a", role: "MEMBER" }])).toBeNull();
    expect(
      firstSigner([
        { userId: "a", role: "MEMBER" },
        { userId: "c", role: "ADMIN" },
        { userId: "b", role: "ADMIN" },
      ]),
    ).toBe("b");
    expect(
      firstSigner([
        { userId: "a", role: "ADMIN" },
        { userId: "z", role: "OWNER" },
      ]),
    ).toBe("z");
    expect(firstSigner([])).toBeNull();
  });
});

describe("a departure applied on a remaining member's device", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  const seed = (conv: string, type = "GROUP") =>
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at) VALUES (?, ?, 'ACTIVE', 'me', 't', 't')`,
      )
      .run(conv, type);
  const member = (conv: string, user: string, left = false) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status) VALUES (?, ?, ?, 'MEMBER', 't', ?, 'ACCEPTED')`,
      )
      .run(`${conv}:${user}`, conv, user, left ? NOW : null);
  const owedRows = () =>
    f.raw.prepare(`SELECT conversation_id, user_id FROM group_departure_owed`).all();
  const removed = (conv: string, user: string, seq = 10) =>
    f.db.runInTransaction(tx =>
      applyParticipantRemoved({
        participantRepo: new ConversationParticipantRepository(f.db as never),
        departureOwed: new GroupDepartureOwedRepository(f.db as never),
        selfUserId: () => "me",
        noteMembershipEnded: () => undefined,
      } as never)({ conversation_id: conv, user_id: user, left_at: NOW, server_seq: seq }, tx, {
        topic: `conversation/${conv}`,
        seq,
      } as never),
    );

  it("records the debt for another member of a group this account is in", async () => {
    seed("g1");
    member("g1", "me");
    member("g1", "x");
    await removed("g1", "x");
    expect(owedRows()).toEqual([{ conversation_id: "g1", user_id: "x" }]);
  });

  it("never owes this account's own removal, whoever asks", async () => {
    seed("g1");
    member("g1", "me");
    await f.db.runInTransaction(tx =>
      new GroupDepartureOwedRepository(f.db as never).owe("g1", "me", "me", NOW, tx),
    );
    expect(owedRows()).toEqual([]);
  });

  it("records nothing for this account, a room, a direct chat, or a group it left", async () => {
    seed("g1");
    member("g1", "me");
    await removed("g1", "me");

    seed("room-1");
    member("room-1", "me");
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, parent_group_id, conversation_id, name, created_by, created_at) VALUES ('r1', 'g1', 'room-1', 'r', 'me', 't')`,
      )
      .run();
    await removed("room-1", "x");

    seed("dm-1", "DIRECT");
    member("dm-1", "me");
    await removed("dm-1", "x");

    seed("g2");
    member("g2", "me", true);
    await removed("g2", "x");

    expect(owedRows()).toEqual([]);
  });

  it("names the groups this account owns and is in — never a room, a direct chat, or one it left", async () => {
    seed("g1");
    member("g1", "me");
    seed("g-left");
    member("g-left", "me", true);
    seed("dm-1", "DIRECT");
    member("dm-1", "me");
    seed("room-1");
    member("room-1", "me");
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, parent_group_id, conversation_id, name, created_by, created_at) VALUES ('r1', 'g1', 'room-1', 'r', 'me', 't')`,
      )
      .run();
    const repo = new GroupDepartureOwedRepository(f.db as never);
    expect(await repo.groupsOwnedBy("me")).toEqual(["g1"]);
    expect(await repo.groupsOwnedBy("zoe")).toEqual([]);
  });
});
