/**
 * A friend QR between co-members of a private group makes them friends at once,
 * on both phones — over the in-memory delivery
 * double of tests/helpers/w1Party.ts.
 *
 * Two former co-members, each holding the other's pair doors
 * in a `co_member` record. The scanner's request went through the newest open
 * door it held for the peer, a PAIR door (a contact door, 7 days against the QR
 * door's ten minutes), sealed as the first contact a request is (`0x05`); the phone
 * that showed the code dropped it and its profile grant unopened,
 * `DEPOSIT_KIND_MISPLACED` (a handshake comes through an intro or QR door only,
 * `requireDoorPlacement`), and the scanner waited for an accept that never came.
 *
 * The door a deposit goes through is checked here against the kind the SERVER
 * minted it as (a pool door `contact`, the code's door `qr`), with the receiver's
 * own placement rule.
 */
import { readRelationHere } from "@/core/use-cases/dm/dmRelation";
import { toBase64Url } from "@/data/crypto/utils/encoding";
import { DEPOSIT_KIND, requireDoorPlacement, type DoorKind } from "@/data/crypto/v2/deposit";
import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { contactWithGroup } from "@/infrastructure/delivery/coMemberContact";
import {
  handedEntry,
  mergeDoorsFromPeer,
  readContact,
  type ContactBody,
  type DoorFromPeer,
  type QrDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { contactState, deliver, goLive, makeParty, wiped, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const GROUP = "g-0000-private";
const FP = toBase64Url(new Uint8Array(30).fill(7));

let A: Party;
let B: Party;

beforeEach(async () => {
  A = makeParty("alice");
  B = makeParty("bob");
  await goLive(A);
  await goLive(B);
});

/**
 * Make A and B co-members of a private group as its pair doors leave them: each
 * holds a `co_member` record of the other, with two doors handed and the other's
 * two received.
 */
async function coMembers(): Promise<void> {
  const handed = async (p: Party) =>
    p.db.runInTransaction(async tx => p.doors.takeFromPool(tx as never, 2));
  const fromA = await handed(A);
  const fromB = await handed(B);
  const lay = async (p: Party, peer: Party, mine: typeof fromA, theirs: typeof fromB) =>
    p.db.runInTransaction(async tx => {
      const base = contactWithGroup(
        await readContact(tx as never, peer.userId),
        peer.userId,
        GROUP,
        p.clock.now,
      );
      const next: ContactBody = {
        ...base,
        doors_to_peer: mine.map(d => handedEntry(d, p.deviceId, p.clock.now, base)),
        doors_from_peer: theirs.map(d => ({
          door_id: d.door_id,
          token: d.token,
          expires_min: d.expires_min,
          issuer_device: peer.deviceId,
        })),
      };
      await p.records.put("contact", peer.userId, next, tx as never);
    });
  await lay(A, B, fromA, fromB);
  await lay(B, A, fromB, fromA);
  expect(contactState(A, B.userId)?.state).toBe("co_member");
  expect(contactState(B, A.userId)?.state).toBe("co_member");
}

/** The kind the server minted a door of B's as: its QR's door, or a pool (contact) door. */
const serverKindOnB =
  (qr: QrDoor) =>
  (doorId: string): DoorKind =>
    doorId === qr.door_id ? "qr" : "contact";

async function scanB(
  shown?: QrDoor,
): Promise<{ qr: QrDoor; conversationId: string; outcome: string }> {
  const qr = shown ?? (await B.doors.mintQrDoor());
  const res = await requestByFriendQr(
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
  return { qr, ...res };
}

describe("a friend QR between co-members", () => {
  it("the request goes through the code's door as a first contact the receiver accepts", async () => {
    await coMembers();
    const { qr } = await scanB();
    const door = await A.doors.openDoorFor(B.userId, { firstContact: true });
    // MUTATION: the newest open door taken (a pair door) — the request is a 0x05 through
    // a contact door, dropped DEPOSIT_KIND_MISPLACED before it is opened.
    expect(door).toMatchObject({ kind: "qr", doorId: qr.door_id });
    expect(() =>
      requireDoorPlacement(DEPOSIT_KIND.INTRO_HANDSHAKE, serverKindOnB(qr)(door!.doorId)),
    ).not.toThrow();
  });

  it("what the group sends the co-member meanwhile still goes through a pair door, never the code's", async () => {
    await coMembers();
    const { qr } = await scanB();
    const door = await A.doors.openDoorFor(B.userId);
    // MUTATION: the QR door counted as a contact door — a ratchet through a QR door, misplaced.
    expect(door?.kind).toBe("contact");
    expect(door?.doorId).not.toBe(qr.door_id);
    expect(() =>
      requireDoorPlacement(DEPOSIT_KIND.RATCHET, serverKindOnB(qr)(door!.doorId)),
    ).not.toThrow();
  });

  it("both end active friends at once, and the co-membership's doors stay", async () => {
    await coMembers();
    const { qr, conversationId, outcome } = await scanB();
    expect(outcome).toBe("requested");
    await deliver(A, B);
    // The phone that showed the code accepted at once, by its secret.
    expect(contactState(B, A.userId)).toEqual({ state: "active", conversation_id: conversationId });
    expect(await B.doors.qrUse([qr.door_id])).toMatchObject({
      peerUserId: A.userId,
      conversationId,
    });
    await deliver(B, A);
    // The scanner's screen follows this relation: active is its result.
    expect(await readRelationHere(A.deps, B.userId)).toMatchObject({
      state: "active",
      conversationId,
    });
    for (const [p, peer] of [
      [A, B],
      [B, A],
    ] as const) {
      const c = await p.db.runInTransaction(tx => readContact(tx as never, peer.userId));
      expect(c?.via_groups).toEqual([GROUP]);
    }
  });

  it("a request by lookup to a co-member goes through their intro door, never a pair door", async () => {
    await coMembers();
    const intro = await B.db.runInTransaction(async tx => {
      const row = (await tx.get<{ body: string }>(
        `SELECT body FROM account_records_local WHERE kind = 'intro'`,
      ))!;
      return JSON.parse(row.body) as { door_id: string; token: string; expires_min: number };
    });
    await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: intro, peerTier: "FREE" } },
      A.deps,
    );
    const door = await A.doors.openDoorFor(B.userId, { firstContact: true });
    // MUTATION: the asking door not preferred — a pair door, and the request is lost.
    expect(door).toMatchObject({ kind: "intro", doorId: intro.door_id });
  });
});

