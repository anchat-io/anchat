/**
 * A sibling's `group.secret` is kept until its log is followed. It used to live only
 * in the after-commit job's closure (`glog.follow_as_sibling`): the deposit was consumed with the
 * apply, so a process killed before the follow ended never followed the group on this device.
 *
 * Now the control's apply keeps every field sealed whole under the device's own seal
 * (`group_log_sibling_follows`, migration 0304); the job follows and deletes the row in its own
 * transaction, only while it is still the row followed; the group log duties' start follows every
 * row left (`followKeptSiblings`, through the same single flight); a row whose sender the own
 * roster no longer lists, or older than 30 days, is dropped by name; an erase owed holds it.
 *
 * Over the group log world (tests/helpers/groupLogWorld.ts): `m2`'s device is `d1`, its account's
 * roster lists `d1` and `d2`, and the group is created by `own` without `m2`.
 */
import { logger } from "@/infrastructure/logger";
import {
  SIBLING_FOLLOW_KEEP_MS,
  type SiblingFollowKept,
  type SiblingSecret,
} from "@/infrastructure/grouplog/GroupLogRuntime";
import type { Tx } from "@/infrastructure/db";
import { CONV, World, type Device } from "../helpers/groupLogWorld";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

async function setUp() {
  const w = new World();
  await w.create();
  await w.quiesce();
  const m2 = w.devices.get("m2")!;
  const secret: SiblingSecret = {
    logId: w.logId!,
    secrets: [{ kind: "member", k: 0, ms: fill(32, 9) }],
    ownerRoots: [],
  };
  return { w, m2, secret };
}

/** The control as `d2` of m2's account deposits it, applied in its own transaction. */
async function applyControl(w: World, m2: Device, secret: SiblingSecret, from = "d2") {
  await m2.db.runInTransaction(tx =>
    m2.runtime.onControl(
      { userId: m2.account, deviceId: from },
      { type: "group.secret", ...secret, conversationId: CONV },
      tx as never,
    ),
  );
  return w.afterQueues.get("m2")!.splice(0);
}

const keptRows = (m2: Device) =>
  m2.db.raw.prepare(`SELECT * FROM group_log_sibling_follows`).all() as Array<{
    conversation_id: string;
    from_device_id: string;
    sealed: string;
    received_ms: number;
  }>;

const follows = (m2: Device) => m2.db.runInTransaction(tx => m2.store.load(CONV, tx as never));

const keep = (m2: Device, secret: SiblingSecret, from = "d2") =>
  m2.db.runInTransaction(tx => m2.runtime.keepSiblingSecret(CONV, from, secret, tx as never));

afterEach(() => jest.restoreAllMocks());

describe("a sibling's secret is kept in the apply's transaction", () => {
  it("killed between the commit and the job: the duties' next start follows the group", async () => {
    const { w, m2, secret } = await setUp();
    const jobs = await applyControl(w, m2, secret);
    expect(jobs).toHaveLength(1);
    // The process dies here: the job never runs, the runtime's memory is gone.
    // Kept sealed, never in the clear.
    const [row] = keptRows(m2);
    expect(row).toMatchObject({ conversation_id: CONV, from_device_id: "d2" });
    expect(row.sealed).not.toContain(Buffer.from(secret.secrets[0].ms).toString("base64"));
    expect(await follows(m2)).toBeNull();

    // MUTATION: held only in the job's closure — nothing is kept and the group is never followed.
    expect(await m2.runtime.followKeptSiblings()).toBe(1);
    expect(await follows(m2)).not.toBeNull();
    // Deleted by the follow, in its own transaction.
    expect(keptRows(m2)).toEqual([]);
  });

  it("the boot pass while the job's follow is in its read joins it: one follow", async () => {
    const { w, m2, secret } = await setUp();
    const jobs = await applyControl(w, m2, secret);
    const put = jest.spyOn(m2.store, "putSecret");
    // The job's follow held in its log read (between its two transactions).
    const real = w.double.read.bind(w.double);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let inRead!: () => void;
    const reading = new Promise<void>(r => (inRead = r));
    jest.spyOn(w.double, "read").mockImplementationOnce(async (...a) => {
      inRead();
      await gate;
      return real(...a);
    });
    const job = jobs[0]();
    await reading;
    // The pass hands its row to the single flight while the job's follow is still in its read.
    const original = m2.runtime.followSibling.bind(m2.runtime);
    let joined!: () => void;
    const handed = new Promise<void>(r => (joined = r));
    jest.spyOn(m2.runtime, "followSibling").mockImplementation((conv, f) => {
      const p = original(conv, f);
      joined();
      return p;
    });
    const pass = m2.runtime.followKeptSiblings();
    // Handed to the single flight (or, were the pass to follow on its own, done) — then the read ends.
    await Promise.race([handed, pass]);
    release();
    await Promise.all([job, pass]);
    // MUTATION: the pass calls followAsSibling directly (not the single flight) AND the bar's row
    //   compare skipped — the group is followed twice (either one alone keeps it to one).
    expect(put).toHaveBeenCalledTimes(1);
    expect(keptRows(m2)).toEqual([]);
  });

  it("a boot pass that read the row before the job deleted it follows nothing more", async () => {
    const { w, m2, secret } = await setUp();
    const jobs = await applyControl(w, m2, secret);
    const [row] = keptRows(m2);
    await jobs[0]();
    expect(await follows(m2)).not.toBeNull();
    const put = jest.spyOn(m2.store, "putSecret");
    const info = jest.spyOn(logger, "info");
    // The pass's stale copy of the row, handed over after the job settled it.
    await m2.runtime.followSibling(CONV, {
      ...secret,
      fromDeviceId: row.from_device_id,
      sealed: row.sealed,
      receivedMs: row.received_ms,
    });
    // MUTATION: the bar's row compare skipped — the group is followed (its secret put) twice.
    expect(put).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("glog.sibling_follow", {
      conversation_id: CONV,
      outcome: "settled",
    });
  });
});

