/**
 * A pending join request relates the requester to the group's owner and admins, and to nobody
 * else, for exactly as long as it is pending.
 *
 * The requester is given no row of the group it asks, so no shared-conversation fact reaches the
 * people who decide on it. Its device still has to read their rosters and device keys, seal its
 * card to their devices and verify the device of theirs that asks for the card: without a
 * relation each of those is "no relation, nothing asked", and the admins see a request from
 * nobody, with no name and no picture, until they approve it.
 *
 * The specs of the audience and of the distribution answered the relation from a script
 * ("account" for everyone), so the decider itself was never asked about a requester. Here it is
 * the real one, over real SQLite: alone, under the key reads, and under the real distribution.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import {
  bindPlaneOf,
  readRelationOf,
  relatedUserSql,
  relationOf,
  wantRelationOf,
} from "@/infrastructure/delivery/planeOf";
import {
  prekeyBundleByRelation,
  rosterRefreshByRelation,
  servedSignedPrekeyByRelation,
} from "@/infrastructure/delivery/keysByRelation";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF,
  SELF_DEVICE,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

const GROUP = "pub";
const OWNER = "owner1";
const ADMIN = "admin2";
const MEMBER = "plain-member";

beforeAll(() => {
  runRngHealthCheck();
  jest.spyOn(console, "log").mockImplementation(() => {});
});

let h: Harness;
let unbind: () => void;
beforeEach(async () => {
  h = await makeHarness({ relationOf, wantRelationOf });
  unbind = bindPlaneOf({ selfUserId: SELF, db: h.db, closing: () => false });
});
afterEach(async () => {
  unbind();
  await h.db.close();
});

/** The group as a requester's device holds it: the row discovery gave it, and no member of it. */
const discovered = (conv = GROUP) => conversation(h, conv, "GROUP", OWNER, { isPublic: true });

/** This account's own PENDING join request, as the join screen writes it. */
function myJoinRequest(conv = GROUP) {
  member(h, conv, SELF, "PENDING");
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET requested_by = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(SELF, conv, SELF);
}

/** The server's answer to the request (or to a later read of the list) names these admins. */
const named = (admins: string[], conv = GROUP) =>
  h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob-1", conversation_id: conv }, ack: { admin_user_ids: admins } },
      tx,
    ),
  );

async function pendingRequest(admins: string[] = [OWNER, ADMIN]) {
  discovered();
  myJoinRequest();
  await named(admins);
}

const myRow = (set: string) =>
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET ${set} WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(GROUP, SELF);

const both = async (userId: string) => [await relationOf(userId), await readRelationOf(userId)];

describe("the relation a pending join request gives", () => {
  it("the owner and admins the server named are reached and read on the account plane", async () => {
    await pendingRequest();
    // MUTATION: the asked-admin term left out of the decider — both answer `none`, and the
    //   admins see a request from nobody.
    expect(await both(OWNER)).toEqual(["account", "account"]);
    expect(await both(ADMIN)).toEqual(["account", "account"]);
  });

  it("nobody else in the group is related: a member the server did not name is a stranger", async () => {
    await pendingRequest();
    expect(await both(MEMBER)).toEqual(["none", "none"]);
  });

  it("before the server's answer there is no relation: the list is the server's, never a guess", async () => {
    discovered();
    myJoinRequest();
    // The group's creator is on the row discovery gave; that alone names nobody.
    expect(await both(OWNER)).toEqual(["none", "none"]);
  });

  it("a list with no request of this account behind it relates nobody", async () => {
    discovered();
    await named([OWNER]);
    expect(await both(OWNER)).toEqual(["none", "none"]);
  });

  it("an invitation is not a request: a pending row somebody else asked for relates nobody", async () => {
    discovered();
    member(h, GROUP, SELF, "PENDING");
    await named([OWNER]);
    // MUTATION: `requested_by = user_id` dropped — an invitee reads the keys of a group's
    //   admins before it accepted anything.
    expect(await both(OWNER)).toEqual(["none", "none"]);
  });

  it("another account's pending request in the same group gives this one nothing", async () => {
    discovered();
    await named([OWNER]);
    member(h, GROUP, "someone-else", "PENDING");
    h.db.raw
      .prepare(`UPDATE conversation_participants SET requested_by = user_id WHERE user_id = ?`)
      .run("someone-else");
    // MUTATION: the request not tied to this account — any requester's row opens the list.
    expect(await both(OWNER)).toEqual(["none", "none"]);
  });

  it("an admin who is also a contact stays a contact: reached through its door", async () => {
    await pendingRequest();
    h.db.raw
      .prepare(
        `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
         VALUES (?, 'dm-owner', 1, 'active', 0)`,
      )
      .run(OWNER);
    expect(await both(OWNER)).toEqual(["delivery", "delivery"]);
  });

  it("a friend request beside the join request: the request alone already relates the two", async () => {
    // Seen on devices: the admins saw nobody on the request until the requester and an admin
    // also exchanged a friend request, and then the name and picture came at once. The join
    // request must relate them by itself; a friend request only changes the road.
    await pendingRequest();
    expect(await both(OWNER)).toEqual(["account", "account"]);
    const contact = h.db.raw.prepare(
      `INSERT INTO contacts (peer_user_id, conversation_id, generation, state, updated_ms)
       VALUES (?, ?, 1, ?, 0)`,
    );
    // The admin asked the requester: a contact, reached and read through its door.
    contact.run(OWNER, "dm-owner", "requested_in");
    expect(await both(OWNER)).toEqual(["delivery", "delivery"]);
    // The requester asked the admin, unanswered: mail goes by the door the request went
    // through, and the keys, which no such door serves, are read as the join request allows.
    contact.run(ADMIN, "dm-admin", "requested_out");
    expect(await both(ADMIN)).toEqual(["delivery", "account"]);
  });

  it("is read through the transaction it is asked under", async () => {
    discovered();
    myJoinRequest();
    await h.db.runInTransaction(async tx => {
      await settleJoinRequestAdmins(
        h.keys,
        { row: { outbox_id: "ob-1", conversation_id: GROUP }, ack: { admin_user_ids: [OWNER] } },
        tx,
      );
      // The answer is settled in this very transaction; the pass it wakes must see it.
      expect(await relationOf(OWNER, tx)).toBe("account");
    });
  });
});

