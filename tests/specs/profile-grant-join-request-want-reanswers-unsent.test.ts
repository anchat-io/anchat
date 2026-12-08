/**
 * An admin's want for a join requester's card is answered at once while the requester's grant
 * has not left the requester's phone.
 *
 * The admin of a public group asks the requester for its card (a `profile.want`) because it
 * holds none. The requester had recorded a grant to that admin device, but its mail was still
 * queued (waiting, or parked out of attempts): the hour that bounds a flood of wants kept the
 * want unanswered, and the admin saw "User". A grant whose mail has left this device is still
 * answered at most once an hour.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { MAIL_KIND_PROFILE_WANT, encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { WANT_REANSWER_AFTER_MS } from "@/infrastructure/profile/ProfileDistribution";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF,
  SELF_DEVICE,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

const ADMIN = "group-admin";
const ADMIN_DEVICE = "group-admin-phone";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
  await h.giveRoot(1);
  conversation(h, "pub", "GROUP", ADMIN, { isPublic: true });
  member(h, "pub", ADMIN);
  member(h, "pub", SELF, "PENDING");
  h.db.raw
    .prepare(`UPDATE conversation_participants SET requested_by = user_id WHERE user_id = ?`)
    .run(SELF);
  h.setDevices(ADMIN, [ADMIN_DEVICE]);
  await h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: [ADMIN] } },
      tx,
    ),
  );
  await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }]);
});
afterEach(() => h.db.close());

type GrantRow = {
  outbox_id: string;
  status: string;
  recorded_at: string;
};
const grantRows = (): GrantRow[] =>
  h.db.raw
    .prepare(
      `SELECT outbox_id, status, json_extract(payload, '$.profile.recorded_at') AS recorded_at
         FROM outbox WHERE op = 'device-mail.send'
          AND json_extract(payload, '$.kind') = 'profile.grant'
        ORDER BY rowid`,
    )
    .all() as GrantRow[];

async function adminWants(): Promise<void> {
  const bytes = encodeProfileWant({
    requesterUserId: ADMIN,
    requesterDeviceId: ADMIN_DEVICE,
    ownerUserId: SELF,
    tierWanted: PROFILE_TIER_CARD,
    epochHeld: 0,
  });
  const out = await h.db.runInTransaction(tx =>
    h.dist.receive({
      kind: MAIL_KIND_PROFILE_WANT,
      bytes,
      session: h.session(ADMIN, ADMIN_DEVICE),
      selfDeviceId: SELF_DEVICE,
      tx,
    }),
  );
  out.after();
  await h.settle();
}

describe("a join admin's want while the requester's grant has not left", () => {
  it("a grant still queued is answered at once by a new grant that takes its place", async () => {
    const [first] = grantRows();
    expect(first.status).toBe("PENDING");
    h.clock.ms += 60_000;
    await adminWants();
    // MUTATION: the hour applied to a grant still queued here — the want is ignored and the
    //   only grant stays the one that has not left.
    const rows = grantRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].outbox_id).not.toBe(first.outbox_id);
    expect(rows[0].recorded_at).toBe(new Date(h.clock.ms).toISOString());
  });

  it("a grant parked out of attempts is answered at once, and the parked row does not hold it", async () => {
    const [first] = grantRows();
    await h.outbox.markParked(first.outbox_id, "out of attempts");
    h.clock.ms += 60_000;
    await adminWants();
    // MUTATION: the parked row left queued — grants to one device go in order, and the new one
    //   would wait behind it until the next start of the app.
    expect(grantRows().map(r => r.status)).toEqual(["PENDING"]);
    expect(grantRows()[0].outbox_id).not.toBe(first.outbox_id);
  });

  it("a grant that left is answered at most once an hour", async () => {
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    h.clock.ms += 60_000;
    await adminWants();
    expect(grantRows()).toHaveLength(1);
    h.clock.ms += WANT_REANSWER_AFTER_MS;
    await adminWants();
    expect(grantRows().map(r => r.status)).toEqual(["SYNCED", "PENDING"]);
  });

  it("a grant in flight is leaving: the hour holds, and no second row is queued", async () => {
    h.db.raw.prepare(`UPDATE outbox SET status = 'INFLIGHT'`).run();
    h.clock.ms += 60_000;
    await adminWants();
    // MUTATION: an in-flight row counted as not left — every want in that moment queues another.
    expect(grantRows().map(r => r.status)).toEqual(["INFLIGHT"]);
  });

  it("an answer that waits for a door forgets nothing: the queued grant keeps its record", async () => {
    const [first] = grantRows();
    // The admin is now a contact with no door to deposit through: the answer waits for one.
    h.relations.set(ADMIN, "delivery");
    h.noDepositDoor.add(ADMIN);
    h.clock.ms += 60_000;
    await adminWants();
    // MUTATION: the record forgotten when the want arrived — the old row is sent with no record,
    //   and the admin is no holder when it leaves.
    expect(grantRows()).toEqual([first]);
    const records = h.db.raw.prepare(`SELECT sent_at FROM profile_grants_out`).all() as Array<{
      sent_at: string;
    }>;
    expect(records.map(r => r.sent_at)).toEqual([first.recorded_at]);
  });
});