describe("what drops a kept secret, and what holds it", () => {
  it("a sibling the own roster no longer lists: its row is dropped by name", async () => {
    const { w, m2, secret } = await setUp();
    await applyControl(w, m2, secret);
    w.rosters.next("m2", ["d1"]);
    const info = jest.spyOn(logger, "info");
    await m2.runtime.followKeptSiblings();
    // MUTATION: the roster not read — a removed device's secret starts a log here.
    expect(await follows(m2)).toBeNull();
    expect(keptRows(m2)).toEqual([]);
    expect(info).toHaveBeenCalledWith("glog.sibling_follow_dropped", {
      conversation_id: CONV,
      why: "sibling_revoked",
    });
  });

  it("an erase of the conversation owed: the follow waits, the row is kept", async () => {
    const { w, m2, secret } = await setUp();
    await applyControl(w, m2, secret);
    m2.db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at) VALUES (?, ?, 'left', '')`,
      )
      .run(CONV, m2.account);
    const info = jest.spyOn(logger, "info");
    await m2.runtime.followKeptSiblings();
    // MUTATION: not waited for — the erase would take what the follow writes.
    expect(await follows(m2)).toBeNull();
    expect(keptRows(m2)).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("glog.sibling_follow_waiting", {
      conversation_id: CONV,
      why: "erase_owed",
    });
  });

  it("a row older than 30 days is dropped by name at the pass", async () => {
    const { w, m2, secret } = await setUp();
    await applyControl(w, m2, secret);
    w.tick(SIBLING_FOLLOW_KEEP_MS + 1);
    const info = jest.spyOn(logger, "info");
    expect(await m2.runtime.followKeptSiblings()).toBe(0);
    // MUTATION: no bound — a secret nothing can follow is kept for ever.
    expect(keptRows(m2)).toEqual([]);
    expect(info).toHaveBeenCalledWith("glog.sibling_follow_dropped", {
      conversation_id: CONV,
      why: "expired",
    });
  });

  it("a row that does not open under the own seal is dropped by name", async () => {
    const { w, m2, secret } = await setUp();
    await applyControl(w, m2, secret);
    m2.db.raw.prepare(`UPDATE group_log_sibling_follows SET sealed = 'not-ours'`).run();
    const warn = jest.spyOn(logger, "warn");
    await m2.runtime.followKeptSiblings();
    // MUTATION: kept on a failed open — a row that never opens is tried on every pass for 30 days.
    expect(keptRows(m2)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "glog.sibling_follow_dropped",
      expect.objectContaining({ conversation_id: CONV, why: "unsealable" }),
    );
  });
});

describe("a newer secret survives an older follow", () => {
  it("an older follow settles without touching the newer row", async () => {
    const { w, m2, secret } = await setUp();
    const older: SiblingFollowKept = await keep(m2, secret);
    w.tick(1_000);
    const newerSecret = {
      ...secret,
      secrets: [{ kind: "member" as const, k: 0, ms: fill(32, 10) }],
    };
    const newer = await keep(m2, newerSecret);
    // An older secret never replaces a newer row.
    // MUTATION: replaced whatever its age (putSiblingFollow) — the older one takes the newer's place.
    w.tick(-2_000);
    await keep(m2, secret);
    w.tick(2_000);
    expect(keptRows(m2)).toEqual([
      expect.objectContaining({ sealed: newer.sealed, received_ms: newer.receivedMs }),
    ]);
    const put = jest.spyOn(m2.store, "putSecret");
    // MUTATION: the bar's row compare skipped — the older secret is followed and the newer is
    //   never put.
    expect(await m2.runtime.followAsSibling(CONV, { ...secret, ...older })).toBe("settled");
    expect(put).not.toHaveBeenCalled();
    expect(keptRows(m2)).toHaveLength(1);
    // The newer one is followed with its own secret.
    await m2.runtime.followKeptSiblings();
    expect(put).toHaveBeenCalledWith(
      CONV,
      "member",
      0,
      newerSecret.secrets[0].ms,
      expect.anything(),
    );
    expect(keptRows(m2)).toEqual([]);
  });

  it("the delete names the row: an older follow's delete leaves a newer row", async () => {
    const { w, m2, secret } = await setUp();
    const older = await keep(m2, secret);
    w.tick(1_000);
    await keep(m2, { ...secret, secrets: [{ kind: "member", k: 0, ms: fill(32, 10) }] });
    const deleted = await m2.db.runInTransaction(tx =>
      m2.store.deleteSiblingFollow({ conversationId: CONV, ...older }, tx as unknown as Tx),
    );
    // MUTATION: deleted by conversation alone — the newer secret goes with the older follow.
    expect(deleted).toBe(false);
    expect(keptRows(m2)).toHaveLength(1);
  });
});

describe("a key's ask after a restart (readForKey)", () => {
  it("loads the kept row when nothing is held in memory, and follows it", async () => {
    const { w, m2, secret } = await setUp();
    await applyControl(w, m2, secret);
    expect(m2.runtime.holdsSiblingFollow(CONV)).toBe(false);
    const info = jest.spyOn(logger, "info");
    await m2.runtime.readForKey(CONV);
    // MUTATION: the kept row not read — the key waits on a log nothing starts.
    expect(info).toHaveBeenCalledWith("glog.read_for_key_follow", {
      conversation_id: CONV,
      via: "sibling_kept",
    });
    expect(await follows(m2)).not.toBeNull();
    expect(keptRows(m2)).toEqual([]);
  });
});
