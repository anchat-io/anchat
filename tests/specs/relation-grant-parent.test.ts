/**
 * A DM request (and an accept) carries this account's profile grant: queued
 * in the relation's own transaction, one row per device of the peer's
 * verified roster, each the CHILD of the request's (or accept's) row — never
 * left to a later reconcile, never sent ahead of the request, and taken back
 * with it.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { registerContactDelivery } from "@/infrastructure/delivery/contactDelivery";
import { DM_CONTROL_OP } from "@/infrastructure/delivery/doorKeeper";
import type { DmRowPlanner } from "@/infrastructure/delivery/interfaces";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import {
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

const BOB = "bob";
const DM = "dm-bob";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
  await h.giveRoot(1);
  // The request as `projectDm` lays it in: this account asked, Bob has not accepted.
  conversation(h, DM, "DIRECT", SELF, { status: "PENDING_ACCEPTANCE" });
  member(h, DM, SELF);
  member(h, DM, BOB, "PENDING");
});
afterEach(async () => {
  await h.settle();
});

async function queueRequestAndGrant(key = "req-1"): Promise<{ request: string; queued: number }> {
  return h.db.runInTransaction(async tx => {
    const { outbox_id: request } = await h.outbox.enqueue(tx, {
      op: "dm.request",
      idempotency_key: key,
      payload: { peer_user_id: BOB },
    });
    const queued = await h.dist.queueRelationGrant(tx, BOB, request, ["b1", "b2"]);
    return { request, queued };
  });
}

const grantRows = () =>
  h.db.raw
    .prepare(`SELECT op, parent_outbox_id FROM outbox WHERE op <> 'dm.request' ORDER BY rowid`)
    .all() as Array<{ op: string; parent_outbox_id: string | null }>;

it("queues one grant per device of the peer, each behind the request's row", async () => {
  const { request, queued } = await queueRequestAndGrant();
  expect(queued).toBe(2);
  // MUTATION: the grant queued with no parent link (or left to the reconcile)
  // — it can go before the request it introduces, or outlive a taken-back one.
  expect(grantRows()).toEqual([
    { op: expect.any(String), parent_outbox_id: request },
    { op: expect.any(String), parent_outbox_id: request },
  ]);
  expect(h.mail().map(m => m.recipientDeviceId)).toEqual(["b1", "b2"]);
  // Nothing was asked of the database from inside the transaction.
  expect(h.dbCallsInsideTx).toEqual([]);
});

it("owes nothing to a peer the relation gives nothing (a block)", async () => {
  block(h, SELF, BOB);
  const { queued } = await queueRequestAndGrant();
  // MUTATION: the audience not read — a blocked peer is handed the profile key.
  expect(queued).toBe(0);
  expect(grantRows()).toEqual([]);
});

it("a second request carries its own grant, though the first one's was recorded as sent", async () => {
  await queueRequestAndGrant();
  // The clock moves: a grant's mail is named by when it was recorded.
  h.clock.ms += 60_000;
  const { request, queued } = await queueRequestAndGrant("req-2");
  // MUTATION: `queueGrant` alone — the record of the first grant answers
  // "already given" and the second request shows nobody.
  expect(queued).toBe(2);
  expect(grantRows().filter(r => r.parent_outbox_id === request)).toHaveLength(2);
  // One record per device, the newest: the reconcile owes these devices nothing more.
  const records = h.db.raw
    .prepare(`SELECT recipient_device_id FROM profile_grants_out ORDER BY recipient_device_id`)
    .all() as Array<{ recipient_device_id: string }>;
  expect(records.map(r => r.recipient_device_id)).toEqual(["b1", "b2"]);
});

/**
 * THE RECORD AND THE MAIL HAVE ONE FATE. A grant's record says "on its way or
 * delivered" and nothing grants again while it stands, so it must not outlive a
 * mail that will never arrive: refused for good by the delivery plane, or closed
 * with the request it followed. Parked and sent, it stands.
 */
