/**
 * How a profile key reaches the
 * people it is for — grants, wants, rotation, the own-device bundle — on real
 * SQLite with the real repositories. The network and the pairwise crypto are
 * recorders (tests/helpers/profileDistributionHarness.ts); every decision the
 * service takes runs against the database.
 *
 * Each test names the attack it answers.
 */
import {
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_KEYS,
  MAIL_KIND_PROFILE_WANT,
  decodeOwnRoot,
  encodeOwnRoot,
  encodeProfileGrant,
  encodeProfileWant,
  decodeProfileGrant,
  type ProfileGrant,
} from "@/data/crypto/v2/profileGrant";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
  type ProfileTier,
} from "@/data/crypto/v2/profileKeys";
import { encodeProfileBlob } from "@/data/crypto/v2/profileWire";
import {
  PROFILE_OWNER_KEY_LOST,
  PROFILE_OWNER_KEY_LOST_EVENT,
} from "@/infrastructure/profile/ProfileDistribution";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import {
  SELF,
  SELF_DEVICE,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

/** The harness clock's start: the time a grant recorded now carries. */
const NOW = "2026-11-02T12:00:00.000Z";
let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.db.close());

const key = (n: number) => new Uint8Array(32).fill(n);
const AUTO = [{ automatic: true as const }];

/** me and `peer` in an accepted DM, the peer listing two devices. */
function dm(peer: string, devices = [`${peer}-1`, `${peer}-2`]) {
  conversation(h, `d-${peer}`, "DIRECT", SELF);
  member(h, `d-${peer}`, SELF);
  member(h, `d-${peer}`, peer);
  h.setDevices(peer, devices);
}

describe("the grants owed are derived from the rows", () => {
  it("queues one grant per live device of an accepted DM peer, at the tier the table gives, once", async () => {
    await h.giveRoot(3);
    dm("bob");
    await h.dist.reconcile(AUTO);
    expect(h.mail().map(m => [m.kind, m.recipientDeviceId, m.profile])).toEqual([
      [MAIL_KIND_PROFILE_GRANT, "bob-1", { epoch: 3, tier: PROFILE_TIER_FULL, recorded_at: NOW }],
      [MAIL_KIND_PROFILE_GRANT, "bob-2", { epoch: 3, tier: PROFILE_TIER_FULL, recorded_at: NOW }],
    ]);
    // Derived, not remembered: running it again owes nothing new (one grant per device per epoch).
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(2);
    // And the bound is the record of what was granted, not the outbox's key: the outbox
    // prunes a settled row after a week, the record stays for the epoch.
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(0);
  });

  it("a holder's NEW device is sent the grant, and only that one", async () => {
    await h.giveRoot();
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    h.setDevices("bob", ["bob-1", "bob-new"]);
    await h.dist.reconcile(AUTO);
    expect(h.mail().map(m => m.recipientDeviceId)).toEqual(["bob-1", "bob-new"]);
  });

  it("a reconcile that finds nothing moved asks nobody for their devices: it runs after every message", async () => {
    await h.giveRoot();
    dm("bob");
    dm("cleo");
    await h.dist.reconcile(AUTO);
    const asked = h.devicesAsked.count;
    expect(asked).toBe(2);
    await h.dist.reconcile(AUTO);
    await h.dist.reconcile(AUTO);
    expect(h.devicesAsked.count).toBe(asked);
    // A holder's roster moved: everyone is looked at again, and only the new device is owed.
    h.setDevices("bob", ["bob-1", "bob-2", "bob-3"]);
    const before = h.mail().length;
    await h.dist.reconcile(AUTO);
    expect(h.devicesAsked.count).toBeGreaterThan(asked);
    expect(
      h
        .mail()
        .slice(before)
        .map(m => m.recipientDeviceId),
    ).toEqual(["bob-3"]);
    // A block changes the audience: the signature moves.
    block(h, SELF, "cleo");
    await h.dist.reconcile(AUTO);
    expect(h.rotations).toEqual([SELF]);
  });

  it("a pass that could not read a roster is not remembered: the next one runs in full", async () => {
    await h.giveRoot();
    dm("bob");
    const real = h.dist["deps"].directCrypto.devicesOf;
    h.dist["deps"].directCrypto.devicesOf = async () => {
      throw new Error("offline");
    };
    await h.dist.reconcile(AUTO);
    h.dist["deps"].directCrypto.devicesOf = real;
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(2);
  });

  it("a row never holds a key: the intent names the epoch and the tier and nothing else", async () => {
    await h.giveRoot();
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    const raw = h.db.raw.prepare(`SELECT payload FROM outbox`).get() as { payload: string };
    // `recorded_at` is the time of the grant record the row stands for: a time, not a key.
    expect(Object.keys(JSON.parse(raw.payload).profile).sort()).toEqual([
      "epoch",
      "recorded_at",
      "tier",
    ]);
    expect(raw.payload).not.toMatch(/key|root/i);
  });

  it("a group's co-member is NOT sent anything unasked: it waits for the owner's act in that group", async () => {
    await h.giveRoot();
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(0);
    // The owner opens the group: its act, so the presence rule allows it.
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }]);
    expect(h.mail().map(m => [m.recipientUserId, m.profile.tier])).toEqual([
      ["carol", PROFILE_TIER_FULL],
    ]);
  });

  it("a public group's co-member is given the CARD tier, never full", async () => {
    await h.giveRoot();
    conversation(h, "pub", "GROUP", SELF, { isPublic: true, cryptoModel: "archive" });
    member(h, "pub", SELF);
    member(h, "pub", "dave");
    h.setDevices("dave", ["dave-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "pub" }]);
    expect(h.mail().map(m => m.profile.tier)).toEqual([PROFILE_TIER_CARD]);
  });

  it("an account that asked the owner, a pending invitee and a stranger are sent nothing, even when their conversation is opened", async () => {
    await h.giveRoot();
    conversation(h, "req", "DIRECT", "erin", { status: "PENDING_ACCEPTANCE" });
    member(h, "req", "erin");
    member(h, "req", SELF, "PENDING");
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "frank", "PENDING");
    for (const u of ["erin", "frank", "stranger"]) h.setDevices(u, [`${u}-1`]);
    await h.dist.reconcile([
      { automatic: true },
      { automatic: false, conversationId: "req" },
      { automatic: false, conversationId: "g" },
    ]);
    expect(h.mail()).toHaveLength(0);
  });

  it("the account the owner ASKED is sent its grant by itself, even while incognito (the request was the act)", async () => {
    await h.giveRoot();
    h.incognito.value = true;
    conversation(h, "ask", "DIRECT", SELF, { status: "PENDING_ACCEPTANCE" });
    member(h, "ask", SELF);
    member(h, "ask", "gina", "PENDING");
    h.setDevices("gina", ["gina-1"]);
    await h.dist.reconcile(AUTO);
    expect(h.mail().map(m => m.recipientUserId)).toEqual(["gina"]);
  });

  it("presence rule: an owner who is incognito sends no unasked grant to an accepted DM peer", async () => {
    await h.giveRoot();
    h.incognito.value = true;
    dm("bob");
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(0);
    // Opening the conversation is the owner's act.
    await h.dist.reconcile([{ automatic: false, conversationId: "d-bob" }]);
    expect(h.mail()).toHaveLength(2);
  });

  it("a roster that cannot be verified is not 'no devices': nothing is recorded, the next run asks again", async () => {
    await h.giveRoot();
    dm("bob");
    const real = h.dist["deps"].directCrypto.devicesOf;
    h.dist["deps"].directCrypto.devicesOf = async () => {
      throw new Error("no verified roster for bob");
    };
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(0);
    h.dist["deps"].directCrypto.devicesOf = real;
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(2);
  });

  it("an account with no root on this device owes no grant (and invents none)", async () => {
    dm("bob");
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(0);
  });
});

