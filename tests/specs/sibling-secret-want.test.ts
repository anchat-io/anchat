/**
 * A phone added to an account that follows a
 * private group and opens nothing asks its siblings, once per state, and is read again when what
 * they hand GREW what it holds.
 *
 * - The follow that leaves the log with no head owes the state a judgement in its own transaction
 *   (`group_log_secret_wants`, migration 0327); the judgement queues ONE `group.secret-want` and
 *   takes the row in the same transaction. A restart between the two still asks.
 * - A sibling answers only a device the CURRENT VERIFIED own roster lists, with `secretsToHand`,
 *   to that device.
 * - Secrets that arrive for a log held with no head are held and the log is read again from its
 *   start, only when the held set grew: a replayed answer reads nothing again.
 * - The first held secret wins; a member secret that does not derive the publics the log records
 *   for this account is refused by name.
 *
 * Over the group log world (tests/helpers/groupLogWorld.ts): `m1` is a member of `own`'s group;
 * its new device is a second database of the same account (`siblingDevice`), `d3` on the roster.
 */
import { logger } from "@/infrastructure/logger";
import { readGroupLogControl, type GroupLogControl } from "@/infrastructure/grouplog/control";
import { KEYS_ENTRY_DELAY_MAX_MS } from "@/infrastructure/grouplog/GroupLogMemberKeys";
import { emptyPeer } from "@/infrastructure/grouplog/GroupLogStore";
import type { Tx } from "@/infrastructure/db";
import { readFileSync } from "fs";
import { join } from "path";
import { accountOf, CONV, World, type Device } from "../helpers/groupLogWorld";

const EVENT_ID = "e".repeat(32);
type SecretControl = Extract<GroupLogControl, { type: "group.secret" }>;

/** m1 a member; its sibling `d2` revoked; its draw (k = 1) recorded, the admins' rekey not landed. */
async function memberAfterUnrekeyedDraw() {
  const w = new World();
  await w.create();
  await w.quiesce();
  await w.invite("own", "m1");
  await w.quiesce();
  expect(await w.deliver("m1")).toBe(true);
  await w.accept("m1");
  await w.quiesce();
  const m1 = w.devices.get("m1")!;
  await w.revokeSibling("m1");
  w.tick(KEYS_ENTRY_DELAY_MAX_MS + 1);
  while (await w.pump("m1"));
  return { w, m1 };
}

/** Every own-device control a device sends while `work` runs, as `{type, fields, toDevice}`. */
async function sentBy<T>(
  d: Device,
  work: () => Promise<T>,
): Promise<{ result: T; sent: Array<{ type: string; f: Record<string, unknown>; to?: string }> }> {
  const sent: Array<{ type: string; f: Record<string, unknown>; to?: string }> = [];
  const spy = jest
    .spyOn(d.peers, "sendToOwnDevices")
    .mockImplementation(async (_tx, type, f, opts) => {
      sent.push({ type, f, to: opts.toDevice });
    });
  try {
    return { result: await work(), sent };
  } finally {
    spy.mockRestore();
  }
}

const asSecret = (f: Record<string, unknown>) =>
  readGroupLogControl("group.secret", { ...f, event_id: EVENT_ID }) as SecretControl;

/** What m1's device hands a new device, cut to the recorded counter alone (the round's build). */
async function recordedOnlyHandOver(m1: Device): Promise<SecretControl> {
  const { sent } = await sentBy(m1, () =>
    m1.db.runInTransaction(tx => m1.memberKeys.handToNewSibling(CONV, "d3", tx as unknown as Tx)),
  );
  const control = asSecret(sent[0].f);
  return { ...control, secrets: control.secrets.filter(s => s.k === 1) };
}

const headOf = (d: Device) =>
  d.db.runInTransaction(async tx => (await d.store.load(CONV, tx as unknown as Tx))?.head ?? null);
const owedRows = (d: Device) =>
  d.db.raw.prepare(`SELECT conversation_id, held, reread FROM group_log_secret_wants`).all();
const conversationRow = (d: Device) =>
  d.db.raw.prepare(`SELECT conversation_type FROM conversations WHERE conversation_id = ?`).get(CONV);
const memberSecrets = (d: Device) =>
  d.db.raw
    .prepare(
      `SELECT key_counter AS k, secret FROM group_log_member_secrets WHERE kind = 'member' ORDER BY key_counter`,
    )
    .all() as Array<{ k: number; secret: string }>;

/** The new device of m1's account follows the control from `d1` and runs its jobs. */
async function unopenedNewDevice() {
  const { w, m1 } = await memberAfterUnrekeyedDraw();
  const control = await recordedOnlyHandOver(m1);
  const { device, after } = w.siblingDevice("m1");
  w.rosters.next("m1", ["d1", "d3"]);
  const run = async () => {
    for (let job = after.shift(); job; job = after.shift()) await job();
  };
  const { sent } = await sentBy(device, async () => {
    await device.db.runInTransaction(tx =>
      device.runtime.onControl({ userId: accountOf("m1"), deviceId: "d1" }, control, tx as never),
    );
    await run();
  });
  return { w, m1, device, after, run, control, sent };
}