describe("pair doors adopted while the request waits never push out the code's door", () => {
  it("keeps the asking QR door beside the newest two pair doors", () => {
    const now = 1_000_000;
    const door = (id: string, life: number): DoorFromPeer => ({
      door_id: id.padStart(32, "0"),
      token: `tok-${id}`,
      expires_min: now + life,
      issuer_device: "dev-bob",
    });
    const qr = door("q", 24 * 60);
    const pairs = [door("1", 7 * 1440), door("2", 6 * 1440), door("3", 5 * 1440)];
    const kept = mergeDoorsFromPeer([qr], pairs, now, qr.door_id).map(d => d.door_id);
    // MUTATION: the QR door counted among the newest two — it lives ten minutes against a
    // pair door's 7 days, is let go, and the request has no door left to go through.
    expect(kept).toContain(qr.door_id);
    expect(kept.filter(id => id !== qr.door_id)).toEqual([pairs[0].door_id, pairs[1].door_id]);
    // Without a request waiting, the rule is the old one: the newest two.
    expect(mergeDoorsFromPeer([qr], pairs, now).map(d => d.door_id)).not.toContain(qr.door_id);
  });
});

describe("the scan's request settling, as the scanner's screen reads it", () => {
  /** A's `dm.request` row as the scheduler hands it back, settled `outcome`. */
  async function settle(outcome: "sent" | "refused" | "parked") {
    const q = A.queued.find(x => x.op === "dm.request")!;
    const row = {
      outbox_id: q.outbox_id,
      op: q.op,
      idempotency_key: q.idempotency_key,
      payload: JSON.stringify(q.payload),
      conversation_id: q.conversation_id ?? null,
    } as never;
    const before = A.db.emitted.length;
    await A.db.runInTransaction(tx =>
      A.planners.get("dm.request")!.onPeerJobsSettled(row, outcome, tx as never),
    );
    return A.db.emitted.slice(before);
  }

  it("names the request's row and says each settling, so the screen never spins on", async () => {
    await coMembers();
    const { conversationId } = await scanB();
    const requestOutboxId = A.queued.find(x => x.op === "dm.request")!.outbox_id;
    for (const outcome of ["sent", "parked"] as const) {
      // MUTATION: no emit on the request's settling — the scanner's spinner is never told.
      expect(await settle(outcome)).toContainEqual({
        topic: "dm_request_settled",
        payload: { outboxId: requestOutboxId, conversationId, outcome },
      });
    }
  });

  it("a refused request leaves a co-member a co-member: its pair doors are not revoked", async () => {
    await coMembers();
    await scanB();
    const pairDoorsToB = (await A.db.runInTransaction(tx =>
      readContact(tx as never, B.userId),
    ))!.doors_to_peer.map(d => d.door_id);
    const revokedBefore = A.ops("door.revoke").length;
    await settle("refused");
    const after = (await A.db.runInTransaction(tx => readContact(tx as never, B.userId)))!;
    // MUTATION: `closed` whatever the record — the group's pair doors revoked with the request.
    expect(after.state).toBe("co_member");
    expect(after.via_groups).toEqual([GROUP]);
    const revoked = A.ops("door.revoke")
      .slice(revokedBefore)
      .flatMap(q => (q.payload as { door_ids: string[] }).door_ids);
    expect(revoked.filter(id => pairDoorsToB.includes(id))).toEqual([]);
  });
});

