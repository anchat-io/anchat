/**
 * A person's calls blocked is the account's own `call-block` record and a flag on
 * each door handed to them (`door.ring-flags`, door ids only), never a server row naming the pair.
 * A door is minted silent: the hand-over that carries a ring key
 * raises it, as its parent row, and a call-blocked person is handed neither key nor raise.
 * An unblock lets the open doors ring again and hands a door with the key. The record's projection is `call_blocks`; one laid from another device
 * ends the call that person rings this one with (`CALL_BLOCK_LAID`).
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import {
  blockCalls,
  flagHandedDoors,
  unblockCalls,
  type BlockCallsDeps,
} from "@/core/use-cases/blocks/blockCalls";
import { readContact, type HandedDoor } from "@/infrastructure/delivery/doorKeeper";
import { PairDoors } from "@/infrastructure/grouplog/pairDoors";
import { CALL_BLOCK_LAID, projectRecord } from "@/infrastructure/records/recordProjections";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function befriend(A: Party, B: Party): Promise<void> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
}

async function friends(): Promise<{ A: Party; B: Party; deps: BlockCallsDeps; ended: string[] }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  await befriend(A, B);
  const ended: string[] = [];
  const deps: BlockCallsDeps = {
    db: A.db as never,
    records: A.records,
    doors: A.doors,
    selfUserId: A.userId,
    now: () => A.clock.now,
    endCallsOnBlock: async (_blocker, blocked) => {
      ended.push(blocked);
    },
  };
  return { A, B, deps, ended };
}

const handedTo = async (A: Party, peer: string) =>
  (await readContact(A.db as never, peer))!.doors_to_peer.map(d => d.door_id);

describe("blocking a person's calls", () => {
  it("writes the record and silences every door handed to them, naming no peer, then ends their call", async () => {
    const { A, B, deps, ended } = await friends();
    const doors = await handedTo(A, B.userId);
    expect(doors.length).toBeGreaterThan(0);
    const before = A.ops("door.ring-flags").length;
    expect(await blockCalls({ blockedUserId: B.userId }, deps)).toEqual({ written: true });
    expect(A.records.puts.filter(p => p.kind === "call-block")).toEqual([
      {
        kind: "call-block",
        key: B.userId,
        body: { peer_user_id: B.userId, blocked_at: A.clock.now },
      },
    ]);
    const flags = A.ops("door.ring-flags").slice(before);
    expect(flags.map(f => f.payload)).toEqual([{ ring: [], silence: doors }]);
    // MUTATION: the peer in the payload — the server would learn whom.
    expect(JSON.stringify(flags[0].payload)).not.toContain(B.userId);
    expect(ended).toEqual([B.userId]);
    // No server op names the pair any more.
    expect(A.queued.map(q => q.op)).not.toContain("call.block.user");
  });

  it("a block that already stood writes and ends nothing", async () => {
    const { A, B, deps, ended } = await friends();
    await blockCalls({ blockedUserId: B.userId }, deps);
    const queued = A.queued.length;
    expect(await blockCalls({ blockedUserId: B.userId }, deps)).toEqual({ written: false });
    expect(A.queued.length).toBe(queued);
    expect(ended).toEqual([B.userId]);
  });

  it("a door handed to a call-blocked person later carries no ring key and is never raised", async () => {
    const { A, B, deps } = await friends();
    await blockCalls({ blockedUserId: B.userId }, deps);
    const before = A.ops("door.ring-flags").length;
    const contact = (await readContact(A.db as never, B.userId))!;
    const { contact: next } = await A.db.runInTransaction(tx =>
      A.doors.queueHandover(tx as never, B.userId, contact),
    );
    expect(next.doors_to_peer.length).toBeGreaterThan(0);
    // MUTATION: the hand-over not reading the record — the new door is raised and rings.
    expect(A.ops("door.ring-flags").length).toBe(before);
    const handover = A.ops("dm.control").at(-1)!;
    expect((handover.payload as { body: { ring_key?: unknown } }).body.ring_key).toBeUndefined();
  });

  it("a hand-over to an active contact raises its door, as the hand-over's parent, with the key", async () => {
    const { A, B } = await friends();
    const before = A.ops("door.ring-flags").length;
    const contact = (await readContact(A.db as never, B.userId))!;
    const { contact: next, outboxId } = await A.db.runInTransaction(tx =>
      A.doors.queueHandover(tx as never, B.userId, contact),
    );
    const raised = A.ops("door.ring-flags").slice(before);
    // Every open door the contact holds of ours, the fresh one with them.
    expect(raised.map(f => f.payload)).toEqual([
      { ring: next.doors_to_peer.map(d => d.door_id), silence: [] },
    ]);
    // The own door's hand-over, the one with the key (the intro door travels in its own).
    const handover = A.ops("dm.control").find(q => q.outbox_id === outboxId)!;
    // MUTATION: the hand-over queued with no parent — its key can ring a door still silent.
    expect(handover.parent_outbox_id).toBe(raised[0].outbox_id);
    expect((handover.payload as { body: { ring_key?: unknown } }).body.ring_key).toBeDefined();
  });

  it("the requester raises the reply door it handed with its request once it hands its ring key", async () => {
    const { A, B } = await friends();
    // A asked; the reply door it handed in the request was minted silent.
    const reply = (await readContact(A.db as never, B.userId))!.doors_to_peer[0]!.door_id;
    const raisedByA = A.ops("door.ring-flags").flatMap(f => (f.payload as { ring: string[] }).ring);
    // MUTATION: only the hand-over's own door raised — B, the acceptor, picks the reply door
    // (the longest-lived) and its call is CALL_DECLINED_BY_RECIPIENT.
    expect(raisedByA).toContain(reply);
  });

  it("a co-member who becomes a contact has its pair doors raised with the ring key", async () => {
    const { A, B } = await friends();
    const contact = (await readContact(A.db as never, B.userId))!;
    // The pair door a private group handed B while B was a co-member (kept by `newContact`).
    const pair = {
      door_id: "p".repeat(32),
      token: "t",
      expires_min: Math.floor(A.clock.now / 60_000) + 7 * 24 * 60,
      issued_by_device: "alice-dev",
      handed_at: A.clock.now - 1,
    };
    const before = A.ops("door.ring-flags").length;
    await A.db.runInTransaction(tx =>
      A.doors.queueHandover(tx as never, B.userId, {
        ...contact,
        doors_to_peer: [pair, ...contact.doors_to_peer],
      }),
    );
    const raised = A.ops("door.ring-flags")
      .slice(before)
      .flatMap(f => (f.payload as { ring: string[] }).ring);
    // MUTATION: the fresh door alone — a call through the pair door is declined.
    expect(raised).toContain(pair.door_id);
  });

  it("an unblock tombstones the record and lets the open doors ring again", async () => {
    const { A, B, deps } = await friends();
    await blockCalls({ blockedUserId: B.userId }, deps);
    const doors = await handedTo(A, B.userId);
    expect(await unblockCalls({ blockedUserId: B.userId }, deps)).toEqual({ written: true });
    expect(A.records.puts.filter(p => p.kind === "call-block").at(-1)).toEqual({
      kind: "call-block",
      key: B.userId,
      body: { deleted: true },
    });
    // A fresh door with the key is handed, and its hand-over raises it with every open one.
    const flags = A.ops("door.ring-flags").map(f => f.payload as { ring: string[] });
    const now = await handedTo(A, B.userId);
    expect(flags.at(-1)).toEqual({ ring: now, silence: [] });
    expect(now).toEqual(expect.arrayContaining(doors));
    // Nothing stood: nothing more.
    expect(await unblockCalls({ blockedUserId: B.userId }, deps)).toEqual({ written: false });
  });
});

describe("a pair door handed to a contact", () => {
  const pairDoorsOf = (A: Party) =>
    new PairDoors({
      selfUserId: A.userId,
      deviceId: A.deviceId,
      doors: A.doors,
      records: A.records,
      outbox: {
        enqueue: async () => {
          throw new Error("a hand-over of a pair door queues no group control");
        },
      },
      callWithToken: async () => null,
      verifier: { verifyServedKeys: async () => null as never },
      db: A.db as never,
      nowMs: () => A.clock.now,
      random: () => 0.5,
    });

  it("is raised when the peer is an active contact: a friend invited to a private group can still be called", async () => {
    const { A, B } = await friends();
    const before = A.ops("door.ring-flags").length;
    const handed = await A.db.runInTransaction(tx =>
      pairDoorsOf(A).handDoorFor(tx as never, B.userId, "conv-private-1"),
    );
    if (!("door" in handed)) throw new Error(`no door handed: ${handed.refused}`);
    // The pair door is now one B may pick to ring A through (`openDoorFor`, longest-lived).
    expect(
      (await readContact(A.db as never, B.userId))!.doors_to_peer.map(d => d.door_id),
    ).toContain(handed.door.doorId);
    // MUTATION: never raised — B rings A through it and is CALL_DECLINED_BY_RECIPIENT.
    expect(
      A.ops("door.ring-flags")
        .slice(before)
        .map(f => f.payload),
    ).toEqual([{ ring: [handed.door.doorId], silence: [] }]);
  });

  it("stays silent for a contact whose calls we blocked, and for a co-member", async () => {
    const { A, B, deps } = await friends();
    await blockCalls({ blockedUserId: B.userId }, deps);
    let before = A.ops("door.ring-flags").length;
    await A.db.runInTransaction(tx =>
      pairDoorsOf(A).handDoorFor(tx as never, B.userId, "conv-private-1"),
    );
    // MUTATION: raised whatever the call block — a blocked caller rings again.
    expect(A.ops("door.ring-flags").slice(before)).toEqual([]);

    const C = makeParty("carol");
    await goLive(C);
    before = A.ops("door.ring-flags").length;
    await A.db.runInTransaction(tx =>
      pairDoorsOf(A).handDoorFor(tx as never, C.userId, "conv-private-1"),
    );
    // A co-member holds no ring key of ours: its door is never raised.
    expect(A.ops("door.ring-flags").slice(before)).toEqual([]);
  });
});

describe("the account's own door", () => {
  it("is raised when minted: an own device's ring end goes through a ring-able door", async () => {
    const A = makeParty("alice");
    await goLive(A);
    const before = A.ops("door.ring-flags").length;
    expect(await A.doors.ensureOwnDoors()).toBe("added");
    const own = JSON.parse(
      (
        A.db.raw
          .prepare(`SELECT body FROM account_records_local WHERE kind = 'own-doors'`)
          .get() as { body: string }
      ).body,
    ) as { doors: Array<{ door_id: string }> };
    // MUTATION: left silent — the server refuses the sibling's `call.taken` end, and the
    // device that did not answer rings on.
    expect(
      A.ops("door.ring-flags")
        .slice(before)
        .map(f => f.payload),
    ).toEqual([{ ring: [own.doors[0]!.door_id], silence: [] }]);
  });
});

describe("a contact leaving `active`", () => {
  /** A's contact B is also a co-member of a private group: a close keeps the doors. */
  async function coMemberFriends() {
    const t = await friends();
    const contact = (await readContact(t.A.db as never, t.B.userId))!;
    await t.A.db.runInTransaction(tx =>
      t.A.records.put("contact", t.B.userId, { ...contact, via_groups: ["g-1"] }, tx),
    );
    return t;
  }

  it("an unfriend that keeps the doors (a co-member) silences every open door handed to them", async () => {
    const { A, B } = await coMemberFriends();
    const doors = await handedTo(A, B.userId);
    const before = A.ops("door.ring-flags").length;
    const conversationId = (await readContact(A.db as never, B.userId))!.conversation_id;
    await closeDm({ conversationId, reason: "deleted" }, A.deps);
    expect((await readContact(A.db as never, B.userId))!.state).toBe("co_member");
    // MUTATION: no silence — the ex-contact rings through the pair doors for their week.
    expect(
      A.ops("door.ring-flags")
        .slice(before)
        .map(f => f.payload),
    ).toEqual([{ ring: [], silence: doors }]);
  });

  it("the peer's own close does the same on this side", async () => {
    const { A, B } = await coMemberFriends();
    const contactOnB = (await readContact(B.db as never, A.userId))!;
    await B.db.runInTransaction(tx =>
      B.records.put("contact", A.userId, { ...contactOnB, via_groups: ["g-1"] }, tx),
    );
    const doors = await handedTo(A, B.userId);
    const before = A.ops("door.ring-flags").length;
    await closeDm({ conversationId: contactOnB.conversation_id, reason: "deleted" }, B.deps);
    await deliver(B, A);
    expect(
      A.ops("door.ring-flags")
        .slice(before)
        .map(f => f.payload),
    ).toEqual([{ ring: [], silence: doors }]);
  });

  /** B lost its record of A (a new phone, records gone) and asks again, at a new generation. */
  async function startOver(A: Party, B: Party): Promise<void> {
    const onB = (await readContact(B.db as never, A.userId))!;
    await B.db.runInTransaction(tx =>
      B.records.put("contact", A.userId, { ...onB, state: "closed" }, tx),
    );
    await requestDm(
      { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
      B.deps,
    );
    await deliver(B, A);
  }

  it("a request at a new generation while active revokes the doors handed to the old contact", async () => {
    const { A, B } = await friends();
    const doors = await handedTo(A, B.userId);
    const revokesBefore = A.ops("door.revoke").length;
    await startOver(A, B);
    expect((await readContact(A.db as never, B.userId))!.state).toBe("requested_in");
    // MUTATION: nothing queued — the old doors keep ringing for their week, in no record.
    expect(
      A.ops("door.revoke")
        .slice(revokesBefore)
        .flatMap(f => (f.payload as { door_ids: string[] }).door_ids),
    ).toEqual(doors);
  });

  it("the same for a co-member: its doors are silenced and kept for the group", async () => {
    const { A, B } = await coMemberFriends();
    const doors = await handedTo(A, B.userId);
    const before = A.ops("door.ring-flags").length;
    const revokesBefore = A.ops("door.revoke").length;
    await startOver(A, B);
    const held = (await readContact(A.db as never, B.userId))!;
    expect(held.state).toBe("requested_in");
    expect(held.doors_to_peer.map(d => d.door_id)).toEqual(doors);
    // MUTATION: left raised — a request, not a contact, rings through the pair doors.
    expect(
      A.ops("door.ring-flags")
        .slice(before)
        .map(f => f.payload),
    ).toEqual([{ ring: [], silence: doors }]);
    expect(A.ops("door.revoke").slice(revokesBefore)).toEqual([]);
  });

  it("an unblock of someone who is no active contact raises nothing", async () => {
    const { A, B, deps } = await coMemberFriends();
    await blockCalls({ blockedUserId: B.userId }, deps);
    const conversationId = (await readContact(A.db as never, B.userId))!.conversation_id;
    await closeDm({ conversationId, reason: "deleted" }, A.deps);
    const before = A.ops("door.ring-flags").length;
    expect(await unblockCalls({ blockedUserId: B.userId }, deps)).toEqual({ written: true });
    // MUTATION: every open door raised whatever the relation — the co-member rings again.
    const raised = A.ops("door.ring-flags")
      .slice(before)
      .flatMap(f => (f.payload as { ring: string[] }).ring);
    expect(raised).toEqual([]);
  });
});

