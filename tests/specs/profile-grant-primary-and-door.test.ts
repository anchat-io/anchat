/**
 * Two faults of the unasked profile pass seen on the new own device, over the real
 * ProfileDistribution and real SQLite
 * (tests/helpers/profileDistributionHarness.ts).
 *
 * 15. A NEW OWN DEVICE RE-SENT EVERY GRANT. Each device's ledger (`profile_grants_out`) says only
 *     what that device sent, and the presence pass ran on every device: the new phone, its
 *     ledger empty, queued a grant to every contact device the primary had already granted —
 *     one deposit each (the one the XR refused, item 14, was such a duplicate). The unasked pass
 *     is the ACCOUNT's, so it runs on the primary alone; a device's own acts
 *     still grant from it, and a rotation re-grants each device's own records.
 *
 * 16. A CONTACT WITH NO OPEN DOOR RE-RAN THE WHOLE PASS PER EVENT. `no-open-door` was counted as
 *     a failed roster read, so the pass was never remembered and every message re-asked every
 *     contact (~8 `profile.devices_unresolved` a minute). It is a known state only a door
 *     opening ends: settled for the signature, the door state in it, said once.
 *
 * 23. A CONTACT WITH A HELD ROSTER AND NO DOOR WAS QUEUED A GRANT ON EVERY BOOT (the Seeker). `devicesOf` answers from the verified roster this device holds and asks
 *     a door only when it must refresh, so the pass queued a `profile.grant` per device; the
 *     scheduler, with no door to place it through, refused each row `no-device`, the record was
 *     forgotten, and the next pass queued it again. The pass now asks the scheduler's own rule
 *     (`pairwiseDoorFor`, through `hasDepositDoor`) before it queues: no door is a door-less
 *     holder, settled, said once, and a door opening grants.
 */
import {
  MAIL_KIND_PROFILE_GRANT,
  MAIL_KIND_PROFILE_WANT,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import {
  PeerRosterBehindError,
  PeerRosterUnverifiableError,
} from "@/infrastructure/crypto/directTargets";
import { permanentRosterFailure } from "@/infrastructure/profile/ProfileDistribution";
import { ServedRosterRefusedError } from "@/infrastructure/delivery/servedRosterVerifier";
import { RpcError } from "@/infrastructure/sync/types";
import {
  SELF,
  SELF_DEVICE,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => runRngHealthCheck());

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => {
  jest.restoreAllMocks();
  return h.db.close();
});

const AUTO = [{ automatic: true as const }];

function dm(peer: string, devices = [`${peer}-1`]) {
  conversation(h, `d-${peer}`, "DIRECT", SELF);
  member(h, `d-${peer}`, SELF);
  member(h, `d-${peer}`, peer);
  h.setDevices(peer, devices);
}

const grants = () => h.mail().filter(m => m.kind === MAIL_KIND_PROFILE_GRANT);

describe("the unasked pass is the primary's", () => {
  it("a device that is not the primary grants nobody unasked, however empty its ledger", async () => {
    await h.giveRoot(3);
    dm("bob", ["bob-1", "bob-2"]);
    dm("cleo");
    h.primary.value = false;
    await h.dist.reconcile(AUTO);
    // MUTATION (the presence pass on every device): three grants, each a deposit the primary
    // already made — the burst a new iPhone once sent.
    expect(grants()).toEqual([]);
    // A holder's new device is the primary's to grant too, never this one's.
    h.setDevices("bob", ["bob-1", "bob-2", "bob-3"]);
    await h.dist.reconcile(AUTO);
    expect(grants()).toEqual([]);
  });

  it("the primary grants as before, and a device that becomes primary takes the pass over", async () => {
    await h.giveRoot(3);
    dm("bob");
    h.primary.value = false;
    await h.dist.reconcile(AUTO);
    expect(grants()).toEqual([]);
    // The roster names this device primary (the old one removed): the pass runs here now,
    // although nothing else it reads moved — `primary` is in the signature.
    h.primary.value = true;
    await h.dist.reconcile(AUTO);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
  });

  it("an act of THIS device still grants from it: the user opened the conversation here", async () => {
    await h.giveRoot(3);
    dm("bob");
    h.primary.value = false;
    await h.dist.reconcile([{ automatic: false, conversationId: "d-bob" }]);
    // MUTATION (the act gated on the primary too): a chat opened on a secondary phone hands
    // its members nothing until the primary happens to run.
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
  });
});

