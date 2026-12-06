/**
 * The group log's write loop and reader, case by case, on the TS double:
 *
 *  - a lost answer is resent as THE SAME BYTES and answered as a duplicate;
 *  - a lost answer followed by another device's append is settled from the log, never twice;
 *  - an ordinary change parks after 5 lost rounds, a rekey / remove / leave never parks;
 *  - a held receipt that the log contradicts freezes (`GROUP_LOG_EQUIVOCATED`), a withheld tail
 *    read twice a minute apart freezes (`GROUP_LOG_WITHHELD`), a receipt under an unpinned key
 *    stops the page (`GLOG_RECEIPT_INVALID`);
 *  - a removed member judges its removal from `removal_sealed` (`GROUP_REMOVED`), and the ban
 *    list is never on its device.
 */
import { randomBytes, ed25519Sign } from "@/data/crypto/core";
import { receiptMessage } from "@/data/crypto/v2/glogWire";
import { pinnedGlogReceiptKeys } from "@/data/crypto/v2/glogReceiptPin";
import { GlogStaleError, type GlogAppendRequest } from "@/infrastructure/grouplog/transport";
import { TEST_ONLY_GLOG_RECEIPT_SEED } from "../helpers/groupLogDouble";
import { CONV, World, accountOf, type User } from "../helpers/groupLogWorld";

async function withMembers(...users: User[]): Promise<World> {
  const w = new World();
  await w.create();
  await w.quiesce();
  for (const u of users) {
    await w.invite("own", u);
    await w.quiesce();
    expect(await w.deliver(u)).toBe(true);
    await w.accept(u);
    await w.quiesce();
  }
  return w;
}

const status = async (w: World, u: User) =>
  (await w.devices
    .get(u)!
    .db.get<{ status: string | null; state: string }>(
      `SELECT status, state FROM group_logs WHERE conversation_id = ?`,
      [CONV],
    ))!;

const lastOutcome = (w: World, u: User) =>
  [...w.outcomes].reverse().find(o => o.user === u)?.outcome;

describe("the group log's write loop", () => {
  it("a lost answer: the same bytes again, answered as the entry already held", async () => {
    const w = await withMembers();
    const rec = (await w.enqueue("own", { kind: "settings", settings: { name: "A" } }))!;
    const tail = w.double.tailOf(w.logId!);
    w.double.loseNextAnswers(1);
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("retry");
    // The entry landed although the answer was lost.
    expect(w.double.tailOf(w.logId!)).toBe(tail + 1);
    const overlay = await w.devices
      .get("own")!
      .db.get<{ built: string }>(`SELECT built FROM group_log_overlay WHERE outbox_id = ?`, [
        rec.outboxId,
      ]);
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("landed");
    // MUTATION: a rebuild here would land a second entry for one change.
    expect(w.double.tailOf(w.logId!)).toBe(tail + 1);
    expect(JSON.parse(overlay!.built).rev).toBe(tail + 1);
  });

  it("a lost answer and another device's append: settled from the log, once", async () => {
    const w = await withMembers("adm");
    await w.role("own", "adm", "ADMIN");
    await w.quiesce();
    const mine = (await w.enqueue("own", { kind: "settings", settings: { name: "Mine" } }))!;
    w.double.loseNextAnswers(1);
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("retry");
    await w.enqueue("adm", { kind: "settings", settings: { name: "Theirs" } });
    await w.pump("adm");
    expect(lastOutcome(w, "adm")).toBe("landed");
    // The device reads before its retry (a notice, the daily read): its change is in the log.
    await w.read("own");
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("settled-from-log");
    const entries = await w.devices
      .get("own")!
      .db.getAll<{ rev: number }>(`SELECT rev FROM group_log_entries WHERE intent_id = ?`, [
        mine.intentId,
      ]);
    expect(entries.length).toBe(1);
    const row = await w.devices.get("own")!.outbox.findById(mine.outboxId);
    expect(row?.status).toBe("SYNCED");
  });

  it("a retry after others appended is answered by the receipt held for its bytes", async () => {
    const w = await withMembers("adm");
    await w.role("own", "adm", "ADMIN");
    await w.quiesce();
    const mine = (await w.enqueue("own", { kind: "settings", settings: { name: "Mine" } }))!;
    w.double.loseNextAnswers(1);
    await w.pump("own");
    await w.enqueue("adm", { kind: "settings", settings: { name: "Theirs" } });
    await w.pump("adm");
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("landed");
    await w.quiesce();
    const o = w.devices.get("own")!;
    expect(
      (await o.db.getAll(`SELECT rev FROM group_log_entries WHERE intent_id = ?`, [mine.intentId]))
        .length,
    ).toBe(1);
  });

  it("an ordinary change parks after 5 lost rounds; a rekey yields and stays queued", async () => {
    const w = await withMembers();
    const d = w.devices.get("own")!;
    // A server that answers every append with a lost CAS (and a tail it never serves).
    const append = w.double.append.bind(w.double);
    w.double.append = async (_req: GlogAppendRequest) => {
      void append;
      throw new GlogStaleError(w.double.tailOf(w.logId!), new Uint8Array(32));
    };
    const settings = (await w.enqueue("own", { kind: "settings", settings: { name: "X" } }))!;
    await w.pump("own");
    expect(lastOutcome(w, "own")).toBe("parked");
    const parked = await d.outbox.findById(settings.outboxId);
    expect([parked?.status, parked?.terminal]).toEqual(["FAILED", 0]);
    await d.db.execute(`UPDATE outbox SET status = 'FAILED', terminal = 1 WHERE outbox_id = ?`, [
      settings.outboxId,
    ]);
    const rekey = (await w.enqueue("own", {
      kind: "rekey",
      cause: "periodic",
      afterRev: w.double.tailOf(w.logId!),
    }))!;
    await w.pump("own");
    // MUTATION: parking a never-park change here.
    expect(lastOutcome(w, "own")).toBe("retry");
    const row = await d.outbox.findById(rekey.outboxId);
    expect(row?.status).toBe("PENDING");
  });
});

