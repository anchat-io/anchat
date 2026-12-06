/**
 * An iPhone added by link to an account that is a plain MEMBER of two
 * private groups never showed them.
 *
 * Before it was added, the account's other device saw a sibling revoked and drew a new member
 * secret (k = 1) in each group, then recorded it in the log (`keys`). The rekey that entry calls
 * for is an admin's; until it lands, the log's current generation is still wrapped to
 * k = 0. The hand-over to the new device carried ONE secret, the recorded counter (k = 1): the
 * new device started the log, opened nothing (every entry unread, NO_KEY), had no head and so no
 * group — and still said "followed".
 *
 * Now every `group.secret` carries what opens the log (`secretsToHand`): the recorded counter AND
 * the secret whose wrap opened the current generation; the new device holds each before its read.
 * And a follow that opened nothing is its own outcome, a warning (`followed_unopened`), with what
 * stayed unread.
 *
 * Over the group log world (tests/helpers/groupLogWorld.ts): `m1` is a member of `own`'s group;
 * its new device is a second database of the same account (`siblingDevice`), `d3` on the roster.
 */
import { logger } from "@/infrastructure/logger";
import { readGroupLogControl, type GroupLogControl } from "@/infrastructure/grouplog/control";
import { KEYS_ENTRY_DELAY_MAX_MS } from "@/infrastructure/grouplog/GroupLogMemberKeys";
import type { Tx } from "@/infrastructure/db";
import { accountOf, CONV, World, type Device } from "../helpers/groupLogWorld";

const EVENT_ID = "e".repeat(32);

/**
 * m1 a member; then its sibling `d2` revoked: m1's device draws k = 1 and its `keys` entry lands.
 * No admin's duties run after it, so the rekey the entry calls for has not landed.
 */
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

  // The state of the round's phone: the log records k = 1 for the account, the current generation
  // was opened with k = 0, and both are held there.
  const state = await m1.db.runInTransaction(async tx => {
    const s = (await m1.store.load(CONV, tx))!;
    const t = tx as unknown as Tx;
    return {
      recorded: (await m1.store.memberKeys(CONV, t)).get(m1.account)?.keyCounter,
      opener: (({ tokenBase, keyCounter }) => `${tokenBase}:${keyCounter}`)(
        (await m1.store.genKeys(CONV, t)).get(s.setGen!)!,
      ),
      held: (await m1.store.secrets(CONV, t))
        .filter(x => x.kind === "member")
        .map(x => x.keyCounter),
    };
  });
  expect(state).toEqual({ recorded: 1, opener: "member:0", held: [0, 1] });
  return { w, m1 };
}

/** What m1's device hands its new device (`handToNewSibling`), as the control the device reads. */
async function handOver(m1: Device): Promise<Extract<GroupLogControl, { type: "group.secret" }>> {
  const sent: Array<Record<string, unknown>> = [];
  const send = jest.spyOn(m1.peers, "sendToOwnDevices").mockImplementation(async (_tx, type, f) => {
    if (type === "group.secret") sent.push(f);
  });
  const handed = await m1.db.runInTransaction(tx =>
    m1.memberKeys.handToNewSibling(CONV, "d3", tx as unknown as Tx),
  );
  send.mockRestore();
  expect(handed).toBe(true);
  expect(sent).toHaveLength(1);
  return readGroupLogControl("group.secret", { ...sent[0], event_id: EVENT_ID }) as Extract<
    GroupLogControl,
    { type: "group.secret" }
  >;
}

/** The new device of m1's account takes the control from `d1` and runs its follow. */
async function followOnNewDevice(w: World, control: GroupLogControl) {
  const { device, after } = w.siblingDevice("m1");
  w.rosters.next("m1", ["d1", "d3"]);
  await device.db.runInTransaction(tx =>
    device.runtime.onControl({ userId: accountOf("m1"), deviceId: "d1" }, control, tx as never),
  );
  for (const job of after.splice(0)) await job();
  const head = await device.db.runInTransaction(
    async tx => (await device.store.load(CONV, tx as unknown as Tx))?.head ?? null,
  );
  const conversation = device.db.raw
    .prepare(`SELECT conversation_type FROM conversations WHERE conversation_id = ?`)
    .get(CONV);
  return { device, head, conversation };
}