describe("a contact with no open door is a settled state, said once", () => {
  it("does not re-run the pass per event, logs once, and runs again when the door opens", async () => {
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    await h.giveRoot(3);
    dm("bob");
    dm("dora");
    // A contact (the delivery plane) with no door at all: none to deposit through, none to
    // refresh its roster through.
    h.relations.set("dora", "delivery");
    h.doorless.add("dora");
    await h.dist.reconcile(AUTO);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
    expect(h.deposits()).toEqual([]);
    const asked = h.devicesAsked.count;
    for (let i = 0; i < 5; i++) await h.dist.reconcile(AUTO);
    // MUTATION (no-door counted unresolved): every reconcile asks both contacts again.
    expect(h.devicesAsked.count).toBe(asked);
    const said = (event: string) => info.mock.calls.filter(c => c[0] === event).length;
    // MUTATION (no `doorless` guard on the log): said once per pass.
    expect(said("profile.devices_no_door")).toBe(1);
    expect(warn.mock.calls.filter(c => c[0] === "profile.devices_unresolved")).toEqual([]);

    // Dora's door opens: the signature moves, the pass runs, Dora is granted.
    // MUTATION (the door state not in the signature): Dora waits until something else moves.
    h.doorless.delete("dora");
    await h.dist.reconcile(AUTO);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
    expect(h.deposits()).toEqual([
      { type: "profile.grant", recipientUserId: "dora", recipientDeviceId: "dora-1" },
    ]);
    expect(said("profile.devices_door_opened")).toBe(1);
  });

  it("a door the grant may go through and the roster may not be read through settles too", async () => {
    // An intro door: the scheduler would place a grant through it (a first contact's event),
    // and a roster refresh never spends a token on it, so `devicesOf` answers `no-open-door`.
    await h.giveRoot(3);
    dm("bob");
    dm("dora");
    h.relations.set("dora", "delivery");
    h.unreadableDoor.add("dora");
    await h.dist.reconcile(AUTO);
    await h.dist.reconcile(AUTO);
    const asked = h.devicesAsked.count;
    for (let i = 0; i < 5; i++) await h.dist.reconcile(AUTO);
    // MUTATION (no-door counted unresolved): every reconcile asks both contacts again.
    expect(h.devicesAsked.count).toBe(asked);
    expect(h.deposits()).toEqual([]);
  });

  it("the intro-door state is named apart, and a door stored judges it again", async () => {
    const info = jest.spyOn(logger, "info");
    await h.giveRoot(3);
    dm("dora");
    h.relations.set("dora", "delivery");
    h.unreadableDoor.add("dora");
    await h.dist.reconcile(AUTO);
    const said = (event: string) => info.mock.calls.filter(c => c[0] === event).length;
    // MUTATION (one name for three facts): said as `profile.devices_no_door`.
    expect(said("profile.devices_roster_door_unreadable")).toBe(1);
    expect(said("profile.devices_no_door")).toBe(0);
    // A contact door of hers is stored: her roster can be read now; the pass runs again.
    // MUTATION (`doorsChanged` not un-settling it): the deposit door was already "open", nothing
    //   in the signature moves, and dora is never granted.
    h.unreadableDoor.delete("dora");
    h.dist.doorsChanged("dora");
    await h.settle();
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["dora-1"]);
  });

  it("a roster that genuinely failed to read is still a pass run again in full", async () => {
    await h.giveRoot(3);
    dm("bob");
    h.devices.delete("bob");
    const real = h.devicesAsked.count;
    // A read that throws something other than no-open-door: unresolved.
    const devicesOf = jest
      .spyOn(
        (h.dist as unknown as { deps: { directCrypto: { devicesOf: () => unknown } } }).deps
          .directCrypto,
        "devicesOf",
      )
      .mockImplementation(async () => {
        throw new Error("network");
      });
    await h.dist.reconcile(AUTO);
    await h.dist.reconcile(AUTO);
    expect(devicesOf).toHaveBeenCalledTimes(2);
    expect(h.devicesAsked.count).toBe(real);
  });
});

