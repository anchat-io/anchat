/**
 * A join request's card reaches the group's admins in the session the request was made in,
 * whichever device of the account made it, even when the answer's own pass could not finish.
 *
 * A new account (its profile publish still on its way when it asked, Ghost Trail on) asks to
 * join a public group and puts the app away a moment later. The answer's
 * pass (`onJoinRequestAnswered`) was the one try: the admin's roster read it needed did not
 * finish, and nothing tried again. The unasked pass grants only on the account's primary, and
 * a new account's device is not that until its own roster is recorded — so the card left at
 * the next start of the app, and an admin whose requester never reopened it saw "User".
 *
 * Every pass that runs now grants every pending request's admins, on any device that holds
 * them, and a pass that could not is not remembered: the next trigger (the foreground, a
 * reconnect, any change) queues it.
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
let networkDown = false;
beforeEach(async () => {
  networkDown = false;
  h = await makeHarness({
    devicesGate: async () => {
      if (networkDown) throw new Error("the network went away");
    },
  });
  // Not the primary: a new account's device before its own roster is recorded.
  h.primary.value = false;
  h.incognito.value = true;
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
});
afterEach(() => h.db.close());

const grantsTo = () =>
  h
    .mail()
    .filter(m => m.kind === "profile.grant")
    .map(m => m.recipientDeviceId);

describe("the answer's pass could not read the admin's roster", () => {
  it("the next pass of the same session queues the card, on a device that is not the primary", async () => {
    networkDown = true;
    await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }, { automatic: true }]);
    expect(grantsTo()).toEqual([]);

    // The app comes back: its foreground pass, with the connection back.
    networkDown = false;
    await h.dist.reconcile([{ automatic: true }]);
    // MUTATION: only the answered request's scope grants its admins — nothing does until the
    //   next start of the app, where the device is the primary.
    expect(grantsTo()).toEqual([ADMIN_DEVICE]);
  });

  it("a pass after the card was queued is remembered: no roster is read again", async () => {
    await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }, { automatic: true }]);
    expect(grantsTo()).toEqual([ADMIN_DEVICE]);
    const asked = h.devicesAsked.count;
    await h.dist.reconcile([{ automatic: true }]);
    await h.dist.reconcile([{ automatic: true }]);
    expect(h.devicesAsked.count).toBe(asked);
    expect(grantsTo()).toEqual([ADMIN_DEVICE]);
  });

  it("a card whose mail parked out of attempts is queued again by the next pass, not at the next start", async () => {
    await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }, { automatic: true }]);
    const [parked] = h.db.raw
      .prepare(`SELECT outbox_id FROM outbox WHERE op = 'device-mail.send'`)
      .all() as Array<{ outbox_id: string }>;
    await h.outbox.markParked(parked.outbox_id, "out of attempts");
    h.clock.ms += 1000;
    // Nothing else moved: the foreground's pass.
    await h.dist.reconcile([{ automatic: true }]);
    // MUTATION: a parked row left standing (or the pass remembered as done) — the record says
    //   "granted", and the card waits for the next start of the app.
    const rows = h.db.raw
      .prepare(`SELECT outbox_id, status FROM outbox WHERE op = 'device-mail.send'`)
      .all() as Array<{ outbox_id: string; status: string }>;
    expect(rows.map(r => r.status)).toEqual(["PENDING"]);
    expect(rows[0].outbox_id).not.toBe(parked.outbox_id);
  });

  it("an answered request's admins are granted by a pass of the device that holds them only", async () => {
    // A request this device did not make holds no admins here: nothing is granted for it.
    h.db.raw.prepare(`DELETE FROM profile_join_admins`).run();
    await h.dist.reconcile([{ automatic: true }]);
    expect(grantsTo()).toEqual([]);
  });
});
