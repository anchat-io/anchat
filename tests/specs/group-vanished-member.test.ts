/**
 * A vanished member leaves the group, on every device.
 *
 * A co-member who is not a contact has no roster this device verified; the group's head records
 * its account key and the roster head the log verified for it. A door's `ACCOUNT_VANISHED`
 * proof whose links walk forward from that recorded head, under that key, verifies the vanish
 * FOR THAT GROUP (amendments A1): recorded per group, never a global tombstone, the copies
 * queued for that group refused. An OWNER or ADMIN device queues the removal the rules allow;
 * every device stops owing the key to a member whose vanish it verified, never on the
 * server's word alone; the daily read queues a lost removal again, and asks the door
 * of a member the server says vanished.
 */
import nacl from "tweetnacl";

import { makePeerVanished, type VanishStatement } from "@/core/use-cases/dm/peerVanished";
import {
  judgeVanishViaGroups,
  queueVanishedRemovals,
  vanishedMembersPass,
} from "@/core/use-cases/groups/vanishedMember";
import { groupStateOf } from "@/data/crypto/v2/groupRules";
import type { GroupMemberV4, GroupStateLinkV4Fields } from "@/data/crypto/v2/groupStateV4";
import { rosterLinkHash, type SignedRoster } from "@/data/crypto/v2/roster";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { owedKeyDevices } from "@/infrastructure/crypto/groupBodySealer";
import type { PrivateGroupChain } from "@/core/use-cases/groups/distributeSenderKey";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { logger } from "@/infrastructure/logger";
import { cert, genesis, member, next, party, sign } from "../helpers/groupFixtures";
import { heldAs, queuedChanges } from "../helpers/privateGroupRuntime";
import {
  genesis as rosterGenesis,
  next as rosterNext,
  testAccount,
  testDevice,
  wireOf,
} from "../helpers/rosterChain";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const VAN = "van";
const van = testAccount(VAN, 0x33);
const vanDevice = testDevice(van, "dev-van-1", 0x52);
const vanSecond = testDevice(van, "dev-van-2", 0x53);
const v1 = rosterGenesis(van, vanDevice);
const v2 = rosterNext(van, v1, { add: [vanSecond], by: vanDevice });
/** A link at v2 over the genuine v1, signed under ANOTHER account key (the forger's). */
const forgedV2 = rosterNext(testAccount(VAN, 0x44), v1, { add: [vanSecond], by: vanDevice });
const SIGNED_AT = "2026-09-25T13:00:00.000Z";
/** Server time for the walk: after every link's `issued_at`. */
const NOW_MS = Date.parse("2026-09-26T00:00:00.000Z");

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  jest.clearAllMocks();
});
afterEach(() => db.close());

/** The vanish statement `van`'s first device signed over `rosterVersion`, as a door serves it. */
function statement(rosterVersion: number) {
  const nonce = new Uint8Array(16).fill(7);
  const sig = nacl.sign.detached(
    vanishBytes({
      suite: CURRENT_SUITE.id,
      userId: VAN,
      rosterVersion,
      nonce,
      timestamp: SIGNED_AT,
    }),
    vanDevice.secretKey,
  );
  return {
    user_id: VAN,
    device_id: vanDevice.deviceId,
    roster_version: rosterVersion,
    nonce: toBase64(nonce),
    timestamp: SIGNED_AT,
    device_sig: toBase64(sig),
    credential: {
      suite: CURRENT_SUITE.id,
      ed25519_pub: toBase64(vanDevice.credential.ed25519Pub),
      x25519_pub: toBase64(vanDevice.credential.x25519Pub),
      mlkem_pub: toBase64(vanDevice.credential.mlkemPub),
    },
  };
}
const proofOf = (rosterVersion: number, links: SignedRoster[]) => ({
  statement: statement(rosterVersion),
  links: links.map(wireOf),
});
const stOf = (rosterVersion: number): VanishStatement => {
  const { user_id: _u, ...st } = statement(rosterVersion);
  void _u;
  return st;
};

/** `van` as the group head lists it: under the account key its roster is signed with. */
const vanMember = (
  role: GroupMemberV4["role"],
  status: GroupMemberV4["status"],
  key: Uint8Array = van.identity.publicKey,
): GroupMemberV4 => ({ ...member(VAN, role, status), accountPublicKey: key });

/**
 * A group `conversationId`: own (OWNER), adm (ADMIN), mem (MEMBER) and `van` as given, the head
 * held as `self` would hold it, with `van`'s recorded roster head (`recorded`, or none).
 */