describe("rotation: eager on a block, lazy on a departure", () => {
  it("blocking a holder takes the epoch back AT ONCE: marked dirty and one publish queued, once", async () => {
    await h.giveRoot(2);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    block(h, SELF, "bob");
    await h.dist.reconcile(AUTO);
    expect(h.rotations).toEqual([SELF]);
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(true);
    // The queued publish is pending now: the same finding does not queue a second.
    h.pendingPublish.value = true;
    await h.dist.reconcile(AUTO);
    expect(h.rotations).toEqual([SELF]);
  });

  it("the blocked account is not a holder of the NEW epoch; one that still shares a group is given the card", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    dm("hal", ["hal-1"]);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "bob");
    await h.dist.reconcile(AUTO);
    block(h, SELF, "bob");
    block(h, SELF, "hal");
    // The rotation lands (what ProfilePublisher does): epoch 2, older records gone.
    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.keys.deleteGrantsBelow(2, tx));
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }, ...AUTO]);
    // The epoch-1 grants still queued are replaced by the new epoch's, not left in front of them.
    const fresh = h.mail().filter(m => m.profile.epoch === 2);
    // bob shares the group still: card. hal shares nothing: no grant at all.
    expect(fresh.map(m => [m.recipientUserId, m.profile.epoch, m.profile.tier])).toEqual([
      ["bob", 2, PROFILE_TIER_CARD],
    ]);
  });

  it("a member leaving a group is LAZY: the epoch is marked dirty and nothing is published", async () => {
    await h.giveRoot(1);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }]);
    expect(h.mail()).toHaveLength(1);
    h.db.raw
      .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'carol'`)
      .run();
    await h.dist.reconcile(AUTO);
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(true);
    expect(h.rotations).toEqual([]);
  });

  it("a holder still in the audience, at the tier it was granted, costs no rotation", async () => {
    await h.giveRoot();
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    await h.dist.reconcile(AUTO);
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(false);
    expect(h.rotations).toEqual([]);
  });

  it("once the rotation has landed, the blocked holder of the OLD epoch is nobody's finding any more", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    block(h, SELF, "bob");
    await h.dist.reconcile(AUTO);
    expect(h.rotations).toEqual([SELF]);
    // The publish lands: epoch 2, the old records go, the new epoch has no grant to bob.
    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.keys.deleteGrantsBelow(2, tx));
    h.pendingPublish.value = false;
    await h.dist.reconcile(AUTO);
    expect(h.rotations).toEqual([SELF]);
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(false);
  });

  it("an own device removed: the epoch is taken back at once, queued once", async () => {
    await h.giveRoot(1);
    h.dist.onOwnDeviceRemoved();
    await h.settle();
    expect(h.rotations).toEqual([SELF]);
    expect((await h.keys.getOwnFresh(SELF))?.dirty).toBe(true);
  });
});

describe("receiving a grant, A9", () => {
  const grant = (over: Partial<ProfileGrant> = {}): ProfileGrant => ({
    ownerUserId: "bob",
    ownerDeviceId: "bob-1",
    recipientUserId: SELF,
    recipientDeviceId: SELF_DEVICE,
    tier: PROFILE_TIER_FULL,
    epoch: 2,
    key: key(9),
    versionHint: 4,
    ...over,
  });
  const receive = (
    g: ProfileGrant,
    as: { userId: string; deviceId: string } = { userId: "bob", deviceId: "bob-1" },
  ) =>
    h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_GRANT,
        bytes: encodeProfileGrant(g),
        session: as,
        tx,
      }),
    );

  it("stores the key and asks ProfileSync to read, after the commit", async () => {
    const out = await receive(grant());
    expect((await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL))?.epoch).toBe(2);
    expect(h.profileReads).toEqual([]);
    out.after();
    expect(h.profileReads).toEqual([{ ids: ["bob"], reason: "grant-stored" }]);
  });

  it("a grant that names another owner than the session's peer is refused and stores nothing", async () => {
    await receive(grant({ ownerUserId: "victim", ownerDeviceId: "victim-1" }));
    expect(await h.keys.getInboundFresh("victim", PROFILE_TIER_FULL)).toBeNull();
    // Nor does a contact grant under its own user id but ANOTHER device's name.
    await receive(grant({ ownerDeviceId: "bob-9" }));
    expect(await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL)).toBeNull();
  });

  it("a grant addressed to another device or account is refused", async () => {
    await receive(grant({ recipientDeviceId: "someone-elses" }));
    await receive(grant({ recipientUserId: "eve" }));
    expect(await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL)).toBeNull();
  });

  it("a replay, or a grant for an epoch not above the one held, is ignored: no downgrade", async () => {
    await receive(grant({ epoch: 5, key: key(5) }));
    await receive(grant({ epoch: 5, key: key(6) }));
    await receive(grant({ epoch: 3, key: key(7) }));
    const held = await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL);
    expect([held?.epoch, held?.key]).toEqual([5, key(5)]);
    await receive(grant({ epoch: 6, key: key(8) }));
    expect((await h.keys.getInboundFresh("bob", PROFILE_TIER_FULL))?.epoch).toBe(6);
  });

  it("a grant of this account's own profile is not a grant (the root comes in a bundle)", async () => {
    await receive(grant({ ownerUserId: SELF, ownerDeviceId: "sib" }), {
      userId: SELF,
      deviceId: "sib",
    });
    expect(await h.keys.getInboundFresh(SELF, PROFILE_TIER_FULL)).toBeNull();
  });

  it("an unreadable payload is a named refusal, not a thrown mail", async () => {
    await expect(
      h.db.runInTransaction(tx =>
        h.dist.receive({
          selfDeviceId: SELF_DEVICE,
          kind: MAIL_KIND_PROFILE_GRANT,
          bytes: new Uint8Array([1, 2, 3]),
          session: { userId: "bob", deviceId: "bob-1" },
          tx,
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("a grant that rode a sender-key distribution is judged the same way", async () => {
    const bytes = encodeProfileGrant(grant({ ownerUserId: "victim", ownerDeviceId: "victim-1" }));
    await h.db.runInTransaction(tx =>
      h.dist.receiveDistributedGrant(bytes, { userId: "bob", deviceId: "bob-1" }, tx, SELF_DEVICE),
    );
    expect(await h.keys.getInboundFresh("victim", PROFILE_TIER_FULL)).toBeNull();
    const ok = encodeProfileGrant(grant({ tier: PROFILE_TIER_CARD }));
    await h.db.runInTransaction(tx =>
      h.dist.receiveDistributedGrant(ok, { userId: "bob", deviceId: "bob-1" }, tx, SELF_DEVICE),
    );
    expect((await h.keys.getInboundFresh("bob", PROFILE_TIER_CARD))?.epoch).toBe(2);
  });
});

describe("the grant inside a sender-key distribution", () => {
  it("is built once per device and epoch for an account the table gives something, never for self or a stranger", async () => {
    const root = await h.giveRoot(4, 7);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    const offer = await h.dist.grantForTarget({ userId: "carol", deviceId: "carol-1" });
    expect(offer).not.toBeNull();
    const g = decodeProfileGrant(offer!.bytes);
    expect(g).toMatchObject({
      ownerUserId: SELF,
      ownerDeviceId: SELF_DEVICE,
      recipientUserId: "carol",
      recipientDeviceId: "carol-1",
      tier: PROFILE_TIER_FULL,
      epoch: 4,
      versionHint: 7,
    });
    expect(g.key).toEqual(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 4));
    // Offered, not given: until the send that carries it commits, nothing is recorded.
    expect(await h.dist.grantForTarget({ userId: "carol", deviceId: "carol-1" })).not.toBeNull();
    await h.db.runInTransaction(tx => h.dist.recordDistributedGrants([offer!.record], tx));
    // The device already holds it at this epoch: the next distribution carries none.
    expect(await h.dist.grantForTarget({ userId: "carol", deviceId: "carol-1" })).toBeNull();
    // Another device of the same account is its own grant.
    expect(await h.dist.grantForTarget({ userId: "carol", deviceId: "carol-2" })).not.toBeNull();
    expect(await h.dist.grantForTarget({ userId: SELF, deviceId: "dev-me-2" })).toBeNull();
    expect(await h.dist.grantForTarget({ userId: "stranger", deviceId: "s-1" })).toBeNull();
  });

  it("a public group's member is handed the card key, which is not the full key", async () => {
    const root = await h.giveRoot(1);
    conversation(h, "pub", "GROUP", SELF, { isPublic: true });
    member(h, "pub", SELF);
    member(h, "pub", "dave");
    const g = decodeProfileGrant(
      (await h.dist.grantForTarget({ userId: "dave", deviceId: "d-1" }))!.bytes,
    );
    expect(g.tier).toBe(PROFILE_TIER_CARD);
    expect(g.key).toEqual(deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 1));
    expect(g.key).not.toEqual(deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 1));
  });

  it("nothing is handed while this device holds no root", async () => {
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    expect(await h.dist.grantForTarget({ userId: "carol", deviceId: "carol-1" })).toBeNull();
  });
});

describe("wants, A18", () => {
  const want = (over: Partial<Parameters<typeof encodeProfileWant>[0]> = {}) =>
    encodeProfileWant({
      requesterUserId: "bob",
      requesterDeviceId: "bob-1",
      ownerUserId: SELF,
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: 0,
      ...over,
    });
  const receiveWant = (bytes: Uint8Array, as = { userId: "bob", deviceId: "bob-1" }) =>
    h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes,
        session: as,
        tx,
      }),
    );

  it("an accepted DM peer's want is answered by a reconcile; a repeat within the hour is not", async () => {
    await h.giveRoot(2);
    dm("bob", ["bob-1"]);
    const out = await receiveWant(want());
    out.after();
    await h.settle();
    expect(h.mail().map(m => [m.recipientDeviceId, m.profile.epoch])).toEqual([["bob-1", 2]]);
    // Asked again for the same epoch: one answer per (device, epoch, tier) — by the
    // record of what was granted, which outlives the outbox row (pruned after a week).
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    const again = await receiveWant(want());
    again.after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
  });

  it("a grant recorded more than an hour ago is answered again: the want proves it was lost", async () => {
    await h.giveRoot(2);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    h.db.raw.prepare(`UPDATE profile_grants_out SET sent_at = '2026-09-01T00:00:00.000Z'`).run();
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    (await receiveWant(want())).after();
    await h.settle();
    expect(h.mail()).toHaveLength(1);
  });

  it("a stranger's want gets no answer, and nothing about it is stored", async () => {
    await h.giveRoot();
    const out = await receiveWant(want({ requesterUserId: "stranger" }), {
      userId: "stranger",
      deviceId: "bob-1",
    });
    out.after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
    expect(h.db.raw.prepare(`SELECT COUNT(*) AS n FROM profile_grants_out`).get()).toEqual({
      n: 0,
    });
  });

  it("the answer is the tier the TABLE gives, not the one asked for", async () => {
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", SELF, { isPublic: true });
    member(h, "pub", SELF);
    member(h, "pub", "dave");
    // dave is a public group's co-member (no presence): his WANT is answered at once (`answersWant`), to the device that asked, with the CARD even though he asked for
    // full. It used to be left to the automatic pass, which grants co-members nothing: the want
    // went unanswered until the owner opened the group.
    // MUTATION (the answer left to the automatic pass): no mail.
    (
      await receiveWant(
        want({ requesterUserId: "dave", requesterDeviceId: "d-1", tierWanted: PROFILE_TIER_FULL }),
        {
          userId: "dave",
          deviceId: "d-1",
        },
      )
    ).after();
    await h.settle();
    expect(h.mail().map(m => [m.recipientDeviceId, m.profile.tier])).toEqual([
      ["d-1", PROFILE_TIER_CARD],
    ]);
  });

  it("an incognito owner does not answer a DM peer unasked", async () => {
    await h.giveRoot();
    h.incognito.value = true;
    dm("bob", ["bob-1"]);
    (await receiveWant(want())).after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
  });

  it("under Ghost Trail a re-granted co-member's want gets no second mail, even an hour on; a never-holder's gets none", async () => {
    await h.giveRoot(1);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    member(h, "g", "dave");
    h.setDevices("carol", ["carol-1"]);
    h.setDevices("dave", ["dave-1"]);
    // carol held epoch 1 (the owner opened the group while she was in it); dave joined later.
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }]);
    h.db.raw.prepare(`DELETE FROM profile_grants_out WHERE recipient_user_id = 'dave'`).run();
    h.incognito.value = true;
    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.dist.regrantNewEpoch(tx, { userId: SELF, epoch: 2 }));
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    const asCarol = { userId: "carol", deviceId: "carol-1" };
    const asDave = { userId: "dave", deviceId: "dave-1" };
    const carolWant = want({
      requesterUserId: "carol",
      requesterDeviceId: "carol-1",
      epochHeld: 1,
    });
    const daveWant = want({ requesterUserId: "dave", requesterDeviceId: "dave-1" });
    (await receiveWant(carolWant, asCarol)).after();
    (await receiveWant(daveWant, asDave)).after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
    // An hour and more on, a want is not a sample of when the ghost's phone runs.
    h.clock.ms += 2 * 60 * 60 * 1000;
    // MUTATION: `!ownerIncognito` dropped from `answersWant` — both are answered.
    (await receiveWant(carolWant, asCarol)).after();
    (await receiveWant(daveWant, asDave)).after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
  });

  it("a want whose requester is not the session's peer, or that asks about someone else, is refused", async () => {
    await h.giveRoot();
    dm("bob", ["bob-1"]);
    (await receiveWant(want({ requesterUserId: "victim" }))).after();
    (await receiveWant(want({ requesterDeviceId: "bob-7" }))).after();
    (await receiveWant(want({ ownerUserId: "other" }))).after();
    await h.settle();
    expect(h.mail()).toHaveLength(0);
  });

  it("a want from this account's OWN device is answered with the keys, whatever the presence", async () => {
    await h.giveRoot();
    h.incognito.value = true;
    const out = await receiveWant(want({ requesterUserId: SELF, requesterDeviceId: "dev-me-2" }), {
      userId: SELF,
      deviceId: "dev-me-2",
    });
    out.after();
    await h.settle();
    expect(h.mail().map(m => [m.kind, m.recipientUserId, m.recipientDeviceId])).toEqual([
      [MAIL_KIND_PROFILE_KEYS, SELF, "dev-me-2"],
    ]);
  });
});

describe("a key this device lacks: the want it sends", () => {
  it("goes once to each device of the owner per (owner, tier, epoch held)", async () => {
    h.setDevices("bob", ["bob-1", "bob-2"]);
    const missing = (heldEpoch: number, reason: "grant-missing" | "key-stale") =>
      h.dist.onKeyMissing({ ownerUserId: "bob", tier: PROFILE_TIER_CARD, heldEpoch, reason });
    missing(0, "grant-missing");
    await h.settle();
    expect(h.mail().map(m => [m.kind, m.recipientDeviceId, m.profile])).toEqual([
      [
        MAIL_KIND_PROFILE_WANT,
        "bob-1",
        { owner_user_id: "bob", tier: PROFILE_TIER_CARD, epoch_held: 0 },
      ],
      [
        MAIL_KIND_PROFILE_WANT,
        "bob-2",
        { owner_user_id: "bob", tier: PROFILE_TIER_CARD, epoch_held: 0 },
      ],
    ]);
    // Asked again after the outbox row is gone (pruned after a week): the record of
    // the want, not the outbox's key, is what keeps it to one.
    h.db.raw.prepare(`DELETE FROM outbox`).run();
    missing(0, "grant-missing");
    await h.settle();
    expect(h.mail()).toHaveLength(0);
    // A stale key is a new fact: a new want.
    missing(2, "key-stale");
    await h.settle();
    expect(h.mail()).toHaveLength(2);
  });

  it("an owner whose roster cannot be read is asked again next time: nothing is recorded", async () => {
    // No devices listed yet.
    h.dist.onKeyMissing({
      ownerUserId: "bob",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(h.mail()).toHaveLength(0);
    expect(await h.keys.wantedOutAt("bob", PROFILE_TIER_FULL, 0)).toBeNull();
  });
});

describe("This account's own root and its devices", () => {
  const rootMail = (
    over: { epoch?: number; version?: number; pairCode?: string; pairCodeSeq?: number } = {},
  ) =>
    encodeOwnRoot({
      root: { key: key(1), epoch: over.epoch ?? 3, version: over.version ?? 8 },
      pairCode: over.pairCode ?? "ABC234",
      pairCodeSeq: over.pairCodeSeq ?? 12,
    });
  const receiveKeys = (bytes: Uint8Array, as = { userId: SELF, deviceId: "dev-me-2" }) =>
    h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_KEYS,
        bytes,
        session: as,
        tx,
      }),
    );

  it("a root mail carries the root, its version and the pair code, and asks the keyring to be read", async () => {
    (await receiveKeys(rootMail())).after();
    const own = await h.keys.getOwnFresh(SELF);
    expect([own?.epoch, own?.version, own?.dirty]).toEqual([3, 8, false]);
    expect(own?.root).toEqual(key(1));
    expect(h.pairCodes).toEqual([{ code: "ABC234", seq: 12 }]);
    // The contacts' keys are NOT in the mail: the keyring read it unlocked brings them.
    expect(await h.keys.listInbound()).toEqual([]);
    expect(h.rootArrivals).toEqual(["root"]);
    // The reads it unlocked were asked for, after the commit.
    expect(h.profileReads.some(r => r.reason === "grant-stored" && r.ids.includes(SELF))).toBe(
      true,
    );
  });

  it("every pair-code outcome of a mail is logged by name", async () => {
    // MUTATION (the outcome unlogged): a dropped mail leaves no trace on the device.
    const info = jest.spyOn(logger, "info");
    await receiveKeys(rootMail({ pairCode: "P3Q4R5", pairCodeSeq: 14 }));
    await receiveKeys(rootMail({ pairCode: "", pairCodeSeq: 0 }));
    const lines = info.mock.calls.filter(c => c[0] === "profile.pair_code_mail").map(c => c[1]);
    expect(lines).toEqual([
      { outcome: "applied", seq: 14, held_seq: null, cleared: false },
      { outcome: "no-seq", seq: 0 },
    ]);
    info.mockRestore();
  });

  it("a pair-code mail without a root stores the code at its seq and no root", async () => {
    // MUTATION (a root mail required): a sibling with no root never hands its code on.
    (await receiveKeys(encodeOwnRoot({ root: null, pairCode: "P3Q4R5", pairCodeSeq: 14 }))).after();
    expect(await h.keys.getOwnFresh(SELF)).toBeNull();
    expect(h.rootArrivals).toEqual([]);
    expect(h.pairCodes).toEqual([{ code: "P3Q4R5", seq: 14 }]);
    // A clear at a seq is handed on as none; a mail that knows no seq says nothing of the code.
    await receiveKeys(encodeOwnRoot({ root: null, pairCode: "", pairCodeSeq: 15 }));
    await receiveKeys(rootMail({ pairCode: "", pairCodeSeq: 0 }));
    expect(h.pairCodes).toEqual([
      { code: "P3Q4R5", seq: 14 },
      { code: null, seq: 15 },
    ]);
  });

  it("a root already held at that epoch asks nothing of the keyring", async () => {
    await h.giveRoot(3, 8);
    (await receiveKeys(rootMail())).after();
    expect(h.rootArrivals).toEqual([]);
  });

  it("a root mail from any other account is refused whole", async () => {
    await receiveKeys(rootMail(), { userId: "bob", deviceId: "bob-1" });
    expect(await h.keys.getOwnFresh(SELF)).toBeNull();
    expect(await h.keys.listInbound()).toEqual([]);
    expect(h.pairCodes).toEqual([]);
  });

  it("a root is taken only at a higher epoch; an older one never replaces it", async () => {
    await h.giveRoot(5, 20);
    await receiveKeys(rootMail());
    const own = await h.keys.getOwnFresh(SELF);
    expect([own?.epoch, own?.version]).toEqual([5, 20]);
    expect(own?.root).not.toEqual(key(1));
  });

  it("a new root re-grants THIS device's holders of the older epoch, and their old records go", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }, ...AUTO]);
    const before = h.mail().length;
    await receiveKeys(rootMail({ epoch: 2 }));
    // A sibling rotated: the co-member only this device had granted is owed epoch 2 from it too.
    // MUTATION: `regrantNewEpoch` back to `deleteGrantsBelow` in `receiveKeys` — carol gets nothing.
    expect(
      h
        .mail()
        .slice(before)
        .filter(m => m.kind === MAIL_KIND_PROFILE_GRANT)
        .map(m => [m.recipientDeviceId, m.profile.epoch])
        .sort(),
    ).toEqual([
      ["bob-1", 2],
      ["carol-1", 2],
    ]);
    expect(
      h.db.raw.prepare(`SELECT epoch, COUNT(*) AS n FROM profile_grants_out GROUP BY epoch`).all(),
    ).toEqual([{ epoch: 2, n: 2 }]);
  });

  it("under Ghost Trail a new root re-grants every holder too, the co-member included", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }, ...AUTO]);
    h.incognito.value = true;
    const before = h.mail().length;
    await receiveKeys(rootMail({ epoch: 2 }));
    // MUTATION: `regrantNewEpoch` back to `deleteGrantsBelow` in `receiveKeys` — nobody hears of epoch 2.
    expect(
      h
        .mail()
        .slice(before)
        .filter(m => m.kind === MAIL_KIND_PROFILE_GRANT)
        .map(m => [m.recipientDeviceId, m.profile.epoch])
        .sort(),
    ).toEqual([
      ["bob-1", 2],
      ["carol-1", 2],
    ]);
    expect(
      h.db.raw.prepare(`SELECT epoch, COUNT(*) AS n FROM profile_grants_out GROUP BY epoch`).all(),
    ).toEqual([{ epoch: 2, n: 2 }]);
  });

  it("a root mail is ONE row per device however many contacts' keys this device holds, and carries no key of theirs", async () => {
    await h.giveRoot(1);
    await h.db.runInTransaction(async tx => {
      for (let i = 0; i < 45; i++) {
        await h.keys.storeInbound(
          { ownerUserId: `u${i}`, tier: PROFILE_TIER_FULL, epoch: 1, key: key(3) },
          "t",
          tx,
        );
      }
    });
    h.setDevices(SELF, ["dev-me-2", "dev-me-3"]);
    await h.dist.sendOwnKeysToAll("rotated");
    expect(h.mail().map(m => [m.kind, m.recipientDeviceId, m.profile])).toEqual([
      [MAIL_KIND_PROFILE_KEYS, "dev-me-2", {}],
      [MAIL_KIND_PROFILE_KEYS, "dev-me-3", {}],
    ]);
  });

  it("an accepted pair code is queued to every own device as a pair-code mail, root or not", async () => {
    // No root here (a recovery): the root's mail would be moot; the pair-code mail is owed.
    h.setDevices(SELF, ["dev-me-2", "dev-me-3"]);
    h.pairCode.value = { code: "ABC234", seq: 14 };
    await h.dist.sendPairCodeToAll();
    expect(h.mail().map(m => [m.kind, m.recipientDeviceId, m.profile])).toEqual([
      [MAIL_KIND_PROFILE_KEYS, "dev-me-2", { pair_code: true }],
      [MAIL_KIND_PROFILE_KEYS, "dev-me-3", { pair_code: true }],
    ]);
  });

  /** The outbox keys of the profile mail rows (account plane) to `deviceId`, in order. */
  const keysTo = (deviceId: string) =>
    (
      h.db.raw.prepare(`SELECT idempotency_key AS k FROM outbox ORDER BY rowid`).all() as Array<{
        k: string;
      }>
    )
      .map(r => r.k)
      .filter(k => k.startsWith(`profile.keys:${deviceId}:`));

  it("a burst of accepted codes within one second is one mail per seq, each keyed by the state it carries", async () => {
    // MUTATION (keyed by the second again): the outbox ignores the second and third rows of one
    // key, and the siblings never receive the code the server holds last.
    h.setDevices(SELF, ["dev-me-2"]);
    for (const seq of [32, 33, 34]) {
      h.pairCode.value = { code: `CODE${seq}`, seq };
      await h.dist.sendPairCodeToAll();
    }
    expect(keysTo("dev-me-2")).toEqual([
      "profile.keys:dev-me-2:pair-code-seq:32",
      "profile.keys:dev-me-2:pair-code-seq:33",
      "profile.keys:dev-me-2:pair-code-seq:34",
    ]);
    // The same state asked again is the same row.
    await h.dist.sendPairCodeToAll();
    expect(keysTo("dev-me-2")).toHaveLength(3);
  });

  it("no server state known here (seq 0) queues no pair-code mail, and says so", async () => {
    // MUTATION (queued at seq 0): a mail that says nothing of the code takes a mailbox slot.
    h.setDevices(SELF, ["dev-me-2"]);
    const info = jest.spyOn(logger, "info");
    await h.dist.sendPairCodeToAll();
    expect(keysTo("dev-me-2")).toEqual([]);
    expect(info).toHaveBeenCalledWith("profile.pair_code_mail_not_queued", {
      reason: "no-seq",
      deviceId: "dev-me-2",
    });
    info.mockRestore();
  });

  it("on the delivery plane a newer pair-code deposit replaces an older one still waiting, never a hand-over's root mail", async () => {
    h.relations.set(SELF, "delivery");
    h.setDevices(SELF, ["dev-me-2"]);
    await h.giveRoot(2);
    // A hand-over's root mail waiting for the same device.
    expect(
      await h.db.runInTransaction(async tx => {
        const handover = await h.dist.queueHandoverRoot("dev-me-2", tx);
        await handover?.groupsHanded(0, 0);
        return handover !== null;
      }),
    ).toBe(true);
    const handoverKeys = keysTo("dev-me-2");
    expect(handoverKeys.some(k => k.includes(":handover:"))).toBe(true);
    h.pairCode.value = { code: "AAAAAA", seq: 32 };
    await h.dist.sendPairCodeToAll();
    h.pairCode.value = { code: "BBBBBB", seq: 34 };
    await h.dist.sendPairCodeToAll();
    // MUTATION (no replacement): two pair-code deposits wait, the older one a dead code.
    const keys = keysTo("dev-me-2");
    expect(keys.filter(k => k.includes(":pair-code-seq:"))).toEqual([
      "profile.keys:dev-me-2:pair-code-seq:34",
    ]);
    // The hand-over's rows are untouched. MUTATION (any waiting `profile.keys:<device>:` row
    // taken, not one of the pair-code prefix with an older seq): the hand-over's row is replaced
    // by a pair-code mail.
    expect(keys.filter(k => k.includes(":handover:"))).toEqual(
      handoverKeys.filter(k => k.includes(":handover:")),
    );
    // The replaced row carries the newer code at its seq.
    const pairRow = h.db.raw
      .prepare(`SELECT payload FROM outbox WHERE idempotency_key = ?`)
      .get("profile.keys:dev-me-2:pair-code-seq:34") as { payload: string };
    const sealed = (JSON.parse(pairRow.payload).body as { self_sealed: string }).self_sealed;
    const bytes = Buffer.from(sealed.replace(/^own:/, ""), "base64");
    expect(decodeOwnRoot(new Uint8Array(bytes))).toMatchObject({
      pairCode: "BBBBBB",
      pairCodeSeq: 34,
    });
  });

  it("a grant that is stored queues the keyring write in the same transaction, once while one waits", async () => {
    await h.giveRoot(1);
    const grant = (n: number) =>
      encodeProfileGrant({
        ownerUserId: "bob",
        ownerDeviceId: "bob-1",
        recipientUserId: SELF,
        recipientDeviceId: SELF_DEVICE,
        tier: PROFILE_TIER_FULL,
        epoch: n,
        key: key(20 + n),
        versionHint: 1,
      });
    for (const n of [1, 2]) {
      await h.db.runInTransaction(tx =>
        h.dist.receive({
          selfDeviceId: SELF_DEVICE,
          kind: MAIL_KIND_PROFILE_GRANT,
          bytes: grant(n),
          session: { userId: "bob", deviceId: "bob-1" },
          tx,
        }),
      );
    }
    const rows = h.db.raw
      .prepare(`SELECT op, status FROM outbox WHERE op = 'keyring.publish'`)
      .all();
    expect(rows).toEqual([{ op: "keyring.publish", status: "PENDING" }]);
  });

  it("a publish that rotated clears older grant records and hands the keys on", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    await h.giveRoot(2);
    h.setDevices(SELF, ["dev-me-2"]);
    h.dist.onProfilePublished({ userId: SELF, epoch: 2, version: 5, rotated: true });
    await h.settle();
    const kinds = h.mail().map(m => `${m.kind}:${m.profile.epoch ?? "-"}`);
    expect(kinds).toContain(`${MAIL_KIND_PROFILE_KEYS}:-`);
    // bob is granted the NEW epoch afresh.
    expect(kinds).toContain(`${MAIL_KIND_PROFILE_GRANT}:2`);
  });

  it("restored from the seed alone (no root, no other device): profile-owner-key-lost, a new epoch above the server's", async () => {
    h.setDevices(SELF, []);
    const header = {
      format: 2,
      suite: 1,
      tier: 1,
      epoch: 4,
      version: 9,
      rosterVersion: 1,
      signerDeviceId: "old",
      nonce: new Uint8Array(24),
      ct: new Uint8Array(1040),
      sig: new Uint8Array(64),
    };
    const lost = await makeHarness({
      rpc: () => ({
        profiles: [
          {
            user_id: SELF,
            status: "ok",
            full_blob: Buffer.from(encodeProfileBlob(header)).toString("base64"),
          },
        ],
      }),
    });
    lost.setDevices(SELF, []);
    lost.dist.onKeyMissing({
      ownerUserId: SELF,
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await lost.settle();
    const own = await lost.keys.getOwnFresh(SELF);
    expect([own?.epoch, own?.version, own?.dirty]).toEqual([5, 9, false]);
    expect(lost.ownState).toEqual([PROFILE_OWNER_KEY_LOST]);
    expect(lost.emitted.map(e => e.topic)).toEqual([PROFILE_OWNER_KEY_LOST_EVENT]);
    lost.db.close();
  });

  it("with another device left, the root is ASKED for, not declared lost", async () => {
    h.setDevices(SELF, ["dev-me-2"]);
    h.dist.onKeyMissing({
      ownerUserId: SELF,
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(h.mail().map(m => [m.kind, m.recipientDeviceId, m.profile.owner_user_id])).toEqual([
      [MAIL_KIND_PROFILE_WANT, "dev-me-2", SELF],
    ]);
    expect(await h.keys.getOwnFresh(SELF)).toBeNull();
    expect(h.ownState).toEqual([]);
  });
});

describe("decoding what the service sends", () => {
  it("a root mail decodes to the same root, version and pair code", () => {
    const m = decodeOwnRoot(
      encodeOwnRoot({ root: { key: key(2), epoch: 1, version: 0 }, pairCode: "", pairCodeSeq: 0 }),
    );
    expect([m.root?.epoch, m.root?.version, m.pairCode, m.pairCodeSeq]).toEqual([1, 0, "", 0]);
  });
});

describe("a pass that finds every grant already recorded", () => {
  it("opens no transaction at the first pass of a launch", async () => {
    await h.giveRoot(3);
    dm("bob");
    dm("cara");
    await h.dist.reconcile(AUTO);
    expect(h.mail()).toHaveLength(4);
    // A cold start: the signature it compares with is in memory, so its first pass walks the
    // whole audience again.
    const cold = h.newDist();
    const txs = jest.spyOn(h.db.db, "runInTransaction");
    try {
      await cold.reconcile(AUTO);
      // MUTATION: a transaction per device whose only statement records nothing — four here;
      //   or the join prune and the older-epoch regrant opened whatever they find — two more.
      expect(txs).not.toHaveBeenCalled();
    } finally {
      txs.mockRestore();
    }
    expect(h.mail()).toHaveLength(4);
  });

  it("opens one for a device that has none, and grants it", async () => {
    await h.giveRoot(3);
    dm("bob");
    await h.dist.reconcile(AUTO);
    h.setDevices("bob", ["bob-1", "bob-2", "bob-3"]);
    const cold = h.newDist();
    const txs = jest.spyOn(h.db.db, "runInTransaction");
    try {
      await cold.reconcile(AUTO);
      expect(txs).toHaveBeenCalledTimes(1);
    } finally {
      txs.mockRestore();
    }
    expect(h.mail().map(m => m.recipientDeviceId)).toEqual(["bob-1", "bob-2", "bob-3"]);
  });

  it("prunes the admins of a join request that ended, and only then", async () => {
    await h.giveRoot(3);
    conversation(h, "g-ended", "GROUP", "owner");
    await h.db.runInTransaction(tx => h.keys.replaceJoinAdmins("g-ended", ["boss"], tx));
    // No pending request of this account in that group: the admins held are stale.
    expect(await h.keys.joinAdminsStale(SELF)).toBe(true);
    await h.dist.reconcile(AUTO);
    // MUTATION: the stale check answering "nothing to prune" — the ended request's admins stay.
    expect(await h.keys.listJoinAdmins(["g-ended"])).toEqual([]);
    expect(await h.keys.joinAdminsStale(SELF)).toBe(false);
  });
});
