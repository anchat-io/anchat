/**
 * An admin PROMOTED AFTER a join request.
 *
 * The requester shows itself to the admins the server named when it asked (`profile_join_admins`). An
 * account promoted later is not on that list, so it cannot be told apart from any member by the list
 * alone. It asks like any member without the profile (a `profile.want`); the requester then reads the
 * request's CURRENT admins from the server (`join-request.admins`, readable only for its own pending
 * request), keeps them, and answers — with the tier the group's flag gives — only if the wanter is on
 * the list now. A member who is not an admin is ignored exactly like any want outside the audience; a
 * read that fails answers nothing and a later want asks again.
 *
 * Two halves, one spec: the ADMIN's device asks (ProfileSync → onKeyMissing → a want to the requester,
 * for a row that is a PENDING requester), the REQUESTER's device decides.
 */
import { relationsBy } from "../helpers/profileFixture";
import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { RpcError } from "@/infrastructure/sync/types";
import {
  SELF_DEVICE,
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { contentOf, makeOwner, publishAs } from "../helpers/profileFixture";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

/** What `join-request.admins` answers next: a list, or the error to throw. */
let admins: string[] | RpcError;
let calls: Array<{ op: string; payload: unknown }>;
let h: Harness;

beforeEach(async () => {
  admins = ["owner1"];
  calls = [];
  h = await makeHarness({
    rpc: (op, payload) => {
      calls.push({ op, payload });
      if (op === "join-request.admins") {
        if (admins instanceof RpcError) throw admins;
        return { admin_user_ids: admins };
      }
      return { profiles: [] };
    },
  });
});
afterEach(() => h.db.close());

const grants = () => h.mail().map(m => [m.recipientUserId, m.recipientDeviceId, m.profile.tier]);
const adminRows = () =>
  (
    h.db.raw
      .prepare(`SELECT admin_user_id FROM profile_join_admins ORDER BY admin_user_id`)
      .all() as Array<{ admin_user_id: string }>
  ).map(r => r.admin_user_id);
const rereads = () => calls.filter(c => c.op === "join-request.admins");

/** This account's own PENDING join request in `conv`, as `useJoinRequest` writes it. */
function myJoinRequest(conv: string) {
  member(h, conv, SELF, "PENDING");
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET requested_by = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(SELF, conv, SELF);
}
const ack = (conv: string, ids: string[]) =>
  h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob-1", conversation_id: conv }, ack: { admin_user_ids: ids } },
      tx,
    ),
  );

/** `wanter`'s device asks THIS account (the requester) for its profile, and the commit's `after` runs. */
async function want(wanter: string, device: string, tier: 1 | 2 = PROFILE_TIER_FULL) {
  const result = await h.db.runInTransaction(tx =>
    h.dist.receive({
      selfDeviceId: SELF_DEVICE,
      kind: MAIL_KIND_PROFILE_WANT,
      bytes: encodeProfileWant({
        requesterUserId: wanter,
        requesterDeviceId: device,
        ownerUserId: SELF,
        tierWanted: tier,
        epochHeld: 0,
      }),
      session: { userId: wanter, deviceId: device },
      tx,
    }),
  );
  result.after();
  await h.settle();
}

async function requesterInPublicGroup() {
  await h.giveRoot(1);
  conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
  myJoinRequest("pub");
  await ack("pub", ["owner1"]);
  h.setDevices("owner1", ["o-1"]);
  h.setDevices("xavier", ["xav-1"]);
  h.setDevices("yosef", ["yos-1"]);
  await h.dist.reconcile([{ automatic: true }]);
  await h.settle();
}

