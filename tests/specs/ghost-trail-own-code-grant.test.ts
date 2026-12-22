/**
 * Ghost Trail on, a friend made from the owner's OWN friend code gets the owner's profile with
 * the automatic accept: the owner showed the code, standing next to them. One act, one grant: the
 * accept carries it; later wants and the unasked pass stay held, as for every friend under Ghost
 * Trail; an accept by hand carries none; a blocked scanner, or no accepted DM, gets nothing.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { requestByFriendQr } from "@/core/use-cases/friends/friendQr";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import { reanswerWithin } from "@/core/use-cases/dm/dmRelation";
import type { ContactBody } from "@/infrastructure/delivery/doorKeeper";
import {
  acceptGrantOwed,
  answersWant,
  eligibleUnasked,
} from "@/infrastructure/profile/ProfileDistribution";
import type { AudienceEntry } from "@/infrastructure/profile/profileAudience";
import {
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { contactState, deliver, goLive, makeParty, type Party } from "../helpers/w1Party";
import { closeDm } from "@/core/use-cases/dm/closeDm";
import { requestDm } from "@/core/use-cases/dm/requestDm";
import type { HandedDoor } from "@/infrastructure/delivery/doorKeeper";

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

const BOB = "bob";
const DM = "dm-bob";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

const entry = (over: Partial<AudienceEntry> = {}): AudienceEntry => ({
  userId: BOB,
  tier: 1,
  acceptedDirect: true,
  askedByOwner: false,
  coMember: false,
  blocked: false,
  ...over,
});

describe("acceptGrantOwed", () => {
  it("an accepted DM under Ghost Trail: owed for the owner's own code, not for an accept by hand", () => {
    // MUTATION: the fact not read — the friend made from the owner's code sees "User".
    expect(acceptGrantOwed(entry(), true, true)).toBe(true);
    expect(acceptGrantOwed(entry(), true, false)).toBe(false);
    // Ghost Trail off: as always.
    expect(acceptGrantOwed(entry(), false, false)).toBe(true);
  });

  it("the owner's own code alone is not enough: no accepted DM (a block, a co-member) gets nothing", () => {
    // MUTATION: `ownCode` alone — a blocked scanner is handed the key.
    expect(acceptGrantOwed(entry({ acceptedDirect: false, blocked: true }), true, true)).toBe(
      false,
    );
    expect(acceptGrantOwed(entry({ acceptedDirect: false, coMember: true }), true, true)).toBe(
      false,
    );
  });

  it("is never a standing fact: wants and the unasked pass stay held under Ghost Trail", () => {
    // The same entry, after the accept: nothing on it says how the friend was made.
    expect(eligibleUnasked(entry(), true)).toBe(false);
    expect(answersWant(entry(), true)).toBe(false);
    const root = join(__dirname, "..", "..", "src");
    const relation = readFileSync(join(root, "core/use-cases/dm/dmRelation.ts"), "utf8");
    const distribution = readFileSync(
      join(root, "infrastructure/profile/ProfileDistribution.ts"),
      "utf8",
    );
    // The fact is read off the accept's own record, in the accept's sends alone.
    // MUTATION: the fact folded into the audience entry — wants answered for good.
    expect(relation.match(/\.via_qr\b/g)?.length).toBe(1);
    expect(relation).toContain("{ ownCode: active.via_qr !== undefined }");
    expect(distribution).not.toMatch(/eligibleUnasked\([^)]*ownCode/);
  });
});

describe("the accept's grant (queueRelationGrant)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
    await h.giveRoot(1);
    conversation(h, DM, "DIRECT", BOB);
    member(h, DM, SELF);
    member(h, DM, BOB);
  });
  afterEach(async () => {
    await h.settle();
  });

  const queue = (ownCode: boolean) =>
    h.db.runInTransaction(async tx => {
      const { outbox_id: accept } = await h.outbox.enqueue(tx, {
        op: "dm.accept",
        idempotency_key: `acc-${ownCode}`,
        payload: { peer_user_id: BOB },
      });
      const queued = await h.dist.queueRelationGrant(tx, BOB, accept, ["b1", "b2"], { ownCode });
      return { accept, queued };
    });

  it("Ghost Trail on: the owner's own code's accept carries one grant per device, behind it", async () => {
    h.incognito.value = true;
    const { accept, queued } = await queue(true);
    expect(queued).toBe(2);
    const rows = h.db.raw
      .prepare(`SELECT parent_outbox_id FROM outbox WHERE op <> 'dm.accept'`)
      .all() as Array<{ parent_outbox_id: string }>;
    expect(rows.map(r => r.parent_outbox_id)).toEqual([accept, accept]);
  });

  it("the accept and its grants commit together: a process killed before the accept went finds both", async () => {
    h.incognito.value = true;
    // A kill inside the accept's transaction: neither the accept nor its grants stand.
    await expect(
      h.db.runInTransaction(async tx => {
        const { outbox_id: accept } = await h.outbox.enqueue(tx, {
          op: "dm.accept",
          idempotency_key: "acc-killed",
          payload: { peer_user_id: BOB },
        });
        await h.dist.queueRelationGrant(tx, BOB, accept, ["b1"], { ownCode: true });
        throw new Error("killed");
      }),
    ).rejects.toThrow("killed");
    expect(h.db.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual({ n: 0 });
    // Committed and not yet sent: after a restart the rows are read back as they were, the
    // grants still the children of the unsent accept.
    const { accept } = await queue(true);
    const rows = h.db.raw
      .prepare(`SELECT op, status, parent_outbox_id FROM outbox ORDER BY rowid`)
      .all() as Array<{ op: string; status: string; parent_outbox_id: string | null }>;
    expect(rows[0]).toMatchObject({ op: "dm.accept", status: "PENDING", parent_outbox_id: null });
    // MUTATION: queued after the commit, in memory — lost with the process.
    expect(rows.slice(1).map(r => r.parent_outbox_id)).toEqual([accept, accept]);
  });

  it("Ghost Trail on: an accept by hand carries none, as before", async () => {
    h.incognito.value = true;
    expect((await queue(false)).queued).toBe(0);
  });

  it("Ghost Trail off: the same single grant either way, never two", async () => {
    expect((await queue(true)).queued).toBe(2);
  });

  it("a blocked scanner gets nothing, own code or not", async () => {
    h.incognito.value = true;
    block(h, SELF, BOB);
    expect((await queue(true)).queued).toBe(0);
  });
});

describe("the automatic accept hands the fact on", () => {
  let A: Party;
  let B: Party;
  beforeEach(async () => {
    A = makeParty("alice");
    B = makeParty("bob");
    await goLive(A);
    await goLive(B);
  });

  it("a scan of the owner's own code: its accept asks the grant as the owner's code's", async () => {
    const qr = await B.doors.mintQrDoor();
    await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    // MUTATION: not passed — under Ghost Trail the friend made from the owner's code sees "User".
    expect(B.profileGrantsAsked).toEqual([{ peerUserId: A.userId, ownCode: true }]);
  });

  it("a code no longer held (the screen left): the request is accepted by hand, carrying no such fact", async () => {
    const qr = await B.doors.mintQrDoor();
    await B.doors.withdrawQr([qr.door_id]);
    const { conversationId } = await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    expect(B.profileGrantsAsked).toEqual([]);
    await acceptDm({ conversationId }, B.deps);
    expect(B.profileGrantsAsked).toEqual([{ peerUserId: A.userId, ownCode: false }]);
  });

  /** B answers A's request again (a re-ask after the first accept was lost), as `requestDm` does. */
  const reanswer = (P: Party, peer: string) =>
    P.db.runInTransaction(async tx => {
      const row = P.db.raw
        .prepare(`SELECT body FROM account_records_local WHERE kind = 'contact' AND key = ?`)
        .get(peer) as { body: string };
      await reanswerWithin(tx as never, P.deps, peer, JSON.parse(row.body) as ContactBody);
    });

  it("a re-answer of a friendship made from the owner's own code carries the grant again", async () => {
    const qr = await B.doors.mintQrDoor();
    await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    await reanswer(B, A.userId);
    // The friendship stays one made through the account's own code, and so does its re-sent accept.
    expect(B.profileGrantsAsked).toEqual([
      { peerUserId: A.userId, ownCode: true },
      { peerUserId: A.userId, ownCode: true },
    ]);
  });

  it("a re-answer of a friendship accepted by hand carries no own-code fact", async () => {
    const qr = await B.doors.mintQrDoor();
    await B.doors.withdrawQr([qr.door_id]);
    const { conversationId } = await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    await reanswer(B, A.userId);
    expect(B.profileGrantsAsked).toEqual([
      { peerUserId: A.userId, ownCode: false },
      { peerUserId: A.userId, ownCode: false },
    ]);
  });

  it("a later generation (closed, asked again, accepted by hand) carries no own-code fact", async () => {
    const qr = await B.doors.mintQrDoor();
    await requestByFriendQr(
      {
        userId: B.userId,
        deviceId: B.deviceId,
        door: { door_id: qr.door_id, token: qr.token, expires_min: qr.expires_min },
        secret: qr.secret,
        fingerprint: "A".repeat(40),
      },
      A.deps,
      null,
    );
    await deliver(A, B);
    await deliver(B, A);
    const first = contactState(B, A.userId)!.conversation_id;
    await closeDm({ conversationId: first, reason: "deleted" }, B.deps);
    await deliver(B, A);
    const { conversationId } = await requestDm(
      { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
      A.deps,
    );
    await deliver(A, B);
    await acceptDm({ conversationId }, B.deps);
    // MUTATION: `via_qr` carried into the new generation — a friend made by hand later is
    //   granted as the owner's code's.
    expect(B.profileGrantsAsked.at(-1)).toEqual({ peerUserId: A.userId, ownCode: false });
  });
});