describe("every permanent roster failure is settled, said once", () => {
  const throwing = (err: () => Error) =>
    jest
      .spyOn(
        (h.dist as unknown as { deps: { directCrypto: { devicesOf: () => unknown } } }).deps
          .directCrypto,
        "devicesOf",
      )
      .mockImplementation(async () => {
        throw err();
      });

  it.each([
    ["the server refuses its keys", () => new NoSharedConversationError("bob", "server-refused")],
    ["no relation is held", () => new NoSharedConversationError("bob", "no-relation")],
    ["its roster does not verify", () => new PeerRosterUnverifiableError("bob", "refused")],
    [
      "the account vanished",
      () => new RpcError({ code: "ACCOUNT_VANISHED", message: "vanished", retryable: false }),
    ],
  ])("%s: the pass is remembered, not re-run per event", async (_name, err) => {
    const info = jest.spyOn(logger, "info");
    const warn = jest.spyOn(logger, "warn");
    await h.giveRoot(3);
    dm("bob");
    const devicesOf = throwing(err);
    for (let i = 0; i < 4; i++) await h.dist.reconcile(AUTO);
    // MUTATION (only `no-open-door` settled): every message re-runs the whole contact pass.
    expect(devicesOf).toHaveBeenCalledTimes(1);
    expect(info.mock.calls.filter(c => c[0] === "profile.devices_unreachable")).toHaveLength(1);
    expect(warn.mock.calls.filter(c => c[0] === "profile.devices_unresolved")).toEqual([]);
  });

  it("a served chain's refusal is settled only for a verdict the next read answers the same", () => {
    const refused = (anchor: string, roster: string) =>
      permanentRosterFailure(
        new ServedRosterRefusedError("bob", {
          anchor: anchor as never,
          roster: roster as never,
          rosterVersion: null,
        }),
      );
    expect(refused("substituted", "skipped")).toBe("served-roster-refused:substituted");
    expect(refused("purged", "skipped")).toBe("served-roster-refused:purged");
    expect(refused("unpinned", "refused")).toBe("served-roster-refused:refused");
    expect(refused("unpinned", "equivocation")).toBe("served-roster-refused:equivocation");
    // MUTATION (every refusal settled): none published yet, a link dated ahead, a lagging
    //   replica — the contact is granted nothing until its held roster version moves.
    expect(refused("absent", "absent")).toBeNull();
    expect(refused("unpinned", "not-yet")).toBeNull();
    expect(refused("matched", "rolled-back")).toBeNull();
  });

  it("a transient failure (a roster behind, a rate limit) is not settled", async () => {
    await h.giveRoot(3);
    dm("bob");
    const devicesOf = throwing(() => new PeerRosterBehindError("bob", 3, 4));
    await h.dist.reconcile(AUTO);
    await h.dist.reconcile(AUTO);
    // MUTATION (every failure settled): a contact whose replica lags is never granted.
    expect(devicesOf).toHaveBeenCalledTimes(2);
    expect(
      permanentRosterFailure(
        new RpcError({ code: "RATE_LIMITED", message: "slow", retryable: true }),
      ),
    ).toBeNull();
  });
});

