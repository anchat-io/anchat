/**
 * Who hears of a new epoch and of a publish, on the laned LocalDb
 * with the real repositories.
 *
 *   A2  a rotation re-grants every device that held the old epoch and is still in the audience
 *       — a private group's co-member too, Ghost Trail or not — in the landing's transaction,
 *       before the old records go; one that left gets nothing.
 *   A2b a publish tells every device the presence rule mails unasked, not only the ones THIS
 *       device granted (a contact granted by a sibling heard nothing of this device's edit).
 *   A3  "this account's roster lost a device → rotate" is one rule, wired to the review that
 *       records the head (review-own-roster.test.ts holds the emit), not to `device.revoke`.
 *   A8  turning Ghost Trail off asks for a reconcile after its commit.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAIL_KIND_PROFILE_CHANGED, MAIL_KIND_PROFILE_GRANT } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { UserRepository } from "@/data/repositories/UserRepositories";
import {
  PROFILE_INCOGNITO_CHANGED,
  toggleIncognito,
  toggleScreenshotBlock,
} from "@/core/use-cases/settings";
import {
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { makeLanedTestDb } from "../helpers/localDb";

beforeAll(() => runRngHealthCheck());

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.db.close());

const AUTO = [{ automatic: true as const }];

function dm(peer: string, devices: string[]) {
  conversation(h, `d-${peer}`, "DIRECT", SELF);
  member(h, `d-${peer}`, SELF);
  member(h, `d-${peer}`, peer);
  h.setDevices(peer, devices);
}

const grantsAt = (epoch: number) =>
  h
    .mail()
    .filter(m => m.kind === MAIL_KIND_PROFILE_GRANT && m.profile.epoch === epoch)
    .map(m => [m.recipientDeviceId, m.profile.tier]);

describe("a rotation re-grants the old epoch's holders still in the audience", () => {
  it.each([
    ["Ghost Trail off", false],
    ["Ghost Trail on", true],
  ])(
    "%s: a private group's co-member, a DM peer and a blocked co-member (card) are granted the new epoch; one who left is not",
    async (_label, ghost) => {
      await h.giveRoot(1);
      dm("bob", ["bob-1"]);
      conversation(h, "g", "GROUP", SELF);
      member(h, "g", SELF);
      member(h, "g", "carol");
      member(h, "g", "dave");
      member(h, "g", "erin");
      h.setDevices("carol", ["carol-1"]);
      h.setDevices("dave", ["dave-1"]);
      h.setDevices("erin", ["erin-1"]);
      // The owner opened the group: its co-members were handed the key (an act of this side).
      await h.dist.reconcile([{ automatic: false, conversationId: "g" }, ...AUTO]);
      expect(
        grantsAt(1)
          .map(g => g[0])
          .sort(),
      ).toEqual(["bob-1", "carol-1", "dave-1", "erin-1"]);
      h.incognito.value = ghost;
      // dave is blocked (still a co-member: card), erin left the group.
      block(h, SELF, "dave");
      h.db.raw
        .prepare(`UPDATE conversation_participants SET left_at = 't' WHERE user_id = 'erin'`)
        .run();

      // The rotation lands (what ProfilePublisher.landed does, in one transaction).
      await h.giveRoot(2);
      await h.db.runInTransaction(tx => h.dist.regrantNewEpoch(tx, { userId: SELF, epoch: 2 }));

      // MUTATION: `regrantNewEpoch` reduced to deleting the old records — carol is never told.
      // MUTATION: `if (!entry) continue` dropped — erin, who left, is mailed the new key.
      expect(grantsAt(2).sort()).toEqual([
        ["bob-1", PROFILE_TIER_FULL],
        ["carol-1", PROFILE_TIER_FULL],
        ["dave-1", PROFILE_TIER_CARD],
      ]);
      // The old records went in the same transaction; the new ones say who holds epoch 2.
      expect((await h.keys.listGrantedOut(1)).length).toBe(0);
      expect((await h.keys.listGrantedOut(2)).map(g => g.recipientDeviceId).sort()).toEqual([
        "bob-1",
        "carol-1",
        "dave-1",
      ]);
      expect(h.dbCallsInsideTx).toEqual([]);
    },
  );

  it("a device recorded at both tiers is re-granted once, at the tier the audience gives it now", async () => {
    // A contact admitted to a public group by this account holds two records:
    // the full key it was granted as a contact, and the card that rode the
    // group's archive key at its admission.
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    await h.db.runInTransaction(tx =>
      h.keys.recordGrantedOut(
        { epoch: 1, recipientUserId: "bob", recipientDeviceId: "bob-1", tier: PROFILE_TIER_CARD },
        "t",
        tx,
      ),
    );
    expect((await h.keys.listGrantedOut(1)).map(g => g.tier).sort()).toEqual([
      PROFILE_TIER_FULL,
      PROFILE_TIER_CARD,
    ]);

    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.dist.regrantNewEpoch(tx, { userId: SELF, epoch: 2 }));
    // One grant for the device, at the tier a contact is given: never one per record.
    expect(grantsAt(2)).toEqual([["bob-1", PROFILE_TIER_FULL]]);
    expect(await h.keys.listGrantedOut(1)).toEqual([]);
    expect((await h.keys.listGrantedOut(2)).map(g => [g.recipientDeviceId, g.tier])).toEqual([
      ["bob-1", PROFILE_TIER_FULL],
    ]);
  });

  it("a device recorded at both tiers is told of an edit once", async () => {
    await h.giveRoot(1, 1);
    dm("bob", ["bob-1"]);
    await h.dist.reconcile(AUTO);
    await h.db.runInTransaction(tx =>
      h.keys.recordGrantedOut(
        { epoch: 1, recipientUserId: "bob", recipientDeviceId: "bob-1", tier: PROFILE_TIER_CARD },
        "t",
        tx,
      ),
    );
    await h.db.runInTransaction(tx =>
      h.dist.queueChangeNotices(tx, { userId: SELF, epoch: 1, version: 2 }),
    );
    expect(
      h
        .mail()
        .filter(m => m.kind === MAIL_KIND_PROFILE_CHANGED)
        .map(m => m.recipientDeviceId),
    ).toEqual(["bob-1"]);
  });

  it("this account's own devices are not re-granted here (they get the root by mail)", async () => {
    await h.giveRoot(1);
    await h.db.runInTransaction(tx =>
      h.keys.recordGrantedOut(
        { epoch: 1, recipientUserId: SELF, recipientDeviceId: "dev-me-2", tier: PROFILE_TIER_FULL },
        "t",
        tx,
      ),
    );
    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.dist.regrantNewEpoch(tx, { userId: SELF, epoch: 2 }));
    expect(grantsAt(2)).toEqual([]);
  });
});

describe("A2 under Ghost Trail: every earlier holder is re-granted at once", () => {
  it("while incognito a friend and a co-member are both re-granted, and no older record stays", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1"]);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile([{ automatic: true }, { automatic: false, conversationId: "g" }]);
    h.incognito.value = true;
    await h.giveRoot(2);
    await h.db.runInTransaction(tx => h.dist.regrantNewEpoch(tx, { userId: SELF, epoch: 2 }));
    // MUTATION: the friend filter restored — carol, a co-member, is mailed nothing.
    expect(grantsAt(2).sort()).toEqual([
      ["bob-1", PROFILE_TIER_FULL],
      ["carol-1", PROFILE_TIER_FULL],
    ]);
    expect(await h.keys.listGrantedOut(1)).toEqual([]);
    expect((await h.keys.listGrantedOut(2)).map(g => g.recipientDeviceId).sort()).toEqual([
      "bob-1",
      "carol-1",
    ]);
  });

  it("records of an older epoch an earlier build kept back are re-granted by one reconcile, Ghost Trail still on", async () => {
    await h.giveRoot(1);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }]);
    h.incognito.value = true;
    // The rotation landed on a build that kept carol's epoch-1 record as "owed".
    await h.giveRoot(2);
    expect((await h.keys.listGrantedOut(1)).map(g => g.recipientDeviceId)).toEqual(["carol-1"]);
    expect(grantsAt(2)).toEqual([]);
    await h.dist.reconcile(AUTO);
    // MUTATION: the reconcile's `regrantNewEpoch` dropped — carol waits for an act in the group.
    expect(grantsAt(2)).toEqual([["carol-1", PROFILE_TIER_FULL]]);
    expect(await h.keys.listGrantedOut(1)).toEqual([]);
  });
});

describe("A2b: a publish tells every device the presence rule mails unasked", () => {
  it("a DM peer this device never granted (a sibling did) is a target; a co-member is not; Ghost Trail keeps the friends", async () => {
    await h.giveRoot(1);
    dm("bob", ["bob-1", "bob-2"]);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "carol");
    h.setDevices("carol", ["carol-1"]);
    const targets = await h.dist.changeNoticeTargets(SELF);
    expect(targets.map(t => t.deviceId).sort()).toEqual(["bob-1", "bob-2"]);
    // By design: a ghost still tells its friends the profile moved.
    h.incognito.value = true;
    expect((await h.dist.changeNoticeTargets(SELF)).map(t => t.deviceId).sort()).toEqual([
      "bob-1",
      "bob-2",
    ]);
  });

  it("queued in the landing's transaction beside the holders, judged again there", async () => {
    await h.giveRoot(1, 1);
    dm("bob", ["bob-1", "bob-2"]);
    // No grant of this device's at epoch 1: bob was granted by a sibling.
    expect(await h.keys.listGrantedOut(1)).toEqual([]);
    const unasked = await h.dist.changeNoticeTargets(SELF);
    await h.db.runInTransaction(tx =>
      h.dist.queueChangeNotices(tx, { userId: SELF, epoch: 1, version: 2 }, unasked),
    );
    // MUTATION: the `unasked` loop dropped from `queueChangeNotices` — no notice, and the
    // contact a sibling granted keeps the old name.
    expect(
      h
        .mail()
        .filter(m => m.kind === MAIL_KIND_PROFILE_CHANGED)
        .map(m => m.recipientDeviceId)
        .sort(),
    ).toEqual(["bob-1", "bob-2"]);
  });

  it("a target blocked between the read and the landing gets nothing", async () => {
    await h.giveRoot(1, 1);
    dm("bob", ["bob-1"]);
    const unasked = await h.dist.changeNoticeTargets(SELF);
    block(h, SELF, "bob");
    await h.db.runInTransaction(tx =>
      h.dist.queueChangeNotices(tx, { userId: SELF, epoch: 1, version: 2 }, unasked),
    );
    expect(h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_CHANGED)).toEqual([]);
  });
});

const ROOT = readFileSync(
  join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
  "utf8",
);

describe("one rule, wherever the roster change is recorded", () => {
  it("the profile epoch is taken back on OWN_ROSTER_LOST_DEVICE, and no longer on the op this device sent", () => {
    // MUTATION: the subscription removed — a sibling of a Forgotten device never rotates.
    expect(ROOT).toMatch(
      /emitter\.on\(OWN_ROSTER_LOST_DEVICE, \(\) => profileDistribution\.onOwnDeviceRemoved\(\)\)/,
    );
    expect(ROOT).not.toMatch(/op === "device\.revoke"\) profileDistribution/);
  });
});

describe("Ghost Trail turned off asks for a reconcile after its commit", () => {
  it("the toggle says so only when the flag changed, and only for Ghost Trail", async () => {
    const db = await makeLanedTestDb();
    try {
      db.raw
        .prepare(
          `INSERT INTO users (user_id, username, is_active, status, created_at, updated_at, ghost_trail_enabled)
           VALUES ('me', 'me', 1, 'OFFLINE', 't', 't', 1)`,
        )
        .run();
      const deps = {
        db: db.db,
        userRepo: new UserRepository(db as never),
        outbox: new OutboxRepository(db as never, "me"),
      };
      const said = () => db.emitted.filter(e => e.topic === PROFILE_INCOGNITO_CHANGED).length;
      await toggleIncognito({ userId: "me", enabled: false }, deps);
      // MUTATION: the emit removed from `toggleProfileFlag` — nothing asks the reconcile, and the
      // grants Ghost Trail held back (a DM peer's) wait for an unrelated relation change.
      expect(said()).toBe(1);
      await toggleIncognito({ userId: "me", enabled: false }, deps);
      expect(said()).toBe(1);
      await toggleScreenshotBlock({ userId: "me", enabled: true }, deps);
      expect(said()).toBe(1);
      await toggleIncognito({ userId: "me", enabled: true }, deps);
      expect(said()).toBe(2);
    } finally {
      await db.close();
    }
  });

  it("the composition root subscribes the reconcile to it", () => {
    expect(ROOT).toMatch(
      /emitter\.on\(PROFILE_INCOGNITO_CHANGED, \(\) =>\s*profileDistribution\.requestReconcile\("incognito-changed"\),?\s*\)/,
    );
  });
});