async function group(
  self: string,
  conversationId: string,
  opts: {
    role?: GroupMemberV4["role"];
    status?: GroupMemberV4["status"];
    key?: Uint8Array;
    recorded?: SignedRoster | null;
  } = {},
) {
  const g: GroupStateLinkV4Fields = { ...genesis("own"), conversationId };
  const chain = [g];
  let s = groupStateOf(g);
  const push = (f: GroupStateLinkV4Fields) => {
    chain.push(f);
    s = groupStateOf(f);
  };
  push(
    next(s, "invite", "own", d => {
      d.members.push(member("adm", "MEMBER", "INVITED"), member("mem", "MEMBER", "INVITED"));
      d.members.push(vanMember("MEMBER", "INVITED", opts.key));
    }),
  );
  for (const id of ["adm", "mem", ...(opts.status === "INVITED" ? [] : [VAN])]) {
    const seq = s.link.seq + 1;
    push(
      next(s, "accept", id, d => {
        const m = d.members.find(x => x.userId === id)!;
        m.status = "ACCEPTED";
        m.joinedAtSeq = seq;
      }),
    );
  }
  const promoted = ["adm", ...(opts.role === "ADMIN" ? [VAN] : [])];
  push(
    next(
      s,
      "role",
      "own",
      d => {
        for (const id of promoted) d.members.find(x => x.userId === id)!.role = "ADMIN";
      },
      { certs: promoted.map(id => cert(id, "PREMIUM")) },
    ),
  );
  const rt = await heldAs(db, self, chain.map(sign));
  const recorded = opts.recorded === undefined ? v1 : opts.recorded;
  if (recorded) {
    await db.runInTransaction(tx =>
      rt.store.replaceMemberKeys(
        conversationId,
        new Map([
          [
            VAN,
            {
              accountId: VAN,
              keyCounter: null,
              record: null,
              keyHash: new Uint8Array(32),
              boxPub: new Uint8Array(32).fill(1),
              rosterHead: { version: recorded.rosterVersion, hash: rosterLinkHash(recorded) },
              keysRev: 0,
            },
          ],
        ]),
        tx as never,
      ),
    );
  }
  return rt;
}

const store = new GroupLogStore();
const judge = (st: VanishStatement, links: SignedRoster[]) =>
  db.runInTransaction(tx =>
    judgeVanishViaGroups({ store, nowMs: () => NOW_MS }, tx as never, VAN, st, links.map(wireOf)),
  );

/** The door's vanish flow on `self`'s device: no roster held for `van`, the groups' pins real. */
function doorFlow(rt: Awaited<ReturnType<typeof group>>, heldRoster: unknown = null) {
  return makePeerVanished({
    db: db as never,
    selfUserId: rt.selfUserId,
    records: {} as never,
    outbox: {} as never,
    doors: { releaseDeferredRevoke: async () => undefined } as never,
    queueProfileGrant: async () => undefined,
    peerTrust: { endVerification: async () => undefined },
    now: () => NOW_MS,
    rosters: { heldRoster: async () => heldRoster as never },
    rosterAt: async () => null,
    vanishedMembers: {
      judgeViaGroups: (tx, userId, st, links) =>
        judgeVanishViaGroups({ store, nowMs: () => NOW_MS }, tx, userId, st, links),
      queueVanishedRemovals: (tx, userId, groups) => queueVanishedRemovals(rt, tx, userId, groups),
    },
  });
}

const scopedRows = () =>
  db.raw
    .prepare(`SELECT conversation_id, user_id FROM group_member_vanished ORDER BY conversation_id`)
    .all();
const tombstoned = () =>
  db.raw.prepare(`SELECT user_id FROM purged_users WHERE user_id = ?`).get(VAN) ?? null;
const removals = () => queuedChanges(db).filter(c => c.kind === "remove" || c.kind === "cancel");

/** A copy to `van` queued for `conversationId` (a group send) and one for a DM. */
function queueCopies() {
  const row = db.raw.prepare(
    `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, status, enqueued_at,
                         conversation_id, user_id)
     VALUES (?, ?, ?, '{}', 'PENDING', '2026-09-25T13:00:00.000Z', ?, 'own')`,
  );
  row.run("ob-group", "grp.send", "k-g", "g1");
  row.run("ob-dm", "dm.send", "k-d", "dm-1");
  const job = db.raw.prepare(
    `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device, mailbox_id,
                               own_copy, not_before_ms, state, next_attempt_ms)
     VALUES (?, ?, ?, 'dev-van-1', 'mb', 0, 0, 'PLANNED', 99)`,
  );
  job.run("j-group", "ob-group", VAN);
  job.run("j-dm", "ob-dm", VAN);
}
const jobState = (id: string) =>
  (db.raw.prepare(`SELECT state FROM deposit_jobs WHERE job_id = ?`).get(id) as { state: string })
    .state;

