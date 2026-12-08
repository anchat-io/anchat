/**
 * A join request's grant asked for while the device does not act for its account yet is kept,
 * and runs once it does.
 *
 * The distribution runs only while the device acts (a roster member, its session bound). A
 * scope asked for before that — a join request answered — was dropped, and the pass the
 * admission runs is the unasked one, which does not grant again what was recorded for an
 * earlier request: the admin of a second request saw "User" until the next start of the app.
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

async function serverAnswered(): Promise<void> {
  await h.db.runInTransaction(tx =>
    settleJoinRequestAdmins(
      h.keys,
      { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: [ADMIN] } },
      tx,
    ),
  );
  h.dist.onJoinRequestAnswered("pub");
  await h.settle();
}

describe("a join request answered while the device does not act yet", () => {
  it("its grant is kept and queued once the device acts", async () => {
    // An earlier request to the same admin was granted, and the grant delivered.
    await serverAnswered();
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    h.clock.ms += 60_000;

    h.acts.value = false;
    await serverAnswered();
    expect(grantStatuses()).toEqual(["SYNCED"]);

    // Admitted: the admission's own pass runs, and what waited runs with it.
    h.acts.value = true;
    h.dist.requestReconcile("admitted");
    await h.settle();
    // MUTATION: dropped while not acting — the admission's unasked pass finds the earlier
    //   record and the new request goes out with no card.
    expect(grantStatuses()).toEqual(["SYNCED", "PENDING"]);
  });

  it("the same scope asked for twice while waiting is one pass", async () => {
    h.acts.value = false;
    await serverAnswered();
    h.dist.onJoinRequestAnswered("pub");
    h.dist.requestReconcile("conversations");
    h.dist.requestReconcile("conversations");
    await h.settle();
    const rerun = (h.dist as unknown as { rerun: unknown[] }).rerun;
    expect(rerun).toHaveLength(2);
    h.acts.value = true;
    h.dist.requestReconcile("admitted");
    await h.settle();
    expect(grantStatuses()).toEqual(["PENDING"]);
  });
});
