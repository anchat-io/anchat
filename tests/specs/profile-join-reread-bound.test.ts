/**
 * The `join-request.admins` re-read is BOUNDED.
 *
 * Any accepted member of a group can send a pending requester a `profile.want`, and a want from an
 * account the requester's list does not name makes the requester read the list again from the server.
 * Unbounded, a member could make a requester hammer the server. The bound, held by these specs:
 *
 *   - SINGLE-FLIGHT PER REQUEST: the reads of one request never overlap, and a read never answers a
 *     want sent after it went out;
 *   - AT MOST ONE READ PER (REQUEST, WANTER) PER HOUR (`WANT_REANSWER_AFTER_MS`, the rhythm of the
 *     re-answered want) — once the read ANSWERED. A read that failed in transport is not recorded,
 *     so a real admin is not starved by a blip. Past the hour the wanter is read again, so an admin
 *     promoted after an earlier read gets its card within an hour of asking again;
 *   - the record is the request's: it is in `profile_join_rereads` (it survives a cold start), pruned
 *     with `profile_join_admins` when the request ends, and a re-request after a rejection (a fresh
 *     `joined_at` on the same participant row) is a request of its own;
 *   - a NEW wanter's first want always triggers the read: a real promotion is never delayed.
 */
import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import { WANT_REANSWER_AFTER_MS } from "@/infrastructure/profile/ProfileDistribution";
import { RpcError } from "@/infrastructure/sync/types";
import {
  SELF_DEVICE,
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

let admins: string[] | RpcError;
let calls: Array<{ op: string; payload: unknown }>;
/** While set, `join-request.admins` waits for it: a read held in flight. */
let gate: Promise<void> | null;
let h: Harness;

beforeEach(async () => {
  admins = ["owner1"];
  calls = [];
  gate = null;
  h = await makeHarness({
    rpc: async (op, payload) => {
      calls.push({ op, payload });
      if (op !== "join-request.admins") return { profiles: [] };
      if (gate) await gate;
      if (admins instanceof RpcError) throw admins;
      return { admin_user_ids: admins };
    },
  });
});
afterEach(() => h.db.close());

const rereads = () => calls.filter(c => c.op === "join-request.admins");
const rereadRows = () =>
  h.db.raw
    .prepare(
      `SELECT conversation_id, request_key, wanter_user_id FROM profile_join_rereads ORDER BY 1, 2, 3`,
    )
    .all() as Array<{ conversation_id: string; request_key: string; wanter_user_id: string }>;
const MINUTE = 60 * 1000;
const grantsTo = (user: string) => h.mail().filter(m => m.recipientUserId === user);

function myJoinRequest(conv: string) {
  member(h, conv, SELF, "PENDING");
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET requested_by = ? WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(SELF, conv, SELF);
}
const setSelfRow = (conv: string, set: string, ...args: unknown[]) =>
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET ${set} WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(...(args as never[]), conv, SELF);

const ack = (conv: string, ids: string[]) =>
  h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob-1", conversation_id: conv }, ack: { admin_user_ids: ids } },
      tx,
    ),
  );

/** The want arrives and the commit's `after` runs; it does NOT wait for the jobs it started. */
async function wantNoWait(wanter: string, device: string, dist = h.dist) {
  const result = await h.db.runInTransaction(tx =>
    dist.receive({
      selfDeviceId: SELF_DEVICE,
      kind: MAIL_KIND_PROFILE_WANT,
      bytes: encodeProfileWant({
        requesterUserId: wanter,
        requesterDeviceId: device,
        ownerUserId: SELF,
        tierWanted: PROFILE_TIER_FULL,
        epochHeld: 0,
      }),
      session: { userId: wanter, deviceId: device },
      tx,
    }),
  );
  result.after();
}
async function want(wanter: string, device: string, dist = h.dist) {
  await wantNoWait(wanter, device, dist);
  await h.settle();
}

/** Hold the server's answer until `release()`. */
function holdReads(): () => void {
  let release!: () => void;
  gate = new Promise<void>(resolve => {
    release = () => {
      gate = null;
      resolve();
    };
  });
  return release;
}

async function requesterInPublicGroup() {
  await h.giveRoot(1);
  conversation(h, "pub", "GROUP", "owner1", { isPublic: true });
  myJoinRequest("pub");
  await ack("pub", ["owner1"]);
  for (const [u, d] of [
    ["owner1", "o-1"],
    ["xavier", "xav-1"],
    ["yosef", "yos-1"],
  ])
    h.setDevices(u, [d]);
  await h.dist.reconcile([{ automatic: true }]);
  await h.settle();
}