describe("a grant's record has the fate of its mail", () => {
  const AUTO = [{ automatic: true as const }];
  const records = () =>
    (
      h.db.raw
        .prepare(`SELECT recipient_device_id FROM profile_grants_out ORDER BY recipient_device_id`)
        .all() as Array<{ recipient_device_id: string }>
    ).map(r => r.recipient_device_id);
  const rowsTo = (deviceId: string) =>
    h.db.raw
      .prepare(
        `SELECT outbox_id, status, terminal, failed_reason FROM outbox
          WHERE op <> 'dm.request' AND payload LIKE ? ORDER BY rowid`,
      )
      .all(`%"${deviceId}"%`) as Array<{
      outbox_id: string;
      status: string;
      terminal: number;
      failed_reason: string | null;
    }>;

  /**
   * The grant's row as the delivery plane holds it (`enqueueProfileMail` for a
   * contact): a `dm.control` deposit bound to the one device, under the SAME
   * outbox key. The harness queues on the account plane; the key and the
   * recipient are all a row's end reads.
   */
  async function asDeposit(deviceId: string): Promise<OutboxRow> {
    const [{ outbox_id }] = rowsTo(deviceId);
    h.db.raw.prepare(`UPDATE outbox SET op = ?, payload = ? WHERE outbox_id = ?`).run(
      DM_CONTROL_OP,
      JSON.stringify({
        type: "profile.grant",
        peer_user_id: BOB,
        to_device_id: deviceId,
        event_id: "0".repeat(32),
        own_copy: false,
        body: { self_sealed: "sealed" },
      }),
      outbox_id,
    );
    const row = await h.outbox.findById(outbox_id);
    if (!row) throw new Error("the grant row is gone");
    return row;
  }

  /** The `dm.control` planner, as the scheduler reaches it. */
  function controlPlanner(): DmRowPlanner {
    const planners = new Map<string, DmRowPlanner>();
    registerContactDelivery(
      { registerDmOp: (op, p) => planners.set(op, p), registerDmEvent: () => undefined },
      { profile: h.dist } as never,
    );
    const planner = planners.get(DM_CONTROL_OP);
    if (!planner) throw new Error("no dm.control planner registered");
    return planner;
  }

  /** What the scheduler does with a row's peer jobs settled (`refuseRow`, `parkRow`, `settle`). */
  async function settleAs(
    row: OutboxRow,
    outcome: "sent" | "refused" | "parked",
    refusal = "device-left",
  ): Promise<void> {
    const planner = controlPlanner();
    await h.db.runInTransaction(async tx => {
      // The scheduler hands the planner the deciding refusal with "refused" (`refuseRow`).
      await planner.onPeerJobsSettled(
        row,
        outcome,
        tx,
        outcome === "refused" ? refusal : undefined,
      );
      if (outcome === "refused") await h.outbox.markFailed(row.outbox_id, refusal, tx);
      else if (outcome === "parked") await h.outbox.markParked(row.outbox_id, "attempts", tx);
      else await h.outbox.markSynced(row.outbox_id, tx);
    });
  }

  /** Bob accepted: the reconcile owes his devices the grant like any contact's. */
  function accepted(): void {
    h.db.raw.prepare(`UPDATE conversations SET status = 'ACTIVE'`).run();
    h.db.raw.prepare(`UPDATE conversation_participants SET acceptance_status = 'ACCEPTED'`).run();
    h.setDevices(BOB, ["b1", "b2"]);
  }

  let flusher: OutboxFlusher | null = null;
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
  });
  async function runFlusher(): Promise<OutboxFlusher> {
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...deps,
        outbox: h.outbox,
        db: h.db,
        profileMailRefused: (mail: never, tx: never) => h.dist.mailRefused(mail, tx),
        // The request itself is the scheduler's: claimed and left there.
        deliveries: { run: async () => undefined, stop: async () => undefined },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    flusher.kick();
    return flusher;
  }
  async function until(check: () => boolean, ms = 3000): Promise<void> {
    for (let i = 0; i < ms / 5 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  }

  it("refused for good by the delivery plane: the record goes with the row, and the reconcile grants again once the answer can differ", async () => {
    await queueRequestAndGrant();
    accepted();
    await settleAs(await asDeposit("b1"), "refused");
    // MUTATION: the planner's `mailRefused` dropped — b1's record stays as "given",
    // nothing grants again, and Bob draws "User" for ever.
    expect(records()).toEqual(["b2"]);
    h.clock.ms += 60_000;
    // At the roster version the plane refused b1 at, the pass does not queue it again: the plan
    // would refuse it again, per reconcile.
    await h.dist.reconcile(AUTO);
    await h.settle();
    expect(records()).toEqual(["b2"]);
    // Bob's roster moves (a new link): b1 is judged afresh and granted. (Its own want, or a door
    // of Bob's stored, does the same: profile-grant-primary-and-door.test.ts.)
    h.setDevices(BOB, ["b1", "b2"]);
    await h.dist.reconcile(AUTO);
    await h.settle();
    expect(records()).toEqual(["b1", "b2"]);
    // A new row for b1 beside the refused one; b2, whose record stands, is owed nothing.
    expect(rowsTo("b1").map(r => r.status)).toEqual(["FAILED", "PENDING"]);
    expect(rowsTo("b2")).toHaveLength(1);
  });

  it("refused for a reason that says nothing of the device: the reconcile grants again at once", async () => {
    await queueRequestAndGrant();
    accepted();
    await settleAs(await asDeposit("b1"), "refused", "mailbox-full");
    expect(records()).toEqual(["b2"]);
    h.clock.ms += 60_000;
    await h.dist.reconcile(AUTO);
    await h.settle();
    // MUTATION (every refusal settles the device): b1 waits for a roster move or its own want.
    expect(records()).toEqual(["b1", "b2"]);
  });

  it("parked: the record stands and nothing new is queued — boot sends the mail again", async () => {
    await queueRequestAndGrant();
    accepted();
    await settleAs(await asDeposit("b1"), "parked");
    // MUTATION: a park compensated like a refusal — a second grant goes beside
    // the one boot will send.
    expect(records()).toEqual(["b1", "b2"]);
    h.clock.ms += 60_000;
    await h.dist.reconcile(AUTO);
    await h.settle();
    expect(rowsTo("b1")).toHaveLength(1);
  });

  it("sent: the record stands", async () => {
    await queueRequestAndGrant();
    accepted();
    await settleAs(await asDeposit("b1"), "sent");
    // MUTATION: the record forgotten on every settle — each reconcile grants again.
    expect(records()).toEqual(["b1", "b2"]);
    h.clock.ms += 60_000;
    await h.dist.reconcile(AUTO);
    await h.settle();
    expect(rowsTo("b1")).toHaveLength(1);
  });

  it("the row of an OLDER record takes nothing: the record a later request wrote stands", async () => {
    await queueRequestAndGrant();
    const old = await asDeposit("b1");
    h.clock.ms += 60_000;
    await queueRequestAndGrant("req-2");
    await settleAs(old, "refused");
    // MUTATION: the record matched by device alone — the first request's refused
    // grant takes the record of the one the second request carries.
    expect(records()).toEqual(["b1", "b2"]);
  });

  it("the request refused: its grants are closed with it, on either plane, and their records go", async () => {
    const { request } = await queueRequestAndGrant();
    await asDeposit("b2");
    await h.outbox.markFailed(request, "every device refused");
    await runFlusher();
    await until(() => records().length === 0);
    for (const device of ["b1", "b2"]) {
      expect(rowsTo(device)).toEqual([
        expect.objectContaining({
          status: "FAILED",
          terminal: 1,
          failed_reason: `PARENT_FAILED: ${request}`,
        }),
      ]);
    }
    // MUTATION: the cascade back to a bare `markFailed` — the grants are closed
    // unsent and their records still say "given".
    expect(records()).toEqual([]);
  });

  it("the request parked: its grants wait and their records stand", async () => {
    const { request } = await queueRequestAndGrant();
    // Parked after the start: a boot sends a parked row again.
    const f = await runFlusher();
    await h.outbox.markParked(request, "out of attempts");
    f.kick();
    await f.flushAndWait(500);
    // MUTATION: a parked parent cascaded like a refused one — the grants die
    // with a request boot will send.
    expect(rowsTo("b1").map(r => r.status)).toEqual(["PENDING"]);
    expect(records()).toEqual(["b1", "b2"]);
  });
});