describe("another device's call block, laid on a device that raised from a stale view", () => {
  it("silences again every open door this device handed, queued after its raise", async () => {
    const { A, B } = await friends();
    const contact = (await readContact(A.db as never, B.userId))!;
    // The stale view: this device hands B a door with the ring key, raising every open door,
    // after another device of A's had already call-blocked B (that record not laid here yet).
    await A.db.runInTransaction(tx => A.doors.queueHandover(tx as never, B.userId, contact));
    const raised = A.ops("door.ring-flags").at(-1)!;
    const doors = await handedTo(A, B.userId);
    expect(raised.payload).toEqual({ ring: doors, silence: [] });
    // The other device's block reaches this one.
    await A.db.runInTransaction(tx =>
      projectRecord(
        {
          recordId: "cb",
          kind: "call-block",
          key: B.userId,
          version: 1,
          setAt: 1,
          body: { peer_user_id: B.userId, blocked_at: A.clock.now } as never,
        },
        A.userId,
        {
          silenceDoorsHandedTo: (via: never, peer: string) =>
            flagHandedDoors(via, peer, false, { doors: A.doors, now: () => A.clock.now }),
        } as never,
        tx as never,
        "laid",
      ),
    );
    const flags = A.ops("door.ring-flags");
    // MUTATION: the laid block silences nothing — B rings through the raised doors.
    expect(flags.at(-1)!.payload).toEqual({ ring: [], silence: doors });
    // Behind the raise in the outbox: one order key for every ring flag.
    expect(flags.indexOf(flags.at(-1)!)).toBeGreaterThan(flags.indexOf(raised));
  });
});

