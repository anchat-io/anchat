/**
 * A group copy to a former member is refused `not-a-member`, in the transaction of
 * the page that removed the member — never retried for ever.
 *
 * Jobs are planned once, from the head of their plan. A member who left (removed, banned, an
 * invitation declined or cancelled) kept every copy queued to it: each one retried, parked, and
 * revived by the boot. The departure now refuses them, member-only copies only (amendment A1):
 * the content and the sender keys, never a membership control such as the removal notice to the
 * member who left. A member back in the head is not touched. This account's own copies are
 * never refused.
 */
import { refuseJobsToFormerMember } from "@/data/repositories/DepositJobRepository";
import { emptyReport } from "@/infrastructure/grouplog/GroupLogApplier";
import { JOB_REFUSAL_NOT_A_MEMBER } from "@/shared/sendFailure";
import { CONV, World, accountOf } from "../helpers/groupLogWorld";
import type { TestDb } from "../helpers/sqlite";

async function connectedGroup(): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  return w;
}

let seq = 0;

/** A planned row of `type` in `conversation`, with one job to `to` (and an own copy). */
async function queued(
  db: TestDb,
  type: string,
  conversation: string,
  to: string,
  status: "PENDING" | "PARKED" = "PENDING",
): Promise<{ outboxId: string; peerJob: string; ownJob: string }> {
  seq += 1;
  const outboxId = `ob-${seq}`;
  const planned = {
    type,
    event_id: `e-${seq}`,
    conversation_id: conversation,
    body_sealed: "AA==",
    peers: [to],
    own_copy: true,
    to_device: null,
  };
  await db.execute(
    `INSERT INTO outbox (outbox_id, op, idempotency_key, payload, conversation_id, status,
        attempts, terminal, enqueued_at, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, '2026-11-22T10:00:00.000Z', ?)`,
    [
      outboxId,
      type.startsWith("group.message") ? "grp.send" : "grp.control",
      `k-${seq}`,
      JSON.stringify({ planned }),
      conversation,
      status === "PARKED" ? "FAILED" : "PENDING",
      status === "PARKED" ? 9 : 0,
      accountOf("own"),
    ],
  );
  const job = async (id: string, user: string, own: number) =>
    db.execute(
      `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device,
          mailbox_id, own_copy, not_before_ms, state)
       VALUES (?, ?, ?, 'dev-1', ?, ?, 0, 'PLANNED')`,
      [id, outboxId, user, "0".repeat(32), own],
    );
  await job(`j-${seq}-peer`, to, 0);
  await job(`j-${seq}-own`, accountOf("own"), 1);
  return { outboxId, peerJob: `j-${seq}-peer`, ownJob: `j-${seq}-own` };
}

const jobOf = async (db: TestDb, id: string) =>
  db.get<{ state: string; refusal: string | null }>(
    `SELECT state, refusal FROM deposit_jobs WHERE job_id = ?`,
    [id],
  );

describe("a member removed from the head", () => {
  it("has its queued content and sender keys refused `not-a-member` by the page's duties; the removal notice and the own copies go on", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    const m1 = accountOf("m1");
    const message = await queued(own.db, "group.message.new", CONV, m1);
    const key = await queued(own.db, "group.sender-key", CONV, m1);
    const notice = await queued(own.db, "glog.notice", CONV, m1);

    await w.enqueue("own", { kind: "remove", userIds: [m1], ban: false });
    await w.quiesce();

    // MUTATION (`refuseJobsToFormerMember` not called): both still PLANNED, retried for ever.
    expect(await jobOf(own.db, message.peerJob)).toEqual({
      state: "REFUSED",
      refusal: JOB_REFUSAL_NOT_A_MEMBER,
    });
    expect(await jobOf(own.db, key.peerJob)).toEqual({
      state: "REFUSED",
      refusal: JOB_REFUSAL_NOT_A_MEMBER,
    });
    // MUTATION (the type filter dropped): the notice that tells X it was removed is refused.
    expect(await jobOf(own.db, notice.peerJob)).toEqual({ state: "PLANNED", refusal: null });
    // This account's other devices still get the message.
    expect(await jobOf(own.db, message.ownJob)).toEqual({ state: "PLANNED", refusal: null });
  });

  it("is not touched while it is back in the head (re-added in a later entry the same report saw)", async () => {
    const w = await connectedGroup();
    const own = w.devices.get("own")!;
    const m1 = accountOf("m1");
    const message = await queued(own.db, "group.message.new", CONV, m1);
    const tail = await w.tailOf("own");
    await own.runtime.afterReport(CONV, {
      ...emptyReport(),
      departures: [{ userId: m1, rev: tail, how: "removed", link: null, atMs: w.clock, memberRole: "MEMBER" }],
    });
    // MUTATION (refused before the "back in the head" check): the re-added member's copy is lost.
    expect(await jobOf(own.db, message.peerJob)).toEqual({ state: "PLANNED", refusal: null });
  });
});

describe("refuseJobsToFormerMember", () => {
  it("refuses the group's and its rooms' member-only copies to that member alone, and makes their rows due", async () => {
    const w = new World();
    const db = w.devices.get("own")!.db;
    const m1 = accountOf("m1");
    const m2 = accountOf("m2");
    const GROUP = "g-1";
    const ROOM = "r-1";
    await db.execute(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by,
          created_at)
       VALUES ('room-1', ?, ?, 'Room', ?, '2026-11-22T10:00:00.000Z')`,
      [ROOM, GROUP, m2],
    );
    const inGroup = await queued(db, "group.reaction.set", GROUP, m1, "PARKED");
    const inRoom = await queued(db, "group.message.new", ROOM, m1);
    const elsewhere = await queued(db, "group.message.new", "g-other", m1);
    const toOther = await queued(db, "group.message.new", GROUP, m2);
    const keysAnswer = await queued(db, "group.message-keys", GROUP, m1);

    const refused = await db.runInTransaction(tx => refuseJobsToFormerMember(tx, [GROUP], m1));

    expect(refused).toBe(3);
    // MUTATION (the rooms dropped): the room's copy stays PLANNED.
    for (const j of [inGroup.peerJob, inRoom.peerJob, keysAnswer.peerJob]) {
      expect(await jobOf(db, j)).toEqual({ state: "REFUSED", refusal: JOB_REFUSAL_NOT_A_MEMBER });
    }
    for (const j of [elsewhere.peerJob, toOther.peerJob, inGroup.ownJob]) {
      expect(await jobOf(db, j)).toEqual({ state: "PLANNED", refusal: null });
    }
    // The parked row is due now, to settle on the refusal rather than at the next boot.
    // MUTATION (PENDING only): the parked row stays parked until a boot.
    expect(
      await db.get<{ status: string; attempts: number }>(
        `SELECT status, attempts FROM outbox WHERE outbox_id = ?`,
        [inGroup.outboxId],
      ),
    ).toEqual({ status: "PENDING", attempts: 0 });
  });
});