describe("a new scan over an unanswered request starts over", () => {
  /** A's undelivered request rows to B dropped on the way, as the misplaced deposit was. */
  const lose = () => {
    for (const q of A.queued) {
      if ((q.payload as { peer_user_id?: string }).peer_user_id === B.userId) q.delivered = true;
    }
  };

  for (const coMember of [true, false]) {
    it(`a stuck request and a new code: friends on both phones, the old request gone${coMember ? " (co-members)" : ""}`, async () => {
      if (coMember) await coMembers();
      const first = await scanB();
      lose();
      const second = await scanB();
      // MUTATION: the earlier request kept ("already-requested") — the scanner can never ask again.
      expect(second.outcome).toBe("requested");
      expect(second.conversationId).not.toBe(first.conversationId);
      // The earlier request is closed as a cancel closes it: its conversation erased here.
      expect(wiped(A, first.conversationId)).toBe(true);
      expect(contactState(A, B.userId)).toEqual({
        state: "requested_out",
        conversation_id: second.conversationId,
      });
      await deliver(A, B);
      expect(contactState(B, A.userId)).toEqual({
        state: "active",
        conversation_id: second.conversationId,
      });
      await deliver(B, A);
      expect(await readRelationHere(A.deps, B.userId)).toMatchObject({
        state: "active",
        conversationId: second.conversationId,
      });
      const c = (await A.db.runInTransaction(tx => readContact(tx as never, B.userId)))!;
      // A co-member keeps the group's doors; the new request's door is the code just scanned.
      if (coMember) expect(c.via_groups).toEqual([GROUP]);
      // Nothing was told about the earlier ask: no close raced the new request.
      expect(A.ops("dm.close")).toHaveLength(0);
    });
  }

  it("the phone that held the earlier request replaces it with the new one", async () => {
    const first = await scanB();
    // The earlier code was withdrawn before the request landed: an ordinary request on B.
    await B.doors.withdrawQr(first.qr.door_id);
    await deliver(A, B);
    expect(contactState(B, A.userId)?.state).toBe("requested_in");
    const second = await scanB();
    await deliver(A, B);
    expect(contactState(B, A.userId)).toEqual({
      state: "active",
      conversation_id: second.conversationId,
    });
    // MUTATION: the earlier request kept on B — a request nobody can answer stays listed.
    expect(wiped(B, first.conversationId)).toBe(true);
  });

  it("the same code scanned again follows the request already on its way", async () => {
    const first = await scanB();
    const again = await scanB(first.qr);
    // MUTATION: a second request through the same code — it races the first, which spends the code.
    expect(again).toMatchObject({
      outcome: "already-requested",
      conversationId: first.conversationId,
    });
    expect(A.ops("dm.request")).toHaveLength(1);
  });

  it("a lookup's ask over an unanswered one still asks once", async () => {
    const first = await scanB();
    const intro = await B.db.runInTransaction(async tx => {
      const row = (await tx.get<{ body: string }>(
        `SELECT body FROM account_records_local WHERE kind = 'intro'`,
      ))!;
      return JSON.parse(row.body) as { door_id: string; token: string; expires_min: number };
    });
    const res = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: intro, peerTier: "FREE" } },
      A.deps,
    );
    expect(res).toMatchObject({
      outcome: "already-requested",
      conversationId: first.conversationId,
    });
  });
});
