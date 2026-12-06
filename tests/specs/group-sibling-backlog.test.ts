/**
 * A device of the account that reads nothing while its group is made (the phone switched to
 * another account) comes back to a backlog: the account's other device's `group.secret`
 * (what makes this device follow the new group's log) and, behind it, every message of the
 * group's first hours. The follow reads the log over the network AFTER the backlog's page
 * commits, so the messages are opened while this device holds no state of the group at all.
 * They must wait for the log, never be refused as a group this device does not know: the
 * mailbox keeps no second copy, so a refused message is lost for good on this device.
 *
 * REAL: the group log world (`groupLogWorld.ts`: the account's second device built by
 * `siblingDevice`, its runtime's sibling follow over the TS double of the server), and the deposit
 * opener over that device's membership port (`groupDepositOpen.ts`).
 */
import * as deliveryPorts from "@/infrastructure/delivery/deliveryPorts";
import type { SiblingSecret } from "@/infrastructure/grouplog/GroupLogRuntime";
import { CONV, World, type User } from "../helpers/groupLogWorld";
import { DEPOSIT_SIGNING, openGroupDeposit } from "../helpers/groupDepositOpen";

beforeEach(() => {
  jest
    .spyOn(deliveryPorts, "heldStandingOf")
    .mockImplementation(() => ({ standing: true, ed25519Pub: DEPOSIT_SIGNING.publicKey }));
});
afterEach(() => jest.restoreAllMocks());

async function join(w: World, user: User): Promise<void> {
  await w.invite("own", user);
  await w.quiesce();
  await w.deliver(user);
  await w.accept(user);
  await w.quiesce();
}

describe("a device of the account that was not reading while the group was made", () => {
  it("shows every message of its backlog once it follows the group's log", async () => {
    const w = new World();
    await w.create();
    await join(w, "adm");
    await w.role("own", "adm", "ADMIN");
    await w.quiesce();
    await join(w, "m1");
    // Messages of the group's first hours, from the owner's other device, a member, and the
    // admin who then leaves; a rekey follows the leave.
    const sent: Array<{ sender: User; device: string; at: number; id: string }> = [];
    for (const [sender, device] of [
      ["own", "d2"],
      ["m1", "d1"],
      ["adm", "d1"],
    ] as const) {
      w.tick(60_000);
      sent.push({ sender, device, at: w.clock, id: `m-${sender}` });
    }
    w.tick(60_000);
    await w.enqueue("adm", { kind: "leave" });
    for (let i = 0; i < 3; i++) {
      w.tick(6 * 60_000);
      await w.quiesce();
    }

    // The account's second device comes back. Its backlog: the other device's `group.secret`
    // first (sent when the genesis landed), then the messages.
    const own = w.devices.get("own")!;
    const { device: a2, after } = w.siblingDevice("own");
    const secrets = await own.db.runInTransaction(tx => own.store.secrets(CONV, tx));
    const roots = await own.db.runInTransaction(tx => own.store.ownerRoots(CONV, tx));
    const secret: SiblingSecret = {
      logId: w.logId!,
      secrets: secrets
        .filter(s => s.kind === "member")
        .map(s => ({ kind: "member" as const, k: s.keyCounter, ms: s.secret })),
      ownerRoots: roots,
    };
    await a2.db.runInTransaction(tx =>
      a2.runtime.onControl(
        { userId: own.account, deviceId: "d2" },
        { type: "group.secret", ...secret, conversationId: CONV },
        tx as never,
      ),
    );
    const open = (m: (typeof sent)[number]) =>
      openGroupDeposit({
        d: a2,
        self: "own",
        selfDevice: "d1",
        sender: m.sender,
        senderDevice: m.device,
        sealedAtMs: m.at,
        nowMs: w.clock,
        messageId: m.id,
      });
    // The page reads on before the follow (an after-commit job, a network read) has run: no state
    // of the group is held yet. Each message waits for it.
    // MUTATION: refused as `GROUP_UNKNOWN` — every message of the group's first hours is lost on
    //   this device, and only what is sent after it came back shows.
    for (const m of sent) {
      expect(await open(m)).toMatchObject({ kind: "wait", reason: "member-pending" });
    }
    // The follow runs, and the log is read to its tail.
    for (const job of after.splice(0)) await job();
    const s = await a2.db.runInTransaction(tx => a2.store.load(CONV, tx));
    expect(s?.head).not.toBeNull();
    expect(s!.tailRev).toBe(await w.tailOf("own"));
    // Asked again (the head moved): every message reads, the departed admin's included (sent
    // before it left, judged by when it left, not by when this device learned of it).
    for (const m of sent) {
      // MUTATION: a member who joined and left inside one page not laid as a former member —
      //   its messages from while it was a member are refused as a stranger's.
      expect(await open(m)).toMatchObject({ kind: "groupEvent" });
    }
    // What the departed admin sends an hour after it left is still refused.
    w.tick(3_600_000);
    expect(await open({ sender: "adm", device: "d1", at: w.clock, id: "m-adm-later" })).toEqual({
      kind: "refused",
      reason: "GROUP_SENDER_REMOVED",
    });
  });
});