describe("no grant is queued that the scheduler cannot place", () => {
  /** Erin: a contact whose verified roster this device holds, with no door to deposit through. */
  function heldRosterNoDoor(devices = ["erin-1", "erin-2"]) {
    dm("erin", devices);
    h.relations.set("erin", "delivery");
    h.noDepositDoor.add("erin");
  }

  it("queues nothing for a contact with a held roster and no door, says it once, every boot", async () => {
    const info = jest.spyOn(logger, "info");
    await h.giveRoot(4);
    dm("bob");
    heldRosterNoDoor();
    await h.dist.reconcile(AUTO);
    // MUTATION (the gate removed): two `profile.grant` deposits to erin, each refused
    // `no-device` at its plan — 27 such rows were once seen on a phone.
    expect(h.deposits()).toEqual([]);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
    // No record says erin was given anything.
    expect((await h.keys.listGrantedOut(4)).map(g => g.recipientDeviceId)).toEqual(["bob-1"]);
    // The question asked is the scheduler's, for the deposit the grant travels as.
    // MUTATION (the reader rule asked instead): the type is not the grant's.
    expect(h.depositDoorAsked).toContainEqual({ userId: "erin", type: "profile.grant" });
    for (let i = 0; i < 5; i++) await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    const said = (event: string) => info.mock.calls.filter(c => c[0] === event).length;
    // MUTATION (`settleDoorless` without its guard): said once per pass.
    expect(said("profile.devices_no_door")).toBe(1);

    // A reload: a fresh service over the same database, its memory empty. Before the fix it
    // queued the grants again (the 9 new outbox ids after the Seeker's reload).
    const reloaded = h.newDist();
    await reloaded.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    expect(said("profile.devices_no_door")).toBe(2);
  });

  it("a door opening moves the signature, and the next pass grants each device through it", async () => {
    await h.giveRoot(4);
    heldRosterNoDoor();
    await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    // MUTATION (the door state left out of the signature): erin waits until something else moves.
    h.noDepositDoor.delete("erin");
    await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([
      { type: "profile.grant", recipientUserId: "erin", recipientDeviceId: "erin-1" },
      { type: "profile.grant", recipientUserId: "erin", recipientDeviceId: "erin-2" },
    ]);
  });

  it("a row already refused this way leaves its record forgotten, and nothing queues it again", async () => {
    await h.giveRoot(4);
    heldRosterNoDoor(["erin-1"]);
    h.noDepositDoor.delete("erin");
    await h.dist.reconcile(AUTO);
    const row = h.db.raw
      .prepare(`SELECT idempotency_key FROM outbox WHERE op = 'dm.control'`)
      .get() as { idempotency_key: string };
    // The door closes before the plan: the scheduler refuses the row `no-door` (nothing read)
    // and closes the record with it (`mailRefused`, from the planner's refusal).
    h.noDepositDoor.add("erin");
    h.db.raw.prepare(`DELETE FROM outbox WHERE op = 'dm.control'`).run();
    await h.db.runInTransaction(tx =>
      h.dist.mailRefused(
        {
          kind: MAIL_KIND_PROFILE_GRANT,
          recipientUserId: "erin",
          recipientDeviceId: "erin-1",
          idempotencyKey: row.idempotency_key,
        },
        tx,
        "no-door",
      ),
    );
    // It was never delivered: no record says it was.
    expect(await h.keys.listGrantedOut(4)).toEqual([]);
    // The forgotten record re-runs the pass, which finds no door and queues nothing: the loop
    // ends here, on the first pass after the refusal.
    for (let i = 0; i < 3; i++) await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    expect(await h.keys.listGrantedOut(4)).toEqual([]);
    // A refusal for want of a door said nothing of the device: the door reopening grants it.
    // MUTATION (every refusal settles the device): erin-1 waits for her roster to move.
    h.noDepositDoor.delete("erin");
    await h.dist.reconcile(AUTO);
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["erin-1"]);
  });

  it("an account-plane recipient is never asked for a door", async () => {
    await h.giveRoot(4);
    dm("bob");
    await h.dist.reconcile(AUTO);
    // MUTATION (the door asked of every recipient): a group co-member, mailed on the account
    // plane, is held to a door it never needs.
    expect(h.depositDoorAsked).toEqual([]);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
  });

  it("a want and a change notice are not queued to a door-less contact either", async () => {
    const info = jest.spyOn(logger, "info");
    await h.giveRoot(4);
    dm("bob");
    heldRosterNoDoor();
    h.dist.onKeyMissing({
      ownerUserId: "erin",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    // MUTATION (the want's gate removed): two `profile.want` deposits, refused at the plan.
    expect(h.deposits()).toEqual([]);
    expect(
      info.mock.calls.some(
        c => c[0] === "profile.want_not_sent" && (c[1] as { reason?: string }).reason === "no-door",
      ),
    ).toBe(true);
    expect(h.depositDoorAsked).toContainEqual({ userId: "erin", type: "profile.want" });
    // The unasked notices of a publish: bob's device, none of erin's.
    // MUTATION (the notice's gate removed): erin-1 and erin-2 are notice targets.
    expect(await h.dist.changeNoticeTargets(SELF)).toEqual([{ userId: "bob", deviceId: "bob-1" }]);
    expect(h.depositDoorAsked).toContainEqual({ userId: "erin", type: "profile.changed" });

    // With a door, both go.
    h.noDepositDoor.delete("erin");
    expect((await h.dist.changeNoticeTargets(SELF)).map(t => t.deviceId).sort()).toEqual([
      "bob-1",
      "erin-1",
      "erin-2",
    ]);
  });
});

describe("before the relations are built the pass waits for them, by name", () => {
  it("grants the account plane, judges no contact, and runs again when the relations are built", async () => {
    const info = jest.spyOn(logger, "info");
    await h.giveRoot(4);
    dm("bob");
    dm("erin", ["erin-1", "erin-2"]);
    h.relations.set("erin", "delivery");
    h.relationsBuilt.value = false;
    // MUTATION (the not-wired state thrown): the whole pass is abandoned, bob's grant with it.
    await h.dist.reconcile(AUTO);
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-1"]);
    expect(h.deposits()).toEqual([]);
    const said = (event: string) => info.mock.calls.filter(c => c[0] === event).length;
    expect(said("profile.pass_waits_for_relations")).toBe(1);
    // MUTATION (not-wired read as `none`): erin settled door-less, and granted only when
    //   something else moves.
    expect(said("profile.devices_no_door")).toBe(0);
    // A named state, in the signature: while the relations are not built (a `mailbox.serving`
    // that keeps failing), a trigger is no full pass, and it is said once.
    // MUTATION (the pass not remembered): every trigger re-reads every contact, said each time.
    const asked = h.devicesAsked.count;
    for (let i = 0; i < 3; i++) await h.dist.reconcile(AUTO);
    expect(h.devicesAsked.count).toBe(asked);
    expect(said("profile.pass_waits_for_relations")).toBe(1);
    // The relations are built (admission's `mailbox.serving`): the pass runs, erin is granted.
    h.buildRelations();
    await h.settle();
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["erin-1", "erin-2"]);
  });

  it("a want waits for the relations, and goes when they are built", async () => {
    await h.giveRoot(4);
    dm("erin", ["erin-1"]);
    h.relations.set("erin", "delivery");
    h.relationsBuilt.value = false;
    h.dist.onKeyMissing({
      ownerUserId: "erin",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(h.deposits()).toEqual([]);
    expect(await h.keys.wantedOutAt("erin", PROFILE_TIER_FULL, 0)).toBeNull();
    h.buildRelations();
    await h.settle();
    expect(h.deposits().filter(d => d.type === "profile.want")).toEqual([
      { type: "profile.want", recipientUserId: "erin", recipientDeviceId: "erin-1" },
    ]);
  });

  it("a publish's landing waits for the relations instead of judging a contact door-less", async () => {
    await h.giveRoot(4);
    dm("erin", ["erin-1"]);
    h.relations.set("erin", "delivery");
    h.relationsBuilt.value = false;
    let answer: Array<{ userId: string; deviceId: string }> | null = null;
    const pending = h.dist.changeNoticeTargets(SELF).then(a => {
      answer = a;
    });
    await new Promise(resolve => setImmediate(resolve));
    // MUTATION (not awaited): erin is no notice target of a publish that landed before admission.
    expect(answer).toBeNull();
    h.buildRelations();
    await pending;
    expect(answer).toEqual([{ userId: "erin", deviceId: "erin-1" }]);
  });
});

describe("a device the plane refused is not re-queued per reconcile", () => {
  async function grantedThenRefused() {
    await h.giveRoot(4);
    dm("erin", ["erin-1"]);
    h.relations.set("erin", "delivery");
    await h.dist.reconcile(AUTO);
    const row = h.db.raw
      .prepare(`SELECT idempotency_key FROM outbox WHERE op = 'dm.control'`)
      .get() as { idempotency_key: string };
    // The door is open, the door serves erin-1 unpublished: the plan refuses `no-device` and
    // closes the record with the row (`mailRefused`, with the refusal's name).
    h.db.raw.prepare(`DELETE FROM outbox WHERE op = 'dm.control'`).run();
    await h.db.runInTransaction(tx =>
      h.dist.mailRefused(
        {
          kind: MAIL_KIND_PROFILE_GRANT,
          recipientUserId: "erin",
          recipientDeviceId: "erin-1",
          idempotencyKey: row.idempotency_key,
        },
        tx,
        "no-device",
      ),
    );
  }

  it("settled at the roster version it was refused at, the record forgotten", async () => {
    await grantedThenRefused();
    expect(await h.keys.listGrantedOut(4)).toEqual([]);
    for (let i = 0; i < 4; i++) await h.dist.reconcile(AUTO);
    // MUTATION (not settled): erin-1 queued, refused and forgotten at every reconcile.
    expect(h.deposits()).toEqual([]);
    // Her roster moves (a new link): judged afresh, queued again.
    h.setDevices("erin", ["erin-1"]);
    await h.dist.reconcile(AUTO);
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["erin-1"]);
  });

  it("a door of hers stored un-settles it", async () => {
    await grantedThenRefused();
    await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    h.dist.doorsChanged("erin");
    await h.settle();
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["erin-1"]);
  });

  it("the device's own want un-settles it, and is answered", async () => {
    await grantedThenRefused();
    await h.dist.reconcile(AUTO);
    expect(h.deposits()).toEqual([]);
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes: encodeProfileWant({
          requesterUserId: "erin",
          requesterDeviceId: "erin-1",
          ownerUserId: SELF,
          tierWanted: PROFILE_TIER_FULL,
          epochHeld: 0,
        }),
        session: { userId: "erin", deviceId: "erin-1" },
        tx,
      }),
    );
    out.after();
    await h.settle();
    expect(h.deposits().map(d => d.recipientDeviceId)).toEqual(["erin-1"]);
  });
});