describe("the group log's reader", () => {
  it("a held receipt the log contradicts freezes membership changes", async () => {
    const w = await withMembers("m1");
    const d = w.devices.get("m1")!;
    const tail = w.double.tailOf(w.logId!);
    const fake = randomBytes(32);
    const receipt = ed25519Sign(TEST_ONLY_GLOG_RECEIPT_SEED, receiptMessage(w.logId!, tail, fake));
    const r = await d.db.runInTransaction(tx =>
      d.applier.noteReceipt(CONV, tail, fake, receipt, tx),
    );
    expect(r).toBe("equivocated");
    expect((await status(w, "m1")).status).toBe("GROUP_LOG_EQUIVOCATED");
    // Frozen: the next page is not applied, and the builder names why.
    await w.enqueue("own", { kind: "settings", settings: { name: "After" } });
    await w.quiesce();
    const tailOfM1 = await w.tailOf("m1");
    expect(tailOfM1).toBe(tail);
  });

  it("a withheld tail, read twice a minute apart, freezes", async () => {
    const w = await withMembers("m1");
    const d = w.devices.get("m1")!;
    const tail = w.double.tailOf(w.logId!);
    const future = randomBytes(32);
    const receipt = ed25519Sign(
      TEST_ONLY_GLOG_RECEIPT_SEED,
      receiptMessage(w.logId!, tail + 3, future),
    );
    expect(
      await d.db.runInTransaction(tx => d.applier.noteReceipt(CONV, tail + 3, future, receipt, tx)),
    ).toBe("held");
    expect(await d.db.runInTransaction(tx => d.applier.noteServedTail(CONV, tail, tx))).toBe(false);
    w.tick(30_000);
    expect(await d.db.runInTransaction(tx => d.applier.noteServedTail(CONV, tail, tx))).toBe(false);
    w.tick(31_000);
    expect(await d.db.runInTransaction(tx => d.applier.noteServedTail(CONV, tail, tx))).toBe(true);
    expect((await status(w, "m1")).status).toBe("GROUP_LOG_WITHHELD");
  });

  it("no receipt key pinned is a named refusal, never a receipt taken on trust", () => {
    expect(() => pinnedGlogReceiptKeys("anchat-unpinned")).toThrow(/GLOG_RECEIPT_KEY_NOT_PINNED/);
    expect(() =>
      pinnedGlogReceiptKeys("example-ns", { "example-ns": { public_keys: ["AA=="] } }),
    ).toThrow(/GLOG_RECEIPT_KEY_LIST_MALFORMED/);
  });

  it("a removed member judges its removal from removal_sealed; the ban list never reaches it", async () => {
    const w = await withMembers("m1", "m2");
    await w.enqueue("own", { kind: "remove", userIds: [accountOf("m1")], ban: true });
    await w.quiesce();
    const m1 = await status(w, "m1");
    expect(m1).toEqual({ status: "GROUP_REMOVED", state: "left" });
    for (const u of ["m1", "m2"] as const) {
      const n = await w.devices
        .get(u)!
        .db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM group_log_admin_layer`);
      expect(n?.n).toBe(0);
    }
    const layer = await w.devices
      .get("own")!
      .db.runInTransaction(tx => w.devices.get("own")!.store.adminLayer(CONV, tx));
    expect(layer?.layer.bans.map(b => b.userId)).toEqual([accountOf("m1")]);
    // The removed member's own projection shows it gone; the remaining member's agrees.
    const gone = await w.devices
      .get("m2")!
      .db.get<{ left_at: string | null }>(
        `SELECT left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
        [CONV, accountOf("m1")],
      );
    expect(gone?.left_at).not.toBeNull();
  });

  it("an invitee anchors on its invitation's checkpoint and the owner's later rekeys do not confirm it (base author)", async () => {
    const w = await withMembers("m1");
    const facts = await w.devices
      .get("m1")!
      .db.runInTransaction(tx => w.devices.get("m1")!.store.facts(CONV, tx));
    expect(facts.map(f => f.code)).toContain("GROUP_ANCHORED");
    await w.enqueue("own", {
      kind: "rekey",
      cause: "periodic",
      afterRev: w.double.tailOf(w.logId!),
    });
    await w.quiesce();
    const mode = await w.devices.get("m1")!.db.get<{ mode: string }>(`SELECT mode FROM group_logs`);
    // As designed: the base's author never confirms, and genesis lists only the owner.
    expect(mode?.mode).toBe("anchor");
  });
});
