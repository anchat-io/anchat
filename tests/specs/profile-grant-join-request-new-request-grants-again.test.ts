/**
 * A new join request to the same admin carries the requester's card again.
 *
 * The grant a join request made is recorded in this device's ledger (`profile_grants_out`), and
 * the record outlived the request: answered, rejected or withdrawn, a later request to the same
 * group — the same admins — found "already granted" and went out with no card, so the admin saw
 * "User". The answer to a request grants the people it asked afresh, whatever was recorded
 * before; an earlier grant that never left is replaced, not left in front of the new one.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF,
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
});
afterEach(() => h.db.close());

const grantStatuses = () =>
  (
    h.db.raw
      .prepare(
        `SELECT status FROM outbox WHERE op = 'device-mail.send'
          AND json_extract(payload, '$.kind') = 'profile.grant' ORDER BY rowid`,
      )
      .all() as Array<{ status: string }>
  ).map(r => r.status);

/** The server answered a request of this device: its admins kept, its own pass run. */
async function answered(): Promise<void> {
  await h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: [ADMIN] } },
      tx,
    ),
  );
  await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }, { automatic: true }]);
}

/** The request ended (rejected), and the requester asked again: a request of its own. */
async function askedAgain(): Promise<void> {
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET acceptance_status = 'REJECTED' WHERE user_id = ?`,
    )
    .run(SELF);
  await h.dist.reconcile([{ automatic: true }]);
  h.clock.ms += 60_000;
  h.db.raw
    .prepare(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING', joined_at = 't2'
        WHERE user_id = ?`,
    )
    .run(SELF);
}

describe("a new join request to the same admin", () => {
  it("is answered with a grant of its own, though the first request's grant was delivered", async () => {
    await answered();
    expect(grantStatuses()).toEqual(["PENDING"]);
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    await askedAgain();
    await answered();
    // MUTATION: the earlier record kept — the second request goes out with no card.
    expect(grantStatuses()).toEqual(["SYNCED", "PENDING"]);
  });

  it("an earlier request's grant that never left is replaced, not left in front of the new one", async () => {
    await answered();
    const [first] = h.db.raw
      .prepare(`SELECT outbox_id FROM outbox WHERE op = 'device-mail.send'`)
      .all() as Array<{ outbox_id: string }>;
    await h.outbox.markParked(first.outbox_id, "out of attempts");
    await askedAgain();
    await answered();
    // MUTATION: the parked row left queued — grants to one device go in order, and the new one
    //   waits behind it until the next start of the app.
    expect(grantStatuses()).toEqual(["PENDING"]);
    expect(
      h.db.raw.prepare(`SELECT 1 FROM outbox WHERE outbox_id = ?`).get(first.outbox_id),
    ).toBeUndefined();
  });

  it("a pass that is not an answer does not grant again what was granted", async () => {
    await answered();
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    h.clock.ms += 60_000;
    await h.dist.reconcile([{ automatic: true }]);
    await h.dist.reconcile([{ automatic: false, conversationId: "other" }]);
    // MUTATION: every pass grants afresh — one grant per pass per admin device.
    expect(grantStatuses()).toEqual(["SYNCED"]);
  });
});