describe("a want not sent for want of a door goes when a door is stored", () => {
  it("waits, then is sent", async () => {
    await h.giveRoot(4);
    dm("erin", ["erin-1"]);
    h.relations.set("erin", "delivery");
    h.noDepositDoor.add("erin");
    h.dist.onKeyMissing({
      ownerUserId: "erin",
      tier: PROFILE_TIER_FULL,
      heldEpoch: 0,
      reason: "grant-missing",
    });
    await h.settle();
    expect(h.deposits()).toEqual([]);
    // MUTATION (the want not kept): the door opens and nothing asks; the profile stays unread.
    h.noDepositDoor.delete("erin");
    h.dist.doorsChanged("erin");
    await h.settle();
    expect(
      h
        .deposits()
        .filter(d => d.type === "profile.want")
        .map(d => d.recipientDeviceId),
    ).toEqual(["erin-1"]);
  });
});

describe("a holder only an act grants is not watched for a door", () => {
  it("a door-less co-member met by a conversation opened is pruned by the next pass", async () => {
    await h.giveRoot(4);
    conversation(h, "g", "GROUP", SELF);
    member(h, "g", SELF);
    member(h, "g", "gina");
    h.setDevices("gina", ["gina-1"]);
    h.relations.set("gina", "delivery");
    h.noDepositDoor.add("gina");
    await h.dist.reconcile([{ automatic: false, conversationId: "g" }]);
    await h.dist.reconcile(AUTO);
    const asked = h.depositDoorAsked.length;
    for (let i = 0; i < 4; i++) await h.dist.reconcile(AUTO);
    // MUTATION (not pruned): her door is read at every reconcile for the life of the process.
    expect(h.depositDoorAsked.length).toBe(asked);
  });
});