describe("the requester's side: promoted after the request", () => {
  it("before the want, only the admin the server named has the card", async () => {
    await requesterInPublicGroup();
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
  });

  it("an account promoted since wants: the list is read again, kept, and the wanter is granted the group's tier", async () => {
    await requesterInPublicGroup();
    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");

    // MUTATION: answering from the stale list (no re-read) leaves xavier without the card.
    expect(rereads()).toHaveLength(1);
    expect(rereads()[0].payload).toEqual({ conversation_id: "pub" });
    expect(adminRows()).toEqual(["owner1", "xavier"]);
    // The card, because the group is public — not the full profile it asked for — and the admin the
    // list already held is not granted a second time.
    expect(grants()).toEqual([
      ["owner1", "o-1", PROFILE_TIER_CARD],
      ["xavier", "xav-1", PROFILE_TIER_CARD],
    ]);
  });

  it("a private group answers with the full profile (the rule is the group's flag)", async () => {
    await h.giveRoot(1);
    conversation(h, "priv", "GROUP", "owner1", { isPublic: false });
    myJoinRequest("priv");
    await ack("priv", ["owner1"]);
    h.setDevices("xavier", ["xav-1"]);
    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1", PROFILE_TIER_CARD);
    expect(grants().filter(g => g[0] === "xavier")).toEqual([
      ["xavier", "xav-1", PROFILE_TIER_FULL],
    ]);
  });

  it("a member who is NOT an admin after the re-read is ignored: nothing is sent, and the list is kept as the server gave it", async () => {
    await requesterInPublicGroup();
    admins = ["owner1"];
    await want("yosef", "yos-1");
    // MUTATION: granting every wanter, or skipping the re-read and trusting the want, grants yosef.
    expect(rereads()).toHaveLength(1);
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
    expect(adminRows()).toEqual(["owner1"]);
  });

  it("a read that fails answers nothing and changes nothing; the next want asks again and is answered", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
    await want("xavier", "xav-1");
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
    expect(adminRows()).toEqual(["owner1"]);

    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
    expect(grants()).toContainEqual(["xavier", "xav-1", PROFILE_TIER_CARD]);
  });

  it("a request that has ended is the server's `no_pending_request`: nothing is granted and nothing is kept", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({
      code: "AUTH_FORBIDDEN",
      message: "no_pending_request",
      retryable: false,
      details: { reason: "no_pending_request" },
    });
    await want("xavier", "xav-1");
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
    expect(adminRows()).toEqual(["owner1"]);
  });

  it("an answer that is not a list is not read as 'no admins'", async () => {
    await requesterInPublicGroup();
    admins = undefined as never;
    await want("xavier", "xav-1");
    expect(adminRows()).toEqual(["owner1"]);
    expect(grants()).toEqual([["owner1", "o-1", PROFILE_TIER_CARD]]);
  });

  it("with NO pending request of its own, a want from an account outside the audience costs the server nothing", async () => {
    await h.giveRoot(1);
    h.setDevices("xavier", ["xav-1"]);
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(0);
    expect(grants()).toEqual([]);
  });

  it("an invitation (PENDING, but not asked by this account) is not a join request: nothing is re-read for it", async () => {
    await h.giveRoot(1);
    conversation(h, "inv", "GROUP", "owner1", { isPublic: false });
    member(h, "inv", SELF, "PENDING"); // invited: requested_by stays NULL
    h.setDevices("xavier", ["xav-1"]);
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(0);
    expect(grants()).toEqual([]);
  });

  it("one want asks once per conversation it has a pending request in, not once per anything else", async () => {
    await h.giveRoot(1);
    for (const g of ["g1", "g2"]) {
      conversation(h, g, "GROUP", "owner1", { isPublic: true });
      myJoinRequest(g);
      await ack(g, ["owner1"]);
    }
    h.setDevices("xavier", ["xav-1"]);
    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");
    expect(rereads().map(c => (c.payload as { conversation_id: string }).conversation_id)).toEqual([
      "g1",
      "g2",
    ]);
  });

  it("an answered request keeps no list: the reconcile prunes it, and a later want is not re-read", async () => {
    await requesterInPublicGroup();
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'ACCEPTED' WHERE conversation_id = 'pub' AND user_id = ?`,
      )
      .run(SELF);
    await h.dist.reconcile([{ automatic: true }]);
    expect(adminRows()).toEqual([]);
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(0);
  });
});

describe("the admin's side: a row for a PENDING requester is wanted like any row without its profile", () => {
  const rita = makeOwner("rita");

  it("ProfileSync finds an authentic blob it holds no key for, and the distribution sends the requester's devices a want", async () => {
    // This device (me) is a member of the public group; rita's request is pending there.
    conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
    member(h, "pub", SELF, "ACCEPTED");
    member(h, "pub", "rita", "PENDING");
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET requested_by = user_id WHERE conversation_id = 'pub' AND user_id = 'rita'`,
      )
      .run();
    h.db.raw
      .prepare(
        `INSERT INTO users (user_id, is_active, status, profile_state, created_at, updated_at)
         VALUES ('rita', 1, 'OFFLINE', 'profile-grant-missing', 't', 't')`,
      )
      .run();
    h.setDevices("rita", ["rita-1", "rita-2"]);
    const published = publishAs(rita, contentOf({ username: "Rita", displayName: "Rita R" }), 1, 1);

    const jobs: Promise<void>[] = [];
    const sync = new ProfileSync({
      selfUserId: () => SELF,
      acts: () => true,
      // Nobody here is a contact: every profile is the account plane's.
      readRelationsOf: relationsBy(() => "account"),
      doorProfiles: {
        read: async () => {
          throw new Error("no contact here");
        },
      },
      rpc: {
        invoke: (async (_op: string, payload: { user_ids: string[] }) => ({
          profiles: payload.user_ids.map(id => ({
            user_id: id,
            status: "ok",
            epoch: published.epoch,
            version: published.version,
            full_blob: published.full_blob,
            card_blob: published.card_blob,
          })),
        })) as never,
      },
      db: h.db as never,
      keys: h.keys,
      signerKey: async (_u, deviceId) =>
        deviceId === rita.deviceId ? rita.device.publicKey : null,
      carriedFields: async () => [],
      queueKeyring: async () => undefined,
      // The wiring CompositionRoot gives it: a blob it cannot open becomes a want.
      onKeyMissing: e => h.dist.onKeyMissing(e),
      run: (_l, work, onFailure) => {
        jobs.push(work().catch(onFailure));
      },
      isRunning: () => true,
    });
    sync.start();
    sync.request(["rita"], "member-row");
    for (let i = 0; i < 5; i++) await Promise.all(jobs.splice(0));
    await h.settle();

    // MUTATION: skipping a PENDING row, or not wiring onKeyMissing, sends nothing.
    expect(
      h.mail().map(m => [m.kind, m.recipientUserId, m.recipientDeviceId, m.profile.owner_user_id]),
    ).toEqual([
      [MAIL_KIND_PROFILE_WANT, "rita", "rita-1", "rita"],
      [MAIL_KIND_PROFILE_WANT, "rita", "rita-2", "rita"],
    ]);
    // The row says why it has no name, by its own name.
    expect(
      (
        h.db.raw.prepare(`SELECT profile_state FROM users WHERE user_id = 'rita'`).get() as {
          profile_state: string;
        }
      ).profile_state,
    ).toBe("profile-grant-missing");
  });
});