describe("the join-request.admins re-read is bounded", () => {
  it("a flood of wants from ONE member is exactly one call", async () => {
    await requesterInPublicGroup();
    for (let i = 0; i < 6; i++) await want("xavier", "xav-1");
    // MUTATION: the record not written, or not consulted — one call per want.
    expect(rereads()).toHaveLength(1);
    expect(grantsTo("xavier")).toEqual([]);
  });

  it("two members are two calls, one each, however many wants they send", async () => {
    await requesterInPublicGroup();
    for (let i = 0; i < 3; i++) {
      await want("xavier", "xav-1");
      await want("yosef", "yos-1");
    }
    expect(rereads()).toHaveLength(2);
  });

  it("concurrent wants of one wanter share the read that is queued or running: one call", async () => {
    await requesterInPublicGroup();
    const release = holdReads();
    await wantNoWait("xavier", "xav-1");
    await wantNoWait("xavier", "xav-1");
    await wantNoWait("xavier", "xav-1");
    release();
    await h.settle();
    // MUTATION: dropping the `queued` guard — each want that arrives while the read is out starts its own.
    expect(rereads()).toHaveLength(1);
  });

  it("the reads of one request never overlap: a second wanter's read goes out after the first has answered", async () => {
    await requesterInPublicGroup();
    const release = holdReads();
    await wantNoWait("xavier", "xav-1");
    await wantNoWait("yosef", "yos-1");
    await Promise.resolve();
    await new Promise(r => setImmediate(r));
    // MUTATION: no chain on the request's tail — both reads are on the wire at once.
    expect(rereads()).toHaveLength(1);
    release();
    await h.settle();
    expect(rereads()).toHaveLength(2);
  });

  it("a read that FAILED is not remembered: the next want asks again, and once answered, no more", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);

    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");
    // MUTATION: recording a failed read as served — a real admin is starved by one blip.
    expect(rereads()).toHaveLength(2);
    expect(grantsTo("xavier").map(m => m.profile.tier)).toEqual([PROFILE_TIER_CARD]);

    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
  });

  it("the server's `no_pending_request` is an ANSWER: it is remembered as well", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({
      code: "AUTH_FORBIDDEN",
      message: "no_pending_request",
      retryable: false,
      details: { reason: "no_pending_request" },
    });
    await want("xavier", "xav-1");
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);
  });

  it("a NEW admin's first want still triggers the read: a promotion is answered at once, after other wanters were read", async () => {
    await requesterInPublicGroup();
    for (let i = 0; i < 3; i++) await want("yosef", "yos-1");
    expect(rereads()).toHaveLength(1);
    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
    expect(grantsTo("xavier").map(m => m.profile.tier)).toEqual([PROFILE_TIER_CARD]);
  });

  it("a request that ended forgets its record: the same attempt, pending again, is read afresh", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);

    setSelfRow("pub", "acceptance_status = 'ACCEPTED'");
    await h.dist.reconcile([{ automatic: true }]);
    setSelfRow("pub", "acceptance_status = 'PENDING'");
    admins = ["owner1", "xavier"];
    await want("xavier", "xav-1");
    // MUTATION: the record not dropped where profile_join_admins is pruned — the old record answers for it.
    expect(rereads()).toHaveLength(2);
  });

  it("a re-request after a rejection is a request of its own: the same wanter is read again", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);

    // Rejected, then asked again: the participant row is reused with a fresh `joined_at`.
    setSelfRow("pub", "joined_at = ?", "t2");
    await want("xavier", "xav-1");
    // MUTATION: keyed by the conversation alone — the first attempt's record answers for the second.
    expect(rereads()).toHaveLength(2);
  });

  it("a request is read for its own wanters only: a second pending request has its own record", async () => {
    await requesterInPublicGroup();
    conversation(h, "pub2", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub2");
    await ack("pub2", ["owner1"]);
    await want("xavier", "xav-1");
    expect(rereads().map(c => (c.payload as { conversation_id: string }).conversation_id)).toEqual([
      "pub",
      "pub2",
    ]);
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
    expect(PROFILE_TIER_FULL).not.toBe(PROFILE_TIER_CARD);
  });
  it("an admin PROMOTED after an earlier read is read again once the hour has passed — and not before", async () => {
    await requesterInPublicGroup();
    // t0: read as a plain member (not on the list): nothing granted.
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);
    expect(grantsTo("xavier")).toEqual([]);

    // Promoted on the server; asks again ten minutes later: inside the hour, no second call, no grant.
    admins = ["owner1", "xavier"];
    h.clock.ms += 10 * MINUTE;
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);
    expect(grantsTo("xavier")).toEqual([]);

    // One second short of the hour: still held.
    h.clock.ms += 49 * MINUTE + 59 * 1000;
    await want("xavier", "xav-1");
    // MUTATION: the comparison the wrong way round, or the hour dropped — read before / never after the hour.
    expect(rereads()).toHaveLength(1);

    // Past the hour (61 minutes after t0): one call, the list now names xavier, the card is answered.
    h.clock.ms += 2 * MINUTE;
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
    expect(grantsTo("xavier").map(m => m.profile.tier)).toEqual([PROFILE_TIER_CARD]);

    // And the new time is the one the next hour counts from.
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
  });

  it("the hour is exactly WANT_REANSWER_AFTER_MS: at the boundary the wanter is read again", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    h.clock.ms += WANT_REANSWER_AFTER_MS - 1;
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);
    h.clock.ms += 1;
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
  });

  it("the record survives a cold start: a new service over the same database does not read within the hour", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(1);

    const cold = h.newDist();
    await want("xavier", "xav-1", cold);
    // MUTATION: the record kept in memory only — the new process reads again.
    expect(rereads()).toHaveLength(1);

    h.clock.ms += 61 * MINUTE;
    await want("xavier", "xav-1", cold);
    expect(rereads()).toHaveLength(2);
  });

  it("the record is written only for an answered read: a transport failure leaves no row", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
    await want("xavier", "xav-1");
    // MUTATION: recording after a failed read — a blip starves a real admin for an hour.
    expect(rereadRows()).toEqual([]);
    admins = ["owner1"];
    await want("xavier", "xav-1");
    expect(rereadRows().map(r => [r.conversation_id, r.wanter_user_id])).toEqual([
      ["pub", "xavier"],
    ]);
  });

  it("the record is pruned with profile_join_admins: an ended request leaves no row, a live one keeps its own", async () => {
    await requesterInPublicGroup();
    conversation(h, "pub2", "GROUP", "owner1", { isPublic: true });
    myJoinRequest("pub2");
    await ack("pub2", ["owner1"]);
    await want("xavier", "xav-1");
    expect(rereadRows().map(r => r.conversation_id)).toEqual(["pub", "pub2"]);

    setSelfRow("pub", "acceptance_status = 'ACCEPTED'");
    await h.dist.reconcile([{ automatic: true }]);
    // MUTATION: the prune dropped — the ended request's rows stay.
    expect(rereadRows().map(r => r.conversation_id)).toEqual(["pub2"]);
    const admins2 = h.db.raw
      .prepare(`SELECT DISTINCT conversation_id FROM profile_join_admins`)
      .all();
    expect(admins2).toEqual([{ conversation_id: "pub2" }]);
  });

  it("the record is keyed by the attempt: a rewritten participant key leaves the old attempt's row to be pruned", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    const first = rereadRows();
    expect(first).toHaveLength(1);
    setSelfRow("pub", "joined_at = ?", "t2");
    await h.dist.reconcile([{ automatic: true }]);
    // MUTATION: the key without request_key in the prune/read — the old attempt's row survives and answers.
    expect(rereadRows()).toEqual([]);
  });
  it("the hour counts from the LATEST read: a wanter still not on the list is not read again a minute after a re-read", async () => {
    await requesterInPublicGroup();
    await want("xavier", "xav-1");
    h.clock.ms += 61 * MINUTE;
    await want("xavier", "xav-1");
    expect(rereads()).toHaveLength(2);
    h.clock.ms += 1 * MINUTE;
    await want("xavier", "xav-1");
    // MUTATION: the time of the first read kept (the upsert does nothing) — the second hour never starts.
    expect(rereads()).toHaveLength(2);
    expect(rereadRows()).toHaveLength(1);
  });

  it("concurrent wants of one wanter share ONE read even when it fails: the second does not read behind it", async () => {
    await requesterInPublicGroup();
    admins = new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
    const release = holdReads();
    await wantNoWait("xavier", "xav-1");
    await wantNoWait("xavier", "xav-1");
    release();
    await h.settle();
    // MUTATION: dropping the `queued` guard — the second want's turn reads again behind the failed first.
    expect(rereads()).toHaveLength(1);
  });
});