describe("it ends with the request, with no step of its own", () => {
  it.each([
    ["rejected, or the requester banned", `acceptance_status = 'DECLINED', left_at = 't2'`],
    ["withdrawn", `left_at = 't2'`],
    // Approved, the group's members arrive as rows of their own; the list alone is nothing.
    ["approved", `acceptance_status = 'ACCEPTED'`],
  ])("%s: the admins are strangers again, the list still on disk", async (_name, set) => {
    await pendingRequest();
    myRow(set);
    // MUTATION: the pending-request terms dropped — the admins of an answered request stay
    //   related until something prunes the list.
    expect(await both(OWNER)).toEqual(["none", "none"]);
    expect(await both(ADMIN)).toEqual(["none", "none"]);
  });

  it("the group erased from this device: no relation", async () => {
    await pendingRequest();
    h.db.raw
      .prepare(`UPDATE conversations SET deleted_at = 't2' WHERE conversation_id = ?`)
      .run(GROUP);
    expect(await both(OWNER)).toEqual(["none", "none"]);
  });

  it("an admin the next read of the list no longer names is a stranger at once", async () => {
    await pendingRequest([OWNER, ADMIN]);
    await named([OWNER]);
    expect(await both(ADMIN)).toEqual(["none", "none"]);
    expect(await both(OWNER)).toEqual(["account", "account"]);
  });

  it("approved for real: the admins are related as the members they are, nothing else changes", async () => {
    await pendingRequest([OWNER]);
    myRow(`acceptance_status = 'ACCEPTED'`);
    h.db.raw
      .prepare(`UPDATE conversations SET crypto_model = 'archive' WHERE conversation_id = ?`)
      .run(GROUP);
    member(h, GROUP, OWNER);
    member(h, GROUP, MEMBER);
    expect(await both(OWNER)).toEqual(["account", "account"]);
    expect(await both(MEMBER)).toEqual(["account", "account"]);
  });
});