describe("a co-member's vanish judged under the group's own pin", () => {
  it("a door proof from the recorded head verifies it for that group, refuses its copies there, and tombstones nothing", async () => {
    const rt = await group("own", "g1");
    queueCopies();
    const verdict = await doorFlow(rt).vanished({ userId: VAN, proof: proofOf(1, [v1]) });
    // MUTATION (the groups not asked when no roster is held): unverifiable, retried for ever.
    expect(verdict).toBe("vanished");
    expect(scopedRows()).toEqual([{ conversation_id: "g1", user_id: VAN }]);
    // MUTATION (eraseVanishedMember's record dropped): nothing says the group verified it.
    // A verdict through a group alone is scoped: no tombstone, no `vanish_verified_at`.
    expect(tombstoned()).toBeNull();
    expect(jobState("j-group")).toBe("REFUSED");
    // MUTATION (the scope ignored): a group-only verdict refuses the copy of a DM too.
    expect(jobState("j-dm")).toBe("PLANNED");
    expect(logger.info).toHaveBeenCalledWith("peer_vanish.verified", {
      via: "door",
      anchor: "group",
      groups: 1,
    });
  });

  it("a contact's roster held and not reached by the proof: no group's pin is asked in its place", async () => {
    const rt = await group("own", "g1");
    queueCopies();
    const verdict = await doorFlow(rt, {
      roster_blob: "held",
      account_sig: "s",
      cosig: null,
    }).vanished({ userId: VAN, proof: proofOf(1, [v1]) });
    // MUTATION (the groups asked when a roster is held): a head's key judges a contact's vanish.
    expect(verdict).toBe("unverifiable");
    expect(scopedRows()).toEqual([]);
    expect(jobState("j-group")).toBe("PLANNED");
  });

  it("links walked forward from the recorded head reach the statement's version", async () => {
    await group("own", "g1", { recorded: v1 });
    expect(await judge(stOf(2), [v1, v2])).toEqual({
      kind: "vanished",
      signedAt: SIGNED_AT,
      conversationIds: ["g1"],
    });
  });

  it("a link not signed under the key the head pins verifies nothing", async () => {
    await group("own", "g1", { recorded: v1 });
    // MUTATION (the links not walked, the statement judged under the last one): it verifies.
    expect(await judge(stOf(2), [v1, forgedV2])).toMatchObject({ kind: "unverifiable" });
  });

  it("a recorded head whose link is not signed under the key the head pins verifies nothing", async () => {
    const forgedStart = rosterGenesis(testAccount(VAN, 0x44), vanDevice);
    await group("own", "g1", { recorded: forgedStart });
    // MUTATION (the start not checked standalone): the forger's genesis passes as the member's.
    expect(await judge(stOf(1), [forgedStart])).toEqual({
      kind: "unverifiable",
      reason: "the recorded head does not verify under the key",
    });
  });

  it("a statement over a roster older than the recorded head is refused", async () => {
    await group("own", "g1", { recorded: v2 });
    // MUTATION (no floor at the recorded version): a statement from before a revocation passes.
    expect(await judge(stOf(1), [v1, v2])).toEqual({
      kind: "unverifiable",
      reason: "signed over v1, below the recorded v2",
    });
  });

  it("two heads naming different account keys anchor nothing", async () => {
    await group("own", "g1");
    await group("own", "g2", { key: party(VAN).publicKey });
    // MUTATION (the keys not compared): g1's anchor verifies it though g2 pins another key.
    expect(await judge(stOf(1), [v1])).toMatchObject({ kind: "unverifiable" });
    expect(logger.warn).toHaveBeenCalledWith("peer_vanish.anchor_conflict", { groups: 2 });
  });

  it("an INVITED listing, or a member with no recorded roster head, anchors nothing", async () => {
    await group("own", "g1", { status: "INVITED" });
    // MUTATION (an invitation anchors): the invitation's key, never accepted, judges.
    expect(await judge(stOf(1), [v1])).toEqual({
      kind: "unverifiable",
      reason: "listed only as invited (1 of 1 live groups)",
    });
    db.close();
    db = makeTestDb();
    await group("own", "g1", { recorded: null });
    expect(await judge(stOf(1), [v1])).toMatchObject({ kind: "unverifiable" });
  });

  it("a later claim, after the admins removed it, is answered by the record", async () => {
    const rt = await group("mem", "g1");
    await doorFlow(rt).vanished({ userId: VAN, proof: proofOf(1, [v1]) });
    // The head no longer anchors it (no recorded head now): the record answers.
    await db.runInTransaction(tx => rt.store.replaceMemberKeys("g1", new Map(), tx as never));
    // MUTATION (the record not asked): unverifiable, the copy that asked retried for ever.
    expect(await doorFlow(rt).vanished({ userId: VAN, proof: proofOf(1, []) })).toBe("vanished");
  });
});