describe("a want-only pass leaves the remembered signature standing", () => {
  it("one want received is no full contact pass at the next trigger", async () => {
    await h.giveRoot(4);
    dm("bob", ["bob-1"]);
    dm("cleo", ["cleo-1"]);
    await h.dist.reconcile(AUTO);
    // The grants left: a want inside the hour is answered by nothing (an unsent one is resent).
    h.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes: encodeProfileWant({
          requesterUserId: "cleo",
          requesterDeviceId: "cleo-1",
          ownerUserId: SELF,
          tierWanted: PROFILE_TIER_FULL,
          epochHeld: 0,
        }),
        session: { userId: "cleo", deviceId: "cleo-1" },
        tx,
      }),
    );
    out.after();
    await h.settle();
    const asked = h.devicesAsked.count;
    await h.dist.reconcile(AUTO);
    // MUTATION (the signature cleared by the want's pass): bob and cleo asked again.
    expect(h.devicesAsked.count).toBe(asked);
  });
});

describe("a want received is answered by the device that received it", () => {
  it("a non-primary device answers a DM peer's want, recorded in its own ledger", async () => {
    await h.giveRoot(4);
    dm("bob", ["bob-1", "bob-2"]);
    h.primary.value = false;
    const out = await h.db.runInTransaction(tx =>
      h.dist.receive({
        selfDeviceId: SELF_DEVICE,
        kind: MAIL_KIND_PROFILE_WANT,
        bytes: encodeProfileWant({
          requesterUserId: "bob",
          requesterDeviceId: "bob-2",
          ownerUserId: SELF,
          tierWanted: PROFILE_TIER_FULL,
          epochHeld: 0,
        }),
        session: { userId: "bob", deviceId: "bob-2" },
        tx,
      }),
    );
    out.after();
    await h.settle();
    // MUTATION (the answer left to the automatic pass, `primary && eligibleUnasked`): no grant.
    // Only the device that asked: not the presence pass on a non-primary.
    expect(grants().map(m => m.recipientDeviceId)).toEqual(["bob-2"]);
    expect((await h.keys.listGrantedOut(4)).map(g => g.recipientDeviceId)).toEqual(["bob-2"]);
  });
});
