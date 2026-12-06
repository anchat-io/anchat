/**
 * A vanishing account takes itself out of every private group it is in:
 * the owner deletes (the owner cannot leave, and a hand-over needs the heir's offer
 * and both accounts' words, which a vanish cannot gather), a member or an admin leaves, an
 * invitation is declined. Each is ONE change on the group's log, collected as a child of the
 * vanish (it waits for them, bounded).
 */
import { leaveGroupsBeforeVanish } from "@/core/use-cases/groups/vanishProof";
import { genesis, member, next, sign, world } from "../helpers/groupFixtures";
import { heldAs, queuedChanges } from "../helpers/privateGroupRuntime";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const outboxIds = () =>
  (
    db.raw.prepare(`SELECT outbox_id FROM outbox ORDER BY rowid`).all() as Array<{
      outbox_id: string;
    }>
  ).map(r => r.outbox_id);
const kinds = () => queuedChanges(db).map(c => c.kind);

const run = (rt: Awaited<ReturnType<typeof heldAs>>) =>
  db.runInTransaction(tx => leaveGroupsBeforeVanish(rt, tx as never));

describe("the vanishing owner", () => {
  it("deletes the group: one change, the vanish's child", async () => {
    const rt = await heldAs(db, "own", world().chain);
    const r = await run(rt);
    expect(r).toMatchObject({ deleted: 1, left: 0, declined: 0 });
    // MUTATION: the owner leaves — the log's rule refuses the owner's leave for ever.
    expect(kinds()).toEqual(["delete"]);
    // MUTATION: the ids not collected — the vanish would not wait for them.
    expect(r.outboxIds).toEqual(outboxIds());
  });
});

describe("a vanishing member that owns nothing", () => {
  it("a plain member and an admin each queue a leave", async () => {
    for (const self of ["mem", "adm"]) {
      db.close();
      db = makeTestDb();
      const rt = await heldAs(db, self, world().chain);
      const r = await run(rt);
      expect(r).toMatchObject({ deleted: 0, left: 1, declined: 0 });
      expect(kinds()).toEqual(["leave"]);
      expect(r.outboxIds).toEqual(outboxIds());
    }
  });

  it("an invitation is declined", async () => {
    const g = genesis("own");
    const gs = await import("@/data/crypto/v2/groupRules").then(m => m.groupStateOf(g));
    const invite = next(gs, "invite", "own", d =>
      d.members.push(member("me", "MEMBER", "INVITED")),
    );
    const rt = await heldAs(db, "me", [sign(g), sign(invite)]);
    expect(await run(rt)).toMatchObject({ deleted: 0, left: 0, declined: 1 });
    expect(kinds()).toEqual(["decline"]);
  });

  it("running twice queues nothing the second time", async () => {
    const rt = await heldAs(db, "mem", world().chain);
    await run(rt);
    const n = outboxIds().length;
    // MUTATION: no check of what is queued — the vanish queues a second leave.
    expect(await run(rt)).toMatchObject({ left: 0 });
    expect(outboxIds()).toHaveLength(n);
  });
});