describe("the removal an admin device queues", () => {
  it("a contact's verified vanish (the roster anchor) erases globally and queues the removal in every group", async () => {
    const rt = await group("own", "g1");
    await group("own", "g2", { status: "INVITED" });
    const flow = makePeerVanished({
      db: db as never,
      selfUserId: "own",
      records: {} as never,
      outbox: {} as never,
      // A vanish releases any rotation revoke waiting on them; none is queued here.
      doors: { releaseDeferredRevoke: async () => undefined } as never,
      queueProfileGrant: async () => undefined,
      peerTrust: { endVerification: async () => undefined },
      now: () => NOW_MS,
      rosters: { heldRoster: async () => null },
      // The roster this device holds verified for a contact, at the statement's version.
      rosterAt: async () => v1,
      vanishedMembers: {
        judgeViaGroups: async () => {
          throw new Error("a held roster decides: the groups are not asked");
        },
        queueVanishedRemovals: (tx, userId, groups) =>
          queueVanishedRemovals(rt, tx, userId, groups),
      },
    });
    expect(await flow.vanished({ userId: VAN, proof: proofOf(1, [v1]) })).toBe("vanished");
    expect(tombstoned()).toEqual({ user_id: VAN });
    // MUTATION (not queued in the global erase): every device keeps a head that lists them.
    expect(removals()).toEqual([
      { kind: "remove", userIds: [VAN], ban: false },
      { kind: "cancel", userIds: [VAN] },
    ]);
  });

  it("an owner device queues one removal per group listing it, and a second verdict queues nothing more", async () => {
    const rt = await group("own", "g1");
    await group("own", "g2");
    await doorFlow(rt).vanished({ userId: VAN, proof: proofOf(1, [v1]) });
    // MUTATION (not queued in the scoped erase): the head lists a dead account for ever.
    expect(removals()).toEqual([
      { kind: "remove", userIds: [VAN], ban: false },
      { kind: "remove", userIds: [VAN], ban: false },
    ]);
    // MUTATION (the overlay not checked): a second removal while the first is on its way.
    await db.runInTransaction(tx => queueVanishedRemovals(rt, tx as never, VAN, "all"));
    expect(removals()).toHaveLength(2);
  });

  it("a member's device queues nothing, and asks the rules nothing", async () => {
    const rt = await group("mem", "g1");
    expect(
      await db.runInTransaction(tx => queueVanishedRemovals(rt, tx as never, VAN, "all")),
    ).toBe(0);
    expect(removals()).toEqual([]);
    // MUTATION (any member asks): the rules refuse it, said by name every day on every device.
    expect(logger.info).not.toHaveBeenCalledWith(
      "group.vanished_member_removal_refused",
      expect.anything(),
    );
  });

  it("an ADMIN device queues nothing for a vanished ADMIN: the rules refuse it, by name", async () => {
    const rt = await group("adm", "g1", { role: "ADMIN" });
    // MUTATION (not judged): queued, refused by every reader, queued again every day.
    expect(
      await db.runInTransaction(tx => queueVanishedRemovals(rt, tx as never, VAN, "all")),
    ).toBe(0);
    expect(removals()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith("group.vanished_member_removal_refused", {
      conversation_id: "g1",
      why: "GROUP_ADMIN_REMOVAL_BY_NON_OWNER",
    });
  });

  it("an invitee is taken back by `cancel` (the global erase's 'all')", async () => {
    const rt = await group("own", "g1", { status: "INVITED" });
    await db.runInTransaction(tx => queueVanishedRemovals(rt, tx as never, VAN, "all"));
    expect(removals()).toEqual([{ kind: "cancel", userIds: [VAN] }]);
  });
});

describe("the key is not owed to a verified vanish", () => {
  const chain = {
    kind: "verified",
    head: new Uint8Array(32),
    members: [
      { userId: "own", status: "ACCEPTED" },
      { userId: VAN, status: "ACCEPTED" },
    ],
  } as unknown as PrivateGroupChain;
  const owing = () =>
    db.runInTransaction(tx =>
      owedKeyDevices(
        { conversationId: "g1", epoch: 1, chain, nowMs: NOW_MS },
        {
          selfUserId: "own",
          selfDeviceId: "dev-own",
          senderKeyRecipients: { sessionsFor: async () => [] } as never,
        },
        async () => null,
        tx as never,
      ),
    );

  it("a member verified for the group is neither owed nor asked for", async () => {
    db.raw
      .prepare(
        `INSERT INTO group_member_vanished (conversation_id, user_id, verified_at)
         VALUES ('g1', ?, 'x')`,
      )
      .run(VAN);
    // MUTATION (the whole chain): named `key_owed_no_trust`, its trust asked at every send.
    expect((await owing()).noTrust).toEqual(["own"]);
  });

  it("the server's word alone stops nothing: a purged, unverified member is still asked for", async () => {
    db.raw.prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 'x')`).run(VAN);
    expect((await owing()).noTrust).toEqual(["own", VAN]);
    db.raw.prepare(`UPDATE purged_users SET vanish_verified_at = 'y' WHERE user_id = ?`).run(VAN);
    expect((await owing()).noTrust).toEqual(["own"]);
  });
});

describe("the daily read", () => {
  it("re-queues the removal of a member whose vanish this device verified earlier, once", async () => {
    const rt = await group("own", "g1");
    db.raw
      .prepare(
        `INSERT INTO purged_users (user_id, purged_at, vanish_verified_at) VALUES (?, 'x', 'y')`,
      )
      .run(VAN);
    const pass = () =>
      vanishedMembersPass({
        db: db as never,
        store,
        selfUserId: "own",
        queueRemovals: (tx, u, g) => queueVanishedRemovals(rt, tx, u, g),
        rosterHeld: async () => true,
        askDoor: async () => {
          throw new Error("a verified member's door is never asked");
        },
      });
    // MUTATION (the verified members not collected): the removal lost before this build never comes.
    expect(await pass()).toEqual({ queued: 1, asked: 0 });
    expect(await pass()).toEqual({ queued: 0, asked: 0 });
    expect(removals()).toHaveLength(1);
  });

  it("a member purged on the server's word, unverified, is asked through its door, and its proof removes it", async () => {
    const rt = await group("own", "g1");
    db.raw.prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, 'x')`).run(VAN);
    const asked: string[] = [];
    const result = await vanishedMembersPass({
      db: db as never,
      store,
      selfUserId: "own",
      queueRemovals: (tx, u, g) => queueVanishedRemovals(rt, tx, u, g),
      rosterHeld: async () => true,
      // The door answers ACCOUNT_VANISHED with its proof, judged by the vanish flow.
      askDoor: async userId => {
        asked.push(userId);
        return doorFlow(rt).vanished({ userId, proof: proofOf(1, [v1]) });
      },
    });
    // MUTATION (never asked): a member tombstoned on the server's word is owed the key for ever.
    expect(asked).toEqual([VAN]);
    expect(result.asked).toBe(1);
    expect(removals()).toEqual([{ kind: "remove", userIds: [VAN], ban: false }]);
    expect(scopedRows()).toEqual([{ conversation_id: "g1", user_id: VAN }]);
  });

  it("a member nobody says vanished, whose roster this device holds, is not asked", async () => {
    const rt = await group("own", "g1");
    const asked: string[] = [];
    await vanishedMembersPass({
      db: db as never,
      store,
      selfUserId: "own",
      queueRemovals: (tx, u, g) => queueVanishedRemovals(rt, tx, u, g),
      rosterHeld: async () => true,
      askDoor: async userId => {
        asked.push(userId);
        return "answered";
      },
    });
    expect(asked).toEqual([]);
  });

  it("a member this device holds no roster for is asked through its door, and its proof removes it", async () => {
    const rt = await group("own", "g1");
    const asked: string[] = [];
    await vanishedMembersPass({
      db: db as never,
      store,
      selfUserId: "own",
      queueRemovals: (tx, u, g) => queueVanishedRemovals(rt, tx, u, g),
      // The other members' rosters are held; only the vanished one's is not.
      rosterHeld: async (_tx, userId) => userId !== VAN,
      askDoor: async userId => {
        asked.push(userId);
        return doorFlow(rt).vanished({ userId, proof: proofOf(1, [v1]) });
      },
    });
    // MUTATION (the tombstone alone): no copy reaches it, so nothing meets its door, for ever.
    expect(asked).toEqual([VAN]);
    expect(removals()).toEqual([{ kind: "remove", userIds: [VAN], ban: false }]);
  });
});
