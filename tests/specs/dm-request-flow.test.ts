/**
 * A DM relation between two devices with no server in between: request,
 * accept, crossed requests, decline, cancel, block, unblock, the friend QR —
 * over the in-memory delivery double of tests/helpers/w1Party.ts, each
 * device on a real SQLite.
 *
 * What the server would see is what each party's outbox holds that is NOT a
 * relation row (those are deposits, sealed per device): `door.revoke` with door
 * ids, `door.presence-flags` with door ids, `call.grant-key` — never a peer.
 */
import { readRelationHere } from "@/core/use-cases/dm/dmRelation";
import { toBase64Url } from "@/data/crypto/utils/encoding";
import { applyIncomingRequest, requestDm } from "@/core/use-cases/dm/requestDm";
import { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import {
  friendQrRoute,
  friendQrUrl,
  parseFriendQr,
  parseFriendQrParams,
  requestByFriendQr,
} from "@/core/use-cases/friends/friendQr";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { blockPerson, unblockAndReach, unblockPerson } from "@/core/use-cases/blocks/blockPerson";
import { blockCalls, unblockCalls } from "@/core/use-cases/blocks/blockCalls";
import type { ReachOutcome } from "@/infrastructure/delivery/doorKeeper";
import { unblockText } from "@/presentation/utils/unblockText";
import {
  DOORS_NOT_READY,
  DoorPoolEmptyError,
  POOL_MINT_COUNT,
  readContact,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import {
  contactState,
  conversationRow,
  deliver,
  goLive,
  makeParty,
  wiped,
  type Party,
} from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

/** Every account-plane op a party queued: the payloads the server would read. */
const serverPayloads = (p: Party) =>
  p.queued.filter(q => !q.op.startsWith("dm.")).map(q => ({ op: q.op, payload: q.payload }));

let A: Party;
let B: Party;

beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

async function befriend(): Promise<string> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  return conversationId;
}

/** A fingerprint as a code carries one: 30 bytes, base64url. */
const FP = toBase64Url(new Uint8Array(30).fill(7));

describe("request and accept", () => {
  it("a request reaches B as asked, and the accept's hand-over opens a door to B on A", async () => {
    const { conversationId, outcome } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    expect(outcome).toBe("requested");
    expect(contactState(A, B.userId)).toEqual({
      state: "requested_out",
      conversation_id: conversationId,
    });
    expect(conversationRow(A, conversationId)).toEqual({
      status: "PENDING_ACCEPTANCE",
      seq_domain: "author",
      conversation_type: "DIRECT",
    });
    // Before the accept, A reaches B through B's intro door with a reply door.
    const before = await A.doors.openDoorFor(B.userId);
    expect(before?.kind).toBe("intro");

    await deliver(A, B);
    expect(contactState(B, A.userId)).toEqual({
      state: "requested_in",
      conversation_id: conversationId,
    });
    // B answers through A's reply door.
    // MUTATION: the reply door not merged into B's record → B has no door to answer by.
    expect((await B.doors.openDoorFor(A.userId))?.kind).toBe("contact");

    await acceptDm({ conversationId }, B.deps);
    // One control per door: B's new door with its ring key, then its intro door.
    expect(B.ops("dm.control").map(q => (q.payload as { type: string }).type)).toEqual([
      "door.handover",
      "door.handover",
    ]);
    const bodies = B.ops("dm.control").map(
      q => (q.payload as { body: Record<string, unknown> }).body,
    );
    expect(bodies[0].intro).toBeUndefined();
    expect((bodies[0].doors as unknown[]).length).toBe(1);
    expect(bodies[1].doors).toEqual([]);
    expect(bodies[1].intro).toBeDefined();
    // The accept follows its hand-over.
    expect(B.ops("dm.accept")[0].parent_outbox_id).toBe(B.ops("dm.control")[0].outbox_id);
    await deliver(B, A);

    expect(contactState(A, B.userId)?.state).toBe("active");
    expect(conversationRow(A, conversationId)?.status).toBe("ACTIVE");
    // The door B handed A is projected as handed to A (C3 projects issued_doors).
    const handed = B.db.raw
      .prepare(`SELECT handed_to_user_id FROM issued_doors WHERE handed_to_user_id IS NOT NULL`)
      .all() as { handed_to_user_id: string }[];
    expect(handed.map(h => h.handed_to_user_id)).toEqual([A.userId]);
    const door = await A.doors.openDoorFor(B.userId);
    // MUTATION: mergeHandover dropping the doors → A stays without a contact door.
    expect(door?.kind).toBe("contact");
    // Each door's hand-over merges on its own, and again changes nothing: the intro-only
    // control applied a second time leaves A's record as it was.
    const record = async () => {
      const c = await A.db.runInTransaction(tx => readContact(tx as never, B.userId));
      return { doors: c?.doors_from_peer, intro: c?.peer_intro };
    };
    const held = await record();
    expect(held.intro).toBeDefined();
    const introOnly = (B.ops("dm.control")[1].payload as { body: unknown }).body;
    await A.db.runInTransaction(tx =>
      A.doors.mergeHandover(
        tx as never,
        { userId: B.userId, deviceId: B.deviceId },
        introOnly as never,
      ),
    );
    expect(await record()).toEqual(held);
  });

  it("asking twice asks once; asking someone who asked you accepts them", async () => {
    const first = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    const again = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    expect(again).toEqual({ conversationId: first.conversationId, outcome: "already-requested" });
    await deliver(A, B);
    const back = await requestDm(
      { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
      B.deps,
    );
    expect(back).toEqual({ conversationId: first.conversationId, outcome: "accepted" });
  });
});

describe("the account's first seconds: no door of its own yet", () => {
  /**
   * A party whose pool fills are held while `hold()` is on, until `release()`; `due` is when the
   * fill's schedule says the next fill runs (null: none coming).
   */
  function opening(name: string) {
    let held: Promise<void> | null = null;
    let release: () => void = () => undefined;
    const due: { ms: number | null } = { ms: null };
    const P = makeParty(name, {
      mintHeld: () => held ?? Promise.resolve(),
      gate: { fillDueInMs: () => due.ms },
    });
    const hold = () => {
      held = new Promise<void>(r => {
        release = r;
      });
    };
    hold();
    const gate = jest.spyOn(P.doors, "doorReady");
    return { P, due, hold, gate, release: () => release() };
  }
  const tick = () => new Promise(r => setImmediate(r));
  /** C, a friend of A's, blocked by C; its account opened again with an empty pool. */
  async function friendBlockedThenReopened() {
    const C = opening("carol");
    C.release();
    await goLive(C.P);
    const { conversationId } = await requestDm(
      { peerUserId: C.P.userId, door: { via: "intro", door: introOf(C.P), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, C.P);
    await acceptDm({ conversationId }, C.P.deps);
    await deliver(C.P, A);
    await blockPerson(
      { blockedUserId: A.userId },
      {
        ...C.P.deps,
        now: () => C.P.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    C.P.db.raw.prepare(`DELETE FROM account_records_local WHERE kind = 'door-pool'`).run();
    C.hold();
    return C;
  }

  it("a request asked while the first doors are minting waits for them and is sent", async () => {
    const C = opening("carol");
    const filling = C.P.doors.ensurePool();
    await tick();
    const asked = requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      C.P.deps,
    );
    await tick();
    C.release();
    await filling;
    // MUTATION: run bare — the request takes from the empty pool, DoorPoolEmptyError.
    const { conversationId } = await asked;
    expect(contactState(C.P, B.userId)).toEqual({
      state: "requested_out",
      conversation_id: conversationId,
    });
  });

  it("a request with an empty pool and no fill coming fails as before, and nothing is written or asked", async () => {
    const C = opening("carol");
    // MUTATION: `DOORS_NOT_READY` — "still getting ready" for a pool the door pass refills.
    await expect(
      requestDm(
        { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
        C.P.deps,
      ),
    ).rejects.toBeInstanceOf(DoorPoolEmptyError);
    // MUTATION: the gate fills the pool itself — a mint caused by the person's tap.
    expect(C.P.rpcCalls.n).toBe(0);
    expect(C.gate).not.toHaveBeenCalled();
    expect(C.P.queued).toEqual([]);
    expect(contactState(C.P, B.userId)).toBeUndefined();
  });

  it("a request whose pool holds a door runs once, with no gate", async () => {
    const C = opening("carol");
    C.release();
    await C.P.doors.ensurePool();
    // MUTATION: the gate in front of the act — every request reads the pool first.
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      C.P.deps,
    );
    expect(C.gate).not.toHaveBeenCalled();
    expect(contactState(C.P, B.userId)?.state).toBe("requested_out");
  });

  it("a request whose first doors stopped coming is not ready, with nothing written", async () => {
    const C = opening("carol");
    // The fill failed and is tried again past the first retry step: not waited for.
    C.due.ms = 60_000;
    await expect(
      requestDm(
        { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
        C.P.deps,
      ),
    ).rejects.toEqual(expect.objectContaining({ code: DOORS_NOT_READY }));
    expect(C.P.rpcCalls.n).toBe(0);
    expect(C.P.queued).toEqual([]);
  });

  it("an accept asked while the first doors are minting waits for them and is sent", async () => {
    const C = opening("carol");
    C.release();
    await goLive(C.P);
    const { conversationId } = await requestDm(
      { peerUserId: C.P.userId, door: { via: "intro", door: introOf(C.P), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, C.P);
    // The account opened again: its pool empty, a fill about to run.
    C.P.db.raw.prepare(`DELETE FROM account_records_local WHERE kind = 'door-pool'`).run();
    C.hold();
    C.due.ms = 0;
    const accepted = acceptDm({ conversationId }, C.P.deps);
    await tick();
    const filling = C.P.doors.ensurePool();
    C.due.ms = null;
    C.release();
    await filling;
    // MUTATION: run bare — the accept's hand-over meets the empty pool and rolls back.
    await accepted;
    expect(contactState(C.P, A.userId)?.state).toBe("active");
  });

  it("an unblock asked while the first doors are minting waits for them, hands a door and stands", async () => {
    const C = await friendBlockedThenReopened();
    C.due.ms = 0;
    const unblocked = unblockPerson(
      { blockedUserId: A.userId },
      { ...C.P.deps, now: () => C.P.clock.now },
    );
    await tick();
    const filling = C.P.doors.ensurePool();
    C.due.ms = null;
    C.release();
    await filling;
    // MUTATION: run bare — the hand-over meets the empty pool and the unblock rolls back.
    expect(await unblocked).toBe("handed-over");
    const block = C.P.db.raw
      .prepare(`SELECT body FROM account_records_local WHERE kind = 'block' AND key = ?`)
      .get(A.userId) as { body: string };
    expect(JSON.parse(block.body)).toEqual({ blocked: false });
  });

  it("an unblock that hands no door stands at once while the pool is empty and a fill is out", async () => {
    const C = opening("carol");
    const filling = C.P.doors.ensurePool();
    await tick();
    // Not blocked at all.
    // MUTATION: the gate in front of the transaction — the unblock waits for the mint.
    await expect(
      unblockPerson({ blockedUserId: B.userId }, { ...C.P.deps, now: () => C.P.clock.now }),
    ).resolves.toBe("not-blocked");
    // Blocked, never a contact: unblocked with no door handed.
    await blockPerson(
      { blockedUserId: B.userId },
      {
        ...C.P.deps,
        now: () => C.P.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    await expect(
      unblockPerson({ blockedUserId: B.userId }, { ...C.P.deps, now: () => C.P.clock.now }),
    ).resolves.toBe("unblocked");
    expect(C.gate).not.toHaveBeenCalled();
    C.release();
    await filling;
  });

  it("calls of a person who is not a contact are unblocked at once while a fill is out", async () => {
    const C = opening("carol");
    const filling = C.P.doors.ensurePool();
    await tick();
    const deps = { ...C.P.deps, now: () => C.P.clock.now };
    await blockCalls(
      { blockedUserId: B.userId },
      { ...deps, endCallsOnBlock: async () => undefined },
    );
    // MUTATION: the gate in front of the transaction — the unblock waits for the mint.
    await expect(unblockCalls({ blockedUserId: B.userId }, deps)).resolves.toEqual({
      written: true,
    });
    expect(C.gate).not.toHaveBeenCalled();
    C.release();
    await filling;
  });
});

describe("a re-ask: the same relation asked again with a fresh reply door", () => {
  /** A's request as it went, and the re-ask of it its recovered phone sends with a new reply door. */
  const asked = () => A.ops("dm.request")[0].payload as { body: Record<string, unknown> };
  const NEW_DOOR = { door_id: "f".repeat(32), token: "tok-alice-new", expires_min: 0 };
  async function reask() {
    const body = {
      ...asked().body,
      reply_door: { ...NEW_DOOR, expires_min: Math.floor(B.clock.now / 60_000) + 7 * 24 * 60 },
    };
    return B.db.runInTransaction(tx =>
      applyIncomingRequest(
        {
          type: "dm.request",
          eventId: `reask-${B.queued.length}`,
          body,
          sender: { userId: A.userId, deviceId: "dev-alice-2" },
          depositedMin: Math.floor(B.clock.now / 60_000),
          mailboxSeq: 900,
          depositKind: DEPOSIT_KIND.INTRO_HANDSHAKE,
          doorKind: "intro",
        } as never,
        tx as never,
        B.deps,
      ),
    );
  }
  const ask = async () =>
    (
      await requestDm(
        { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
        A.deps,
      )
    ).conversationId;

  it("to a friendship held: accepted again through the new door, the chat kept", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    const accepts = B.ops("dm.accept").length;
    const handovers = B.ops("dm.control").length;
    // MUTATION (the re-ask branch removed): "duplicate" — the requester never gets the accept,
    //   and every message here waits for a door for good.
    expect(await reask()).toBe("reask-answered");
    expect(wiped(B, conversationId)).toBe(false);
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: conversationId });
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
    // The accept again behind a hand-over of its own, through the re-ask's door.
    expect(B.ops("dm.control").length).toBeGreaterThan(handovers);
    expect(await B.doors.openDoorFor(A.userId)).toMatchObject({
      kind: "contact",
      doorId: NEW_DOOR.door_id,
    });
    // A second delivery of the same re-ask is a duplicate, answered once.
    expect(await reask()).toBe("duplicate");
    expect(B.ops("dm.accept")).toHaveLength(accepts + 1);
  });

  it("to a request held: the new door taken, nothing else", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    const queued = B.queued.length;
    expect(await reask()).toBe("reask-door-taken");
    expect(contactState(B, A.userId)).toEqual({
      state: "requested_in",
      conversation_id: conversationId,
    });
    expect(wiped(B, conversationId)).toBe(false);
    expect(B.queued).toHaveLength(queued);
    // MUTATION (put without the new door): the answer goes to the dead door again.
    expect(await B.doors.openDoorFor(A.userId)).toMatchObject({
      kind: "contact",
      doorId: NEW_DOOR.door_id,
    });
  });

  it("to a relation closed or blocked: silent", async () => {
    const conversationId = await ask();
    await deliver(A, B);
    await closeDm({ conversationId, reason: "declined" }, B.deps);
    const queued = B.queued.length;
    // MUTATION (the closed relation not asked): the declined request is laid again.
    expect(await reask()).toBe("dropped-closed");
    expect(contactState(B, A.userId)?.state).toBe("closed");
    expect(B.queued).toHaveLength(queued);

    await blockPerson(
      { blockedUserId: A.userId },
      {
        ...B.deps,
        now: () => B.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    const blocked = B.queued.length;
    expect(await reask()).toBe("dropped-blocked");
    expect(B.queued).toHaveLength(blocked);
  });
});

describe("crossed requests", () => {
  it("both converge on the lower conversation id, active, with no request left", async () => {
    const a = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    const b = await requestDm(
      { peerUserId: A.userId, door: { via: "intro", door: introOf(A), peerTier: "FREE" } },
      B.deps,
    );
    await deliver(A, B);
    await deliver(B, A);
    await deliver(A, B);
    await deliver(B, A);
    const survivor = a.conversationId < b.conversationId ? a.conversationId : b.conversationId;
    const loser = survivor === a.conversationId ? b.conversationId : a.conversationId;
    // MUTATION: keeping the higher id on one side → the two devices disagree.
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: survivor });
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: survivor });
    expect(wiped(A, loser) || wiped(B, loser)).toBe(true);
  });
});

describe("decline, cancel, delete", () => {
  it("a decline erases the request on both sides and revokes the reply door, by id only", async () => {
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await closeDm({ conversationId, reason: "declined" }, B.deps);
    expect(wiped(B, conversationId)).toBe(true);
    await deliver(B, A);
    expect(contactState(A, B.userId)?.state).toBe("closed");
    expect(wiped(A, conversationId)).toBe(true);
    // MUTATION: the verification kept → a re-added contact shows "Verified" from before.
    expect(B.verificationsEnded).toEqual([A.userId]);
    expect(A.verificationsEnded).toEqual([B.userId]);
    const revokes = A.ops("door.revoke");
    expect(revokes).toHaveLength(1);
    // MUTATION: the peer in the revoke's payload → the server learns whom the door was handed to.
    expect(Object.keys(revokes[0].payload)).toEqual(["door_ids"]);
  });

  it("a cancel goes as dm.cancel; its reply door is left to run out, hidden, the rest revoked behind it", async () => {
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    const reply = (
      A.records.of("contact", B.userId).at(-1)!.body as {
        doors_to_peer: { door_id: string }[];
      }
    ).doors_to_peer.map(d => d.door_id);
    expect(reply).toHaveLength(1);
    await closeDm({ conversationId, reason: "cancelled" }, A.deps);
    const close = A.ops("dm.close")[0];
    expect((close.payload as { body: { reason: string } }).body.reason).toBe("cancelled");
    // The reply door the cancel carries is how B judges it: never revoked behind it.
    // MUTATION: revoked behind the cancel — B, offline at the cancel, reads A's roster through a
    //   closed door and drops the cancel unjudged.
    const revoked = A.ops("door.revoke").flatMap(
      r => (r.payload as { door_ids: string[] }).door_ids,
    );
    expect(revoked).not.toContain(reply[0]);
    // …and it shows no presence while it runs out.
    const hidden = A.ops("door.presence-flags").flatMap(
      r => (r.payload as { hide: string[] }).hide,
    );
    expect(hidden).toContain(reply[0]);
    for (const r of A.ops("door.revoke")) {
      // MUTATION: the revoke as the close's CHILD — a close refused for good closes it
      // PARENT_FAILED and the doors stay open.
      expect(r.parent_ids).toEqual([close.outbox_id]);
      expect(r.parent_outbox_id ?? null).toBeNull();
    }
  });

  it("a reason that does not fit the state is refused by name", async () => {
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await expect(closeDm({ conversationId, reason: "declined" }, A.deps)).rejects.toThrow(
      "DM_CLOSE_DECLINED_NOT_IN_REQUESTED_OUT",
    );
  });
});

describe("block and unblock", () => {
  it("revokes every door handed to them, and announces nothing", async () => {
    await befriend();
    const handedToA = B.records.of("contact", A.userId).at(-1)!.body as {
      doors_to_peer: { door_id: string }[];
    };
    const before = B.queued.length;
    await blockPerson(
      { blockedUserId: A.userId },
      {
        ...B.deps,
        now: () => B.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    const after = B.queued.slice(before);
    // MUTATION: a dm.close sent on block → the block is announced.
    expect(after.some(q => q.op === "dm.close")).toBe(false);
    const revoked = after
      .filter(q => q.op === "door.revoke")
      .flatMap(q => (q.payload as { door_ids: string[] }).door_ids);
    expect(revoked.sort()).toEqual(handedToA.doors_to_peer.map(d => d.door_id).sort());
    // A block closes the doors; a ring needs a door, so no ring key is rotated.
    expect(after.some(q => q.op === "door.ring-flags")).toBe(false);
    for (const p of serverPayloads(B)) expect(JSON.stringify(p.payload)).not.toContain(A.userId);
  });

  it("a blocked account's request is dropped after opening; an unblock hands a door again", async () => {
    await befriend();
    await blockPerson(
      { blockedUserId: A.userId },
      {
        ...B.deps,
        now: () => B.clock.now,
        senderKeys: { markRotationOwed: async () => undefined },
        endCallsOnBlock: async () => undefined,
      },
    );
    // A's hand-over after the block lands nothing on B.
    await A.doors.handoverPass(); // nothing due yet
    expect(
      await unblockPerson({ blockedUserId: A.userId }, { ...B.deps, now: () => B.clock.now }),
    ).toBe("handed-over");
    await deliver(B, A);
    expect((await A.doors.openDoorFor(B.userId))?.kind).toBe("contact");
  });

  it("an unblock with nothing of theirs open reaches them at once and says what happened", async () => {
    await befriend();
    const blockDeps = {
      ...B.deps,
      now: () => B.clock.now,
      senderKeys: { markRotationOwed: async () => undefined },
      endCallsOnBlock: async () => undefined,
    };
    const blockAgain = () => blockPerson({ blockedUserId: A.userId }, blockDeps);
    await blockAgain();
    // Everything of A's B holds has run out: its doors and its intro door.
    B.clock.now += 30 * 24 * 3600_000;
    const asked: string[] = [];
    const unblock = (outcome: ReachOutcome) =>
      unblockAndReach(
        { blockedUserId: A.userId },
        {
          ...B.deps,
          now: () => B.clock.now,
          reach: async peer => {
            asked.push(peer);
            return outcome;
          },
        },
      );
    // MUTATION (the reach not run, or its outcome discarded): "Unblocked" over a silent friend.
    expect(await unblock("reached")).toBe("reconnecting");
    expect(asked).toEqual([A.userId]);
    await blockAgain();
    expect(await unblock("not-found")).toBe("needs-pair");
    await blockAgain();
    expect(await unblock("lookup-failed")).toBe("retry-later");
    await blockAgain();
    expect(await unblock("other-account")).toBe("needs-pair");
    // A reach that throws after the committed unblock: the unblock stands, the reach is retried.
    // MUTATION (rethrown): "Failed to unblock user" over an unblock that stands.
    await blockAgain();
    await expect(
      unblockAndReach(
        { blockedUserId: A.userId },
        {
          ...B.deps,
          now: () => B.clock.now,
          reach: async () => {
            throw new Error("the door pool is empty");
          },
        },
      ),
    ).resolves.toBe("retry-later");
    // A door already on its way since the loss: said as reconnecting, nothing more spent.
    await blockAgain();
    expect(await unblock("already-asked")).toBe("reconnecting");
    // Nothing stood: nothing reached.
    expect(await unblock("reached")).toBe("not-blocked");
    expect(asked).toHaveLength(5);
    // Each says what happened, with the name the screen shows.
    expect(unblockText("reconnecting", "Tony")).toBe(
      "Unblocked. You'll be reconnected with Tony shortly.",
    );
    expect(unblockText("needs-pair", "Tony")).toBe(
      "Unblocked. To talk again, add Tony by username or pair code.",
    );
    expect(unblockText("retry-later", "Tony")).toBe(
      "Unblocked. Reconnecting with Tony will be tried again when you're online.",
    );
    expect(unblockText("unblocked", "Tony")).toBe("Unblocked.");
  });
});

describe("the friend QR", () => {
  const scan = (qr: { door_id: string; token: string; expires_min: number; secret: string }) =>
    requestDm(
      {
        peerUserId: B.userId,
        door: {
          via: "qr",
          door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
          issuerDevice: B.deviceId,
          friendSecret: qr.secret,
        },
      },
      A.deps,
    );
  const revokedOnB = () =>
    B.ops("door.revoke").flatMap(q => (q.payload as { door_ids: string[] }).door_ids);

  it("is a door of its own kind, accepted at once and revoked on first use", async () => {
    const qr = await B.doors.mintQrDoor();
    expect(B.mints.at(-1)).toEqual({ kind: "qr", count: 1 });
    const { conversationId } = await scan(qr);
    expect((await A.doors.openDoorFor(B.userId))?.kind).toBe("qr");
    await deliver(A, B);
    expect(contactState(B, A.userId)?.state).toBe("active");
    // MUTATION: the QR door left open → a second scan reaches B again.
    expect(revokedOnB()).toContain(qr.door_id);
    await deliver(B, A);
    expect(contactState(A, B.userId)).toEqual({ state: "active", conversation_id: conversationId });
    // The secret is spent: the same QR again is no auto-accept.
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, qr.secret, Math.floor(B.clock.now / 60_000)),
      ),
    ).toBeNull();
  });

  it("the showing device learns from the record that its code was used, and by whom", async () => {
    const qr = await B.doors.mintQrDoor();
    const other = await B.doors.mintQrDoor();
    expect(await B.doors.qrUse([qr.door_id])).toBeNull();
    // The scanner's half, as the confirm screen runs it.
    const { conversationId, outcome } = await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: FP,
      },
      A.deps,
      null,
    );
    expect(outcome).toBe("requested");
    expect(await readRelationHere(A.deps, B.userId)).toMatchObject({
      state: "requested_out",
      conversationId,
    });
    await deliver(A, B);
    // MUTATION: the automatic accept not naming the QR (`via_qr`) → the showing screen never turns.
    expect(await B.doors.qrUse([qr.door_id])).toEqual({
      peerUserId: A.userId,
      conversationId,
      doorId: qr.door_id,
    });
    // A code the screen showed before, never scanned, names nobody.
    expect(await B.doors.qrUse([other.door_id])).toBeNull();
    await deliver(B, A);
    expect(await readRelationHere(A.deps, B.userId)).toMatchObject({
      state: "active",
      conversationId,
    });
  });

  it("a withdrawn code is out of the pool and revoked: a scan through it is only a request", async () => {
    const qr = await B.doors.mintQrDoor();
    await B.doors.withdrawQr(qr.door_id);
    // MUTATION: withdrawQr leaving the door open → the closed screen's code still makes a friend.
    expect(revokedOnB()).toContain(qr.door_id);
    await scan(qr);
    await deliver(A, B);
    expect(contactState(B, A.userId)?.state).toBe("requested_in");
    expect(await B.doors.qrUse([qr.door_id])).toBeNull();
  });

  it("is never handed out as a contact door", async () => {
    const qr = await B.doors.mintQrDoor();
    const taken = await B.db.runInTransaction(tx =>
      B.doors.takeFromPool(tx as never, POOL_MINT_COUNT),
    );
    expect(taken.map(d => d.door_id)).not.toContain(qr.door_id);
  });

  it("runs out on the server in ten minutes: dropped without a revoke a day after, its secret accepting only a deposit taken in time", async () => {
    const qr = await B.doors.mintQrDoor();
    const revokesBefore = revokedOnB().length;
    // MUTATION: the device clock plus a constant — a code's end not the server's word.
    expect(qr.valid_until_min).toBe(qr.expires_min);
    B.clock.now += 11 * 60_000;
    // Run out: never shown again, kept for a late read, and nothing revoked.
    expect(await B.doors.heldQr(qr.door_id)).toBeNull();
    expect(await B.doors.expireQrDoors()).toEqual({ expired: 0 });
    // A deposit the server took after its end is no auto-accept.
    expect(
      await B.db.runInTransaction(tx =>
        B.doors.takeQrBySecret(tx as never, qr.secret, qr.valid_until_min),
      ),
    ).toBeNull();
    B.clock.now += 24 * 3600 * 1000;
    // MUTATION: revoked at its end — one more call to the server, timed to this phone.
    expect(await B.doors.expireQrDoors()).toEqual({ expired: 1 });
    expect(revokedOnB().length).toBe(revokesBefore);
  });
});

describe("the friend QR's link", () => {
  it("reads back what was written, and refuses a field that does not read, by name", () => {
    const qr = {
      userId: "bob",
      deviceId: "dev-bob",
      door: { door_id: "a".repeat(32), token: "tok+/=", expires_min: 123 },
      secret: "b".repeat(32),
      fingerprint: FP,
    };
    const url = friendQrUrl(qr, "anchat-dev");
    expect(parseFriendQr(url)).toEqual({ kind: "qr", qr });
    // MUTATION: the secret not checked → any text is taken as a code.
    expect(parseFriendQr(url.replace("b".repeat(32), "nope"))).toEqual({
      kind: "malformed",
      field: "s",
    });
    expect(parseFriendQr("hello")).toEqual({ kind: "malformed", field: "link" });
    // MUTATION: a code without the showing account's fingerprint taken — the
    // in-person verification silently dropped.
    expect(parseFriendQr(url.replace(`&f=${FP}`, ""))).toEqual({ kind: "malformed", field: "f" });
    expect(parseFriendQr(url.replace(`f=${FP}`, "f=short"))).toEqual({
      kind: "malformed",
      field: "f",
    });
  });

  it("the in-app route carries the same seven fields the screen reads back from its params", () => {
    const qr = {
      userId: "bob",
      deviceId: "dev-bob",
      door: { door_id: "c".repeat(32), token: "t.o+k/=", expires_min: 77 },
      secret: "d".repeat(32),
      fingerprint: FP,
    };
    const route = friendQrRoute(qr);
    expect(route.startsWith("/friend?")).toBe(true);
    const params = new URLSearchParams(route.slice("/friend?".length));
    // MUTATION: a field dropped from the route → the confirm screen refuses every scan.
    expect(parseFriendQrParams(name => params.get(name))).toEqual({ kind: "qr", qr });
    expect(parseFriendQrParams(() => null)).toEqual({ kind: "malformed", field: "u" });
  });
});