describe("what the relation opens: the keys the card is sealed with", () => {
  const verdict = { anchor: "matched", roster: "unchanged", rosterVersion: 1 } as const;
  function roads() {
    const taken: string[] = [];
    const roster = rosterRefreshByRelation({
      selfUserId: SELF,
      readRelationOf,
      account: async id => (taken.push(`account:roster:${id}`), verdict),
      door: async id => (taken.push(`door:roster:${id}`), verdict),
    });
    const bundle = prekeyBundleByRelation({
      selfUserId: SELF,
      readRelationOf,
      account: async id => (
        taken.push(`account:bundle:${id}`),
        { ok: false, reason: "unreadable" }
      ),
      door: async id => (taken.push(`door:bundle:${id}`), { ok: false, reason: "unreadable" }),
    });
    const served = servedSignedPrekeyByRelation({
      selfUserId: SELF,
      readRelationOf,
      account: async id => (taken.push(`account:spk:${id}`), { kind: "expired" }),
      door: async id => (taken.push(`door:spk:${id}`), { kind: "expired" }),
    });
    return { taken, roster, bundle, served };
  }

  it("an asked admin's roster, bundle and served prekey are read from the server", async () => {
    await pendingRequest();
    const r = roads();
    // The roster read is also what verifies the admin device that asks for the card: a want
    // from it waits on this very read.
    await r.roster(OWNER);
    await r.bundle(OWNER, "o-1", "msg");
    await r.served(OWNER, "o-1");
    expect(r.taken).toEqual([
      `account:roster:${OWNER}`,
      `account:bundle:${OWNER}`,
      `account:spk:${OWNER}`,
    ]);
  });

  it("a plain member's keys are not asked for, anywhere", async () => {
    await pendingRequest();
    const r = roads();
    await expect(r.roster(MEMBER)).rejects.toMatchObject({
      name: new NoSharedConversationError(MEMBER, "no-relation").name,
      reason: "no-relation",
    });
    await expect(r.bundle(MEMBER, "m-1", "msg")).rejects.toBeInstanceOf(NoSharedConversationError);
    expect(r.taken).toEqual([]);
  });

  it("an answered request: an admin's keys are not asked for any more", async () => {
    await pendingRequest();
    myRow(`acceptance_status = 'DECLINED', left_at = 't2'`);
    const r = roads();
    await expect(r.roster(OWNER)).rejects.toBeInstanceOf(NoSharedConversationError);
    expect(r.taken).toEqual([]);
  });
});

describe("the requester's card reaches the admins while the request is pending", () => {
  const AUTO = [{ automatic: true as const }];
  const grants = () =>
    // Queued a few at a time (`JOIN_ADMIN_GRANTS_AT_ONCE`): their order is no fact.
    h
      .mail()
      .map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier])
      .sort((a, b) => `${a[0]}/${a[1]}`.localeCompare(`${b[0]}/${b[1]}`));
  const devices = () => {
    h.setDevices(OWNER, ["o-1"]);
    h.setDevices(ADMIN, ["a-1", "a-2"]);
    h.setDevices(MEMBER, ["m-1"]);
  };
  const wantFrom = async (userId: string, deviceId: string) => {
    const bytes = encodeProfileWant({
      requesterUserId: userId,
      requesterDeviceId: deviceId,
      ownerUserId: SELF,
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: 0,
    });
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes,
        session: { userId, deviceId },
        tx,
      }),
    );
    out.after();
    await h.settle();
  };

  it("at the request, unasked: a card to every device of the owner and the admins, and no other", async () => {
    await h.giveRoot(1);
    await pendingRequest();
    devices();
    await h.dist.reconcile(AUTO);
    // MUTATION: the asked admins unrelated in the decider — nothing is queued, to anyone.
    expect(grants()).toEqual([
      [ADMIN, "a-1", PROFILE_TIER_CARD],
      [ADMIN, "a-2", PROFILE_TIER_CARD],
      [OWNER, "o-1", PROFILE_TIER_CARD],
    ]);
  });

  it("an admin device that asks is answered with the card", async () => {
    await h.giveRoot(1);
    await pendingRequest([OWNER]);
    devices();
    await wantFrom(OWNER, "o-1");
    expect(grants()).toEqual([[OWNER, "o-1", PROFILE_TIER_CARD]]);
  });

  it("a plain member that asks gets nothing", async () => {
    await h.giveRoot(1);
    await pendingRequest([OWNER]);
    devices();
    // Its want makes the requester read the list again; the server still does not name it.
    await wantFrom(MEMBER, "m-1");
    expect(grants()).toEqual([]);
  });

  it("once the request is answered nothing goes to the admins it asked", async () => {
    await h.giveRoot(1);
    await pendingRequest();
    devices();
    myRow(`acceptance_status = 'DECLINED', left_at = 't2'`);
    await h.dist.reconcile(AUTO);
    await wantFrom(OWNER, "o-1");
    expect(grants()).toEqual([]);
  });
});

describe("the requester still reads nothing of the people it asked", () => {
  it("the sweep that picks profiles to ask for does not pick an asked admin", async () => {
    await pendingRequest();
    const stub = h.db.raw.prepare(
      `INSERT INTO users (user_id, is_active, status, created_at, updated_at) VALUES (?, 1, 'OFFLINE', 't', 't')`,
    );
    stub.run(OWNER);
    const picked = h.db.raw
      .prepare(`SELECT u.user_id AS user_id FROM users u WHERE ${relatedUserSql("u.user_id")}`)
      .all() as Array<{ user_id: string }>;
    // MUTATION: the asked admins added to the sweep — the requester asks for the profile of
    //   each admin, which it is given no key to until it is let in.
    expect(picked.map(r => r.user_id)).not.toContain(OWNER);
  });
});