describe("the call-block and calls-off records' projections", () => {
  let f: LocalDbFixture;
  const SELF = "user-me";
  const PEER = "user-peer";
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => f.close());

  let silenced: string[];
  let raised: string[];
  let ringsOff: boolean[];
  beforeEach(() => {
    silenced = [];
    raised = [];
    ringsOff = [];
  });
  const lay = (
    kind: "call-block" | "calls-off",
    key: string,
    body: unknown,
    origin: "local" | "laid",
  ) => {
    const emitted: Array<[string, unknown]> = [];
    return f.db
      .runInTransaction(async tx => {
        const spy = tx as unknown as { emit(t: string, p?: unknown): void };
        const emit = spy.emit.bind(tx);
        spy.emit = (t, p) => {
          emitted.push([t, p]);
          emit(t, p as never);
        };
        await projectRecord(
          { recordId: "r", kind, key, version: 1, setAt: 1, body: body as never },
          SELF,
          {
            silenceDoorsHandedTo: async (_tx: unknown, peer: string) => {
              silenced.push(peer);
            },
            raiseDoorsHandedTo: async (_tx: unknown, peer: string) => {
              raised.push(peer);
            },
            queueRingsOff: async (_tx: unknown, off: boolean) => {
              ringsOff.push(off);
            },
          } as never,
          tx,
          origin,
        );
      })
      .then(() => emitted);
  };
  const callBlocks = () => f.raw.prepare(`SELECT * FROM call_blocks`).all();

  it("a block lays the row (no server version); another device's block asks for its call to end", async () => {
    const emitted = await lay("call-block", PEER, { peer_user_id: PEER, blocked_at: 0 }, "laid");
    expect(callBlocks()).toEqual([
      { blocker_user_id: SELF, blocked_user_id: PEER, blocked_at: new Date(0).toISOString() },
    ]);
    expect(emitted).toContainEqual([CALL_BLOCK_LAID, { userId: PEER }]);
    expect(emitted).toContainEqual([`call_blocked_changed:${SELF}`, undefined]);
    // MUTATION: not silenced here — a door this device raised from a stale view stands.
    expect(silenced).toEqual([PEER]);
  });

  it("this device's own block lays the row and asks nothing more (its use case ended the call)", async () => {
    const emitted = await lay("call-block", PEER, { peer_user_id: PEER, blocked_at: 0 }, "local");
    expect(emitted.map(([t]) => t)).not.toContain(CALL_BLOCK_LAID);
    // Its use case silenced the doors in its own transaction.
    expect(silenced).toEqual([]);
  });

  it("a tombstone takes the row away; another device's unblock raises the doors (N6's mirror)", async () => {
    await lay("call-block", PEER, { peer_user_id: PEER, blocked_at: 0 }, "laid");
    await lay("call-block", PEER, null, "laid");
    expect(callBlocks()).toEqual([]);
    // MUTATION: not raised — a door this device silenced under the block stays silent.
    expect(raised).toEqual([PEER]);
    // This device's own unblock raises in its use case (its hand-over); a tombstone of nothing
    // held raises nothing.
    await lay("call-block", PEER, { peer_user_id: PEER, blocked_at: 0 }, "local");
    await lay("call-block", PEER, null, "local");
    await lay("call-block", PEER, null, "laid");
    expect(raised).toEqual([PEER]);
  });

  it("calls-off lays the settings flag the switch reads", async () => {
    await lay("calls-off", "self", { off: true }, "laid");
    const row = () =>
      f.raw
        .prepare(`SELECT calls_disabled_global AS v FROM user_settings WHERE user_id = ?`)
        .get(SELF) as {
        v: number;
      };
    expect(row().v).toBe(1);
    await lay("calls-off", "self", { off: false }, "laid");
    expect(row().v).toBe(0);
  });

  it("another device's calls-off over a different value tells every mailbox again; the same value, or this device's own, does not", async () => {
    // This device held "on" (and may have reasserted it); another device turned it off.
    await lay("calls-off", "self", { off: true }, "local");
    expect(ringsOff).toEqual([]);
    await lay("calls-off", "self", { off: false }, "laid");
    // MUTATION: not queued — a stale reassert of ours that landed after the toggle stands.
    expect(ringsOff).toEqual([false]);
    // The same value laid again changes nothing this device held: nothing more is spent.
    await lay("calls-off", "self", { off: false }, "laid");
    expect(ringsOff).toEqual([false]);
    // This device's own toggle queued its op in its use case.
    await lay("calls-off", "self", { off: true }, "local");
    expect(ringsOff).toEqual([false]);
  });
});