/** m1's device answers the new device's want (as d3) and the answer is delivered to it. */
async function answer(m1: Device, device: Device, run: () => Promise<void>, k: number) {
  const { result, sent } = await sentBy(m1, () =>
    m1.db.runInTransaction(tx =>
      m1.memberKeys.onWant({ userId: m1.account, deviceId: "d3" }, CONV, k, tx as unknown as Tx),
    ),
  );
  expect(result).toBe(true);
  expect(sent).toHaveLength(1);
  const control = asSecret(sent[0].f);
  await deliver(device, control, run);
  return { control, to: sent[0].to };
}

async function deliver(device: Device, control: SecretControl, run: () => Promise<void>) {
  return sentBy(device, async () => {
    await device.db.runInTransaction(tx =>
      device.runtime.onControl({ userId: device.account, deviceId: "d1" }, control, tx as never),
    );
    await run();
  });
}

afterEach(() => jest.restoreAllMocks());

describe("an unopened follow asks its siblings once, and their answer opens the group", () => {
  it("unopened → one want → the answer → read again → opened, with the GROUP conversation", async () => {
    const { m1, device, run, sent } = await unopenedNewDevice();
    expect(await headOf(device)).toBeNull();
    // MUTATION (`judgeSecretWant` asks nothing): no want — the phone waits for ever.
    const wants = sent.filter(s => s.type === "group.secret-want");
    expect(wants).toHaveLength(1);
    expect(wants[0].f).toMatchObject({ k: 1 });
    // The one ask of this state took its row in the transaction that queued it.
    // MUTATION (the row kept after the ask): the next pass asks the same state again.
    expect(owedRows(device)).toEqual([]);
    const again = await sentBy(device, () => device.runtime.secretWantsOwed());
    expect(again.sent).toEqual([]);

    const rewind = jest.spyOn(device.store, "rewindReading");
    const { control, to } = await answer(m1, device, run, 1);
    // To the asking device alone, with what opens the log there.
    expect(to).toBe("d3");
    expect(control.secrets.map(s => `${s.kind}:${s.k}`)).toEqual(["member:1", "member:0"]);
    // MUTATION (read on from the tail, not from the start): every NO_KEY entry stays unread.
    expect(rewind).toHaveBeenCalledTimes(1);
    const head = await headOf(device);
    expect(head).not.toBeNull();
    expect(head!.link.members.some(m => m.userId === accountOf("m1"))).toBe(true);
    expect(conversationRow(device)).toEqual({ conversation_type: "GROUP" });
    expect(owedRows(device)).toEqual([]);
  });

  it("a replayed or duplicate answer reads nothing again", async () => {
    const { m1, device, run, control } = await unopenedNewDevice();
    const rewind = jest.spyOn(device.store, "rewindReading");
    // The original hand-over again, to the log held with no head: nothing new held.
    // MUTATION (re-read on every `group.secret`): the log is rewound and read again.
    const replay = await deliver(device, control, run);
    expect(rewind).not.toHaveBeenCalled();
    expect(owedRows(device)).toEqual([]);
    expect(replay.sent).toEqual([]);
    // The real answer opens it; the same answer again reads nothing.
    const { control: real } = await answer(m1, device, run, 1);
    expect(rewind).toHaveBeenCalledTimes(1);
    await deliver(device, real, run);
    expect(rewind).toHaveBeenCalledTimes(1);
    expect(owedRows(device)).toEqual([]);
  });

  it("a restart between the unopened read and the want still sends it", async () => {
    const { w, m1 } = await memberAfterUnrekeyedDraw();
    const control = await recordedOnlyHandOver(m1);
    const { device, after } = w.siblingDevice("m1");
    w.rosters.next("m1", ["d1", "d3"]);
    await device.db.runInTransaction(tx =>
      device.runtime.onControl({ userId: accountOf("m1"), deviceId: "d1" }, control, tx as never),
    );
    // The process dies in the read that follows the follow's commit: no judgement ran.
    jest.spyOn(device.reader, "catchUp").mockRejectedValueOnce(new Error("killed"));
    for (let job = after.shift(); job; job = after.shift()) await job().catch(() => undefined);
    // MUTATION (not owed in the follow's transaction): nothing written, nothing ever asked.
    expect(owedRows(device)).toEqual([{ conversation_id: CONV, held: "member:1", reread: 0 }]);
    // The next start's pass reads on, judges it unopened and asks once.
    const { sent } = await sentBy(device, () => device.runtime.secretWantsOwed());
    expect(sent.filter(s => s.type === "group.secret-want")).toHaveLength(1);
    expect(owedRows(device)).toEqual([]);
    const later = await sentBy(device, () => device.runtime.secretWantsOwed());
    expect(later.sent).toEqual([]);
  });
});