afterEach(() => jest.restoreAllMocks());

describe("a phone added after a member's draw opens the group", () => {
  it("the hand-over carries the recorded counter and the one that opened the current generation", async () => {
    const { m1 } = await memberAfterUnrekeyedDraw();
    const control = await handOver(m1);
    // MUTATION: the recorded counter alone (`secretsToHand` adds no opener) — [member:1].
    expect(control.secrets.map(s => `${s.kind}:${s.k}`)).toEqual(["member:1", "member:0"]);
  });

  it("the new device opens the log, projects the group and says it followed", async () => {
    const { w, m1 } = await memberAfterUnrekeyedDraw();
    const control = await handOver(m1);
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    const { device, head, conversation } = await followOnNewDevice(w, control);
    // MUTATION: the recorded counter alone — no head, no conversation: the phone shows no group.
    // MUTATION: only the first secret of the list held by the follow — the same.
    expect(head).not.toBeNull();
    expect(conversation).toEqual({ conversation_type: "GROUP" });
    expect(head!.link.members.some(m => m.userId === accountOf("m1"))).toBe(true);
    expect(info).toHaveBeenCalledWith("glog.sibling_follow", {
      conversation_id: CONV,
      outcome: "followed",
    });
    expect(warn).not.toHaveBeenCalledWith("glog.sibling_follow", expect.anything());
    // Both secrets held: the rekey to come (wrapped to k = 1) opens on this device too.
    const held = device.db.raw
      .prepare(`SELECT kind, key_counter FROM group_log_member_secrets WHERE kind = 'member'`)
      .all();
    expect(held).toEqual([
      { kind: "member", key_counter: 0 },
      { kind: "member", key_counter: 1 },
    ]);
  });
});

describe("a follow that opened nothing is said as such, never as followed", () => {
  it("handed the recorded counter alone: followed_unopened, a warning, with what stayed unread", async () => {
    const { w, m1 } = await memberAfterUnrekeyedDraw();
    const control = await handOver(m1);
    // What the round's build handed: the recorded counter alone.
    const recordedOnly = { ...control, secrets: control.secrets.filter(s => s.k === 1) };
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    const { head, conversation } = await followOnNewDevice(w, recordedOnly);
    expect(head).toBeNull();
    expect(conversation).toBeUndefined();
    // MUTATION: "followed" regardless — the phone that shows no group says it followed it.
    expect(warn).toHaveBeenCalledWith("glog.sibling_follow", {
      conversation_id: CONV,
      outcome: "followed_unopened",
    });
    expect(info).not.toHaveBeenCalledWith("glog.sibling_follow", expect.anything());
    const detail = warn.mock.calls.find(c => c[0] === "glog.sibling_follow_unopened")?.[1] as
      { conversation_id: string; no_key: number; entries: number; secrets: string[] } | undefined;
    expect(detail).toMatchObject({ conversation_id: CONV, secrets: ["member:1"] });
    expect(detail!.no_key).toBeGreaterThan(0);
    expect(detail!.no_key).toBeLessThanOrEqual(detail!.entries);
  });
});

describe("a sibling past the rekey does not take back what it pruned", () => {
  it("a secret below the one that opened its current generation is not held again", async () => {
    const { w, m1 } = await memberAfterUnrekeyedDraw();
    const control = await handOver(m1);
    // The admins' rekey lands: m1's device opens the new generation with k = 1 and prunes k = 0.
    await w.quiesce();
    const memberSecrets = () =>
      m1.db.raw
        .prepare(`SELECT key_counter FROM group_log_member_secrets WHERE kind = 'member'`)
        .all()
        .map(r => (r as { key_counter: number }).key_counter);
    expect(memberSecrets()).toEqual([1]);
    // A sibling still behind the rekey hands both (its draw, its hand-over): k = 0 stays gone.
    await m1.db.runInTransaction(tx =>
      m1.runtime.onControl({ userId: m1.account, deviceId: "d1" }, control, tx as never),
    );
    // MUTATION: held regardless (`holdSecrets` without its floor) — [0, 1]: forward secrecy undone.
    expect(memberSecrets()).toEqual([1]);
  });
});