describe("a want is answered only for a device on the current verified own roster", () => {
  it("a device the roster does not list is handed nothing, by name", async () => {
    const { m1 } = await memberAfterUnrekeyedDraw();
    const warn = jest.spyOn(logger, "warn");
    // m1's roster after the revocation lists d1 alone: the revoked d2 asks.
    const { result, sent } = await sentBy(m1, () =>
      m1.db.runInTransaction(tx =>
        m1.memberKeys.onWant({ userId: m1.account, deviceId: "d2" }, CONV, 1, tx as unknown as Tx),
      ),
    );
    // MUTATION (no roster check): the removed device is handed the group's secrets.
    expect(result).toBe(false);
    expect(sent).toEqual([]);
    expect(warn).toHaveBeenCalledWith("glog.secret_want_refused", {
      reason: "GROUP_SECRET_WANT_NOT_ON_ROSTER",
    });
  });
});

describe("the first held secret wins", () => {
  it("other bytes for a held (kind, k) are refused by name and the held one kept", async () => {
    const { device, run, control } = await unopenedNewDevice();
    const before = memberSecrets(device);
    expect(before.map(r => r.k)).toEqual([1]);
    const rewind = jest.spyOn(device.store, "rewindReading");
    const warn = jest.spyOn(logger, "warn");
    const other = {
      ...control,
      secrets: [{ kind: "member" as const, k: 1, ms: new Uint8Array(32).fill(7) }],
    };
    await deliver(device, other, run);
    // MUTATION (replaced): the sibling's other bytes take the counter this device holds.
    expect(memberSecrets(device)).toEqual(before);
    expect(warn).toHaveBeenCalledWith("glog.secret_refused", {
      reason: "GROUP_SECRET_CONFLICT",
      kind: "member",
      k: 1,
    });
    expect(rewind).not.toHaveBeenCalled();
  });

  it("at the recorded counter, a secret that does not derive the record is refused; one that does replaces a losing draw", async () => {
    const { m1, device, run } = await unopenedNewDevice();
    const { control: real } = await answer(m1, device, run, 1);
    expect(await headOf(device)).not.toBeNull();
    const realK1 = memberSecrets(device).find(r => r.k === 1)!.secret;
    // A losing draw held at the recorded counter: bytes that do not derive the record.
    device.db.raw
      .prepare(
        `UPDATE group_log_member_secrets SET secret = ? WHERE kind = 'member' AND key_counter = 1`,
      )
      .run(Buffer.from(new Uint8Array(32).fill(9)).toString("base64"));
    const warn = jest.spyOn(logger, "warn");
    const wrong = {
      ...real,
      secrets: [{ kind: "member" as const, k: 1, ms: new Uint8Array(32).fill(5) }],
    };
    await deliver(device, wrong, run);
    // MUTATION (not judged against the record): refused as a conflict, never by this name.
    expect(warn).toHaveBeenCalledWith("glog.secret_refused", {
      reason: "GROUP_SECRET_NOT_RECORDED",
      k: 1,
    });
    // The sibling's real one derives the record: the losing draw gives way.
    await deliver(device, real, run);
    expect(memberSecrets(device).find(r => r.k === 1)!.secret).toBe(realK1);
  });
});

describe("a log held as an invitee is never rewound", () => {
  it("secrets that grew its set are held, and the read again is refused by name", async () => {
    const { m1, device, run } = await unopenedNewDevice();
    // The log is held as an invitee would hold it: its own invite's join floor (`beginAsInvitee`).
    await device.db.runInTransaction(tx =>
      device.store.putPeer(
        CONV,
        { ...emptyPeer(device.account), inviteRev: 1 },
        tx as unknown as Tx,
      ),
    );
    const rewind = jest.spyOn(device.store, "rewindReading");
    const warn = jest.spyOn(logger, "warn");
    await answer(m1, device, run, 1);
    // MUTATION (no invitee check): the invitee's anchor reading is rewound from the oldest entry.
    expect(rewind).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("glog.secret_reread_refused", {
      conversation_id: CONV,
      reason: "GROUP_SECRET_REREAD_INVITEE",
    });
    expect(owedRows(device)).toEqual([]);
    expect(memberSecrets(device).map(r => r.k)).toEqual([0, 1]);
  });
});

describe("the owed pass runs where a restart reaches it", () => {
  const src = (f: string) => readFileSync(join(__dirname, "../..", f), "utf8");
  it("at the group-log stack's attach, not behind the unlock, and in the daily duties", () => {
    const root = src("src/infrastructure/CompositionRoot.ts");
    // MUTATION (the attach call removed): an owed want waits a day for the daily pass.
    const at = root.indexOf('"glog.secret_wants_owed_at_attach"');
    expect(at).toBeGreaterThan(-1);
    const call = root.slice(at, at + 200);
    expect(call).toContain("await stack.runtime.secretWantsOwed();");
    // Not gated on the history vault: nothing of it waits for the unlock.
    const before = root.slice(Math.max(0, at - 400), at);
    expect(before).not.toMatch(/isOpen\(\)\)\s*\{\s*lifetime\.run\($/);
    expect(src("src/infrastructure/grouplog/wiring.ts")).toContain(
      '["secret_wants", () => this.deps.stack.runtime.secretWantsOwed()]',
    );
  });
});
