/**
 * A private group works end to end on real phones' code (build 104).
 *
 * Seen on phones: a Pixel (A) made a private group with an iPhone (B) and a Seeker (C). A is a
 * DM friend of both; B and C are strangers to each other. The invitations arrived, but
 *   1. B and C never exchanged a sender key: the only way a non-friend co-member's roster
 *      reaches a phone is the door box it puts in the log, and nothing woke the other
 *      side to open it (`glog.slot` was never sent; its handler read slots only), while a
 *      send's trust ask took the relation road, which answers `none` for a co-member;
 *   2. the invitation card stayed after Accept, with no log line for the accept;
 *   3. a control that arrived before the group log's runtime was attached was dropped;
 *   4. an invitation that could not go was skipped without a word.
 *
 * Here three phones run the REAL stack (`helpers/privateGroupWorld.ts` says exactly what is
 * stood in: the server and the pairwise seal of a deposit), and the test only taps (create,
 * accept, send) and lets the phones settle: every read, reach pass and wake is the phones' own.
 *
 * Mutation-checked (each makes this spec fail):
 *   - `GroupLogReach.wakeReached` sending nothing → B and C hold no roster of each other after
 *     the accepts ("each joiner holds the other's roster …");
 *   - the `glog.slot` handler reading slots only (`reach.readSlots`) → the same;
 *   - `GroupLogRuntime.trustThroughLog` handing every user to the relation road → C never
 *     opens B's message when B's wake was lost, and B asks the relation road for C;
 *   - the `NOT EXISTS` clause of `GROUP_INVITATIONS_SQL` dropped → the card stays after Accept;
 *   - `GroupLogControlInbox.onControl` dropping an unattached control → the invitation that
 *     arrived before the runtime is never followed.
 *
 * And a hand-over: A made B an admin, B offered to take the group, A handed it over
 * and left, and every edit B made as the new owner was refused
 * `GROUP_KIND_DIFF` with nothing on screen. The rename waited in the group's outbox lane behind
 * the rekey B owed for A's leave, which waits U(1, 5 min) on purpose; nothing showed, Done was
 * tapped again, each copy was judged against the head without the first, and once the lane moved
 * the first landed and every copy after it met a head that already said so: refused, silently.
 * Mutation-checked (each makes the hand-over spec fail):
 *   - the duty lane dropped (`isGroupLogDuty` answering false) → the rename waits for the rekey;
 *   - the builder's "already so" dropped → the second Done is refused `GROUP_KIND_DIFF`.
 * (A change refused for good is said by name: `group-log-refusals.test.ts`.)
 *
 * And an offer: the owner tapped transfer and was told the admin had not offered, and
 * the admin's taps on "Offer to take ownership" said the same. The button is gone: a
 * phone that reads its account made an admin offers by itself, once. Mutation-checked:
 *   - `GroupLogRuntime.offerIfOwed` not run after a page → no offer is ever on record, and the
 *     owner's transfer is `GROUP_TRANSFER_WITHOUT_OFFER`;
 *   - the applier not dropping a demoted admin's offers → after the demotion the old offer is
 *     still on record, and the re-promoted admin's phone sends no new one.
 *
 * And a re-admission: the Seeker was removed by an admin, invited back to the SAME
 * group, accepted and wrote; the owner never read it (`sender_key_refused_on_receipt`,
 * `stale-group-state`). The membership a sender key is bound to leaves roles out, so the
 * group with the Seeker back in IS the membership from before its removal, hash for hash. A member
 * that had not read the accept when the key arrived found that hash at its earlier occurrence, saw
 * the Seeker leave after it, and refused the key for the whole epoch. A key now names the rev it
 * was bound at. Mutation-checked (each makes the re-admission spec fail):
 *   - the binding judged by its hash alone (no `group_state_rev`, or `acceptDistribution`'s rev
 *     past the tail not parked) → A, the inviter, refuses C's key, and never reads C's message;
 *   - the removed member's own side of the cut dropped (`GroupLogRuntime.afterReport`,
 *     `selfRemoved`) → back in the group, C still reads its pair with the stranger B as connected,
 *     writes B no box, and B never reaches C;
 *   - the outbox hold of a content row behind the own accept dropped (`AWAITS_OWN_ACCEPT`) → the
 *     message C wrote while its accept was on its way is due before the accept landed;
 *   - the sealer's "not a member yet" dropped → C seals under a membership without itself.
 *
 * And a delete: the owner (iPhone) deleted "Test 5"; its own phone erased it, but the
 * two members only logged `after_commit.failed … GLOG_GONE deleted` and kept the group for ever.
 * The server prunes a deleted log to its final entry and answers every read `GLOG_GONE` with it
 * (`details.final`); nothing read it. Only the owner deletes.
 * Mutation-checked (each makes the delete spec fail):
 *   - `GroupLogReader.catchUp` not handing a `GLOG_GONE` to `applyGoneFinal` → B and C keep the
 *     group, and the read fails after its commit;
 *   - `applyGoneFinal`'s owner-key check dropped → a final the admin key signed (with a good
 *     receipt) erases C's group;
 *   - `applyGoneFinal`'s receipt check dropped → a final with a forged receipt erases it;
 *   - `deletePrivateGroup` letting an admin through → B's tap is queued, not refused.
 *
 * And a delete after a hand-over: the owner (A) left, the group passed to its admin
 * B (the transfer, signed by A's owner key, rotates the owner key to B's), B deleted it, and C,
 * whose app was closed throughout, kept the group showing A as owner
 * (`glog.gone_final_unverified … GLOG_GONE_FINAL_NOT_OWNER`): the server swept the transfer at
 * the final, and C verified B's delete under A's key. The server now keeps the owner-key chain
 * of an ended log and hands it with every gone answer. Mutation-checked (each makes the
 * hand-over-then-delete specs fail):
 *   - `applyGoneFinal` not walking the chain (the final checked under the key C holds) → C keeps
 *     the group, `GLOG_GONE_FINAL_NOT_OWNER`;
 *   - the walk's signature check dropped → a chain link signed by a key that is no owner's
 *     hands the final a key and C's group is erased;
 *   - the walk's receipt check dropped → a link with a forged receipt erases it;
 *   - the double's final sweeping the chain (the server's `is_owner_change = 0` dropped) → C
 *     keeps the group.
 */
import { GROUP_INVITATIONS_SQL } from "@/data/sql/groupInvitations";
import {
  acceptPrivateInvitation,
  changePrivateRole,
  createPrivateGroup,
  deletePrivateGroup,
  invitePrivateMembers,
  GROUP_TRANSFER_WITHOUT_OFFER,
  removePrivateMember,
  transferPrivateOwnership,
  updatePrivateSettings,
} from "@/core/use-cases/groups/privateGroupFlows";
import {
  GRP_DELETE_OP,
  GRP_EDIT_OP,
  GRP_PIN_OP,
  GRP_REACT_OP,
  GRP_RECEIPT_OP,
  GRP_SEND_OP,
} from "@/core/use-cases/groups/grpPlanners";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { hexOf as hexOfBytes } from "@/data/crypto/v2/glogWire";
import { GRP_CONTENT_OPS, GROUP_LOG_APPEND_OP_SQL } from "@/data/repositories/OutboxRepository";
import { GroupStateUnsendableError } from "@/infrastructure/crypto/GroupMessageCrypto";
import { privateChainVerdict } from "@/infrastructure/delivery/groupChainRead";
import { belowLogFloor, logJoinFloor } from "@/infrastructure/grouplog/glogBindings";
import { REKEY_WAIT_MAX_MS } from "@/infrastructure/grouplog/GroupLogRuntime";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { GlogGoneError } from "@/infrastructure/grouplog/transport";
import { ed25519Sign } from "@/data/crypto/core";
import {
  adminSigMessage,
  decodeClearWire,
  encodeClearWire,
  entryHashFromHashes,
  hexOf,
  ownerSigMessage,
  receiptMessage,
} from "@/data/crypto/v2/glogWire";
import { retryClassOf } from "@/core/use-cases/messages/retryClass";
import { logger } from "@/infrastructure/logger";

import {
  ACCOUNT,
  NAMES,
  PrivateGroupWorld,
  type Name,
  type Phone,
} from "../helpers/privateGroupWorld";
import { TEST_ONLY_GLOG_RECEIPT_SEED } from "../helpers/groupLogDouble";

const CONV = "e2e0c0de-5b00-4a00-8000-00000000ce7e";

let w: PrivateGroupWorld;
let warns: Array<[string, unknown]>;

beforeEach(() => {
  w = new PrivateGroupWorld();
  warns = [];
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation((m: string, f?: unknown) => {
    warns.push([m, f]);
  });
  jest.spyOn(logger, "error").mockImplementation((m: string, _e?: unknown, f?: unknown) => {
    warns.push([m, f]);
  });
});
afterEach(async () => {
  await w.close();
  jest.restoreAllMocks();
});

/** A is a DM friend of B and of C; B and C are strangers. */
async function threePhones(opts: { cAttached?: boolean } = {}): Promise<void> {
  await w.addPhone("A");
  await w.addPhone("B");
  await w.addPhone("C", { attached: opts.cAttached ?? true });
  await w.befriend("A", "B");
  await w.befriend("A", "C");
}

async function createGroup(): Promise<void> {
  await createPrivateGroup(w.phone("A").rt, {
    creatorUserId: ACCOUNT.A,
    name: "Trip",
    memberUserIds: [ACCOUNT.B, ACCOUNT.C],
    conversationId: CONV,
  });
  await w.settle();
}

/** The Requests screen's group cards (`useMessageRequests`'s query, run as the hook runs it). */
const cards = (p: Phone) =>
  p.db.getAllFresh<{ conversation_id: string }>(GROUP_INVITATIONS_SQL, [p.account]);

const statusOf = async (p: Phone, n: Name) =>
  (
    await p.db.getFresh<{ acceptance_status: string }>(
      `SELECT acceptance_status FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL`,
      [CONV, ACCOUNT[n]],
    )
  )?.acceptance_status ?? null;

/** Whether the phone holds `n`'s roster, verified (what a sender key is addressed from). */
const holdsRosterOf = async (p: Phone, n: Name) =>
  (await p.peerTrust.findRoster(ACCOUNT[n], "fresh")) !== null;

const queuedAccepts = (p: Phone) =>
  p.db.getAllFresh<{ n: number }>(
    `SELECT 1 AS n FROM group_log_overlay WHERE json_extract(intent, '$.kind') = 'accept'`,
  );

async function accept(n: Name): Promise<void> {
  const p = w.phone(n);
  expect(await cards(p)).toHaveLength(1);
  // The tap writes locally and returns: the card is gone at once, before anything is sent.
  expect(await acceptPrivateInvitation(p.rt, { conversationId: CONV })).toBe("queued");
  // MUTATION: the overlay clause dropped from GROUP_INVITATIONS_SQL — the card stays.
  expect(await cards(p)).toHaveLength(0);
  // A second tap is a no-op: one accept, one change queued.
  expect(await acceptPrivateInvitation(p.rt, { conversationId: CONV })).toBe("already-queued");
  expect(await queuedAccepts(p)).toHaveLength(1);
  await w.settle();
}

/** No phone asked the relation road (account plane or a contact's door) for a stranger co-member. */
function expectNoStrangerAsked(): void {
  for (const [n, stranger] of [
    ["B", "C"],
    ["C", "B"],
  ] as const) {
    expect(w.phone(n).relationAsked.filter(a => a.userId === ACCOUNT[stranger])).toEqual([]);
  }
  for (const n of NAMES) {
    expect(w.phone(n).relationAsked.filter(a => a.answer === "no-relation")).toEqual([]);
  }
  expect(warns.filter(([m]) => m === "groupCrypto.key_trust_ask_failed")).toEqual([]);
}

async function everyoneSendsAndReads(): Promise<void> {
  await w.send("A", CONV, "from A");
  await w.send("B", CONV, "from B");
  await w.send("C", CONV, "from C");
  await w.settle();
  expect(w.pendingMessages()).toEqual([]);
  expect(w.unopened).toEqual([]);
  for (const n of NAMES) {
    const texts = w
      .phone(n)
      .opened.map(o => o.text)
      .sort();
    expect(texts).toEqual(
      NAMES.filter(x => x !== n)
        .map(x => `from ${x}`)
        .sort(),
    );
  }
}

describe("a private group, A friends with B and C, B and C strangers", () => {
  it.each([
    ["B accepts first", ["B", "C"] as const],
    ["C accepts first", ["C", "B"] as const],
  ])("%s: both join, reach each other through the group, and read each other", async (_, order) => {
    await threePhones();
    await createGroup();
    // Both invitations arrived and were followed: each phone shows the card.
    for (const n of ["B", "C"] as const) {
      expect(await cards(w.phone(n))).toHaveLength(1);
      expect(await statusOf(w.phone(n), n)).toBe("PENDING");
    }

    await accept(order[0]);
    await accept(order[1]);

    // A sees both as members; so does each joiner.
    for (const n of NAMES) {
      expect(await statusOf(w.phone(n), "B")).toBe("ACCEPTED");
      expect(await statusOf(w.phone(n), "C")).toBe("ACCEPTED");
    }
    // Each joiner holds the other's roster, BEFORE anyone sends: the boxes were opened on the
    // phones' own wakes (the relayed accept notice, the rekey's notice, `glog.slot`).
    // MUTATION: `wakeReached` sends nothing, or the glog.slot handler reads slots only — one side
    // never opens the other's box.
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(true);
    expect(await holdsRosterOf(w.phone("C"), "B")).toBe(true);
    // And each holds a live door from the other: the pair is connected both ways.
    for (const [n, peer] of [
      ["B", "C"],
      ["C", "B"],
    ] as const) {
      expect(await w.phone(n).keeper.openDoorFor(ACCOUNT[peer])).not.toBeNull();
    }

    // The card is gone for good, and an accept on a member is answered without a change.
    for (const n of ["B", "C"] as const) {
      const p = w.phone(n);
      expect(await cards(p)).toHaveLength(0);
      expect(await acceptPrivateInvitation(p.rt, { conversationId: CONV })).toBe("already-member");
      expect(await queuedAccepts(p)).toHaveLength(0);
    }

    await everyoneSendsAndReads();
    expectNoStrangerAsked();
    expect(w.jobErrors).toEqual([]);
  });

  it("B and C handle the same notices at the same moment (their passes interleave): they still reach each other before anyone sends", async () => {
    await threePhones();
    w.concurrent = true;
    await createGroup();
    await accept("B");
    await accept("C");
    // MUTATION: no second read of the boxes after a put for an unreachable co-member — each
    // read before the other's put, neither can wake the other, and both wait for a send.
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(true);
    expect(await holdsRosterOf(w.phone("C"), "B")).toBe(true);
    await everyoneSendsAndReads();
    expectNoStrangerAsked();
    expect(w.jobErrors).toEqual([]);
  });

  it("a wake B holds for want of C's roster: B reaches C through the group at once, before any send", async () => {
    await threePhones();
    await createGroup();
    // B cannot read C's wake: it comes from a sender B holds no roster of (`sender-unknown`).
    w.holdControl = (_from, to, type) => to === "B" && type === "glog.slot";
    await accept("B");
    await accept("C");
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(false);
    // The pipeline tells the wait; the group reaches the sender through its boxes.
    // MUTATION: `reachSender` reaches nothing — B learns C only from its own next send.
    expect(await w.phone("B").stack.runtime.reachSender(ACCOUNT.C)).toBe(true);
    await w.settle();
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(true);
    // A sender no group lists is not the group's to reach.
    expect(await w.phone("B").stack.runtime.reachSender("not-a-member")).toBe(false);
    w.holdControl = null;
    await everyoneSendsAndReads();
    expectNoStrangerAsked();
    expect(w.jobErrors).toEqual([]);
  });

  it("a wake lost on the way to B: B's first send reaches C through the group's boxes, never the relation road", async () => {
    await threePhones();
    await createGroup();
    // B's phone misses every glog.slot (it was offline for them).
    w.holdControl = (_from, to, type) => to === "B" && type === "glog.slot";
    await accept("B");
    await accept("C");
    // C opened B's box and woke B; the wake never came.
    expect(await holdsRosterOf(w.phone("C"), "B")).toBe(true);
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(false);

    // B sends: its key is owed to C, whose roster it does not hold. The trust ask runs the
    // group's reach pass, which opens C's box and proves C's door; the roster lands and the
    // re-hand gives C the key.
    // MUTATION: `trustThroughLog` hands C to the relation road — B asks it for C (no door from
    // C: refused), C never gets B's key and never opens B's messages.
    await w.send("B", CONV, "from B, before C's roster");
    await w.settle();
    expect(await holdsRosterOf(w.phone("B"), "C")).toBe(true);
    expect(w.phone("A").opened.map(o => o.text)).toContain("from B, before C's roster");
    // The message sealed before C's roster was held reached C with a key handed at a later
    // position: behind the chain, it WAITS for its author's kept message key (the
    // pipeline asks with a `group.key-want`, `group-key-want.test.ts`), never refused before the
    // want is answered.
    // MUTATION: refused at once as `replayed` — the message is lost before its key could come.
    expect(w.unopened).toEqual([]);
    expect(retryClassOf("refused", "replayed")).toEqual({ retryClass: "group", atOnce: false });
    // Every message after it opens at C.
    await w.send("B", CONV, "from B");
    await w.settle();
    expect(w.phone("C").opened.map(o => o.text)).toContain("from B");

    w.holdControl = null;
    await w.send("C", CONV, "from C");
    await w.send("A", CONV, "from A");
    await w.settle();
    // Only the message behind C's chain still waits: for its author's key, which this world's
    // mail does not carry (the want and its answer are `group-key-want.test.ts`'s).
    expect(w.pendingMessages()).toEqual([{ from: "B", to: "C", tries: expect.any(Number) }]);
    expect(
      w
        .phone("B")
        .opened.map(o => o.text)
        .sort(),
    ).toEqual(["from A", "from C"]);
    expect(
      w
        .phone("C")
        .opened.map(o => o.text)
        .sort(),
    ).toEqual(["from A", "from B"]);
    // Nothing refused: the message behind the chain waits (above), it is not lost.
    expect(w.unopened).toEqual([]);
    expectNoStrangerAsked();
    expect(w.jobErrors).toEqual([]);
  });

  it("an invitation that arrives before C's group log is attached is kept, and followed once it attaches", async () => {
    await threePhones({ cAttached: false });
    await createGroup();
    const c = w.phone("C");
    // The invitation reached C's inbox while its runtime was not attached: held, not dropped.
    // MUTATION: dropped (`glog.control_unwired`) — C never shows the group.
    const held = await c.db.getAllFresh<{ type: string }>(
      `SELECT type FROM group_log_controls_held`,
    );
    expect(held.map(h => h.type)).toContain("glog.invite");
    expect(await cards(c)).toHaveLength(0);

    expect(await w.attach("C")).toBe(held.length);
    await w.settle();
    expect(await c.db.getAllFresh(`SELECT 1 FROM group_log_controls_held`)).toHaveLength(0);
    expect(await cards(c)).toHaveLength(1);

    await accept("B");
    await accept("C");
    expect(await statusOf(w.phone("A"), "C")).toBe("ACCEPTED");
    await everyoneSendsAndReads();
    expectNoStrangerAsked();
    expect(w.jobErrors).toEqual([]);
  });
});

/** The head a phone holds for the group. */
const headOf = async (p: Phone) =>
  (await p.db.runInTransaction(tx => p.store.load(CONV, tx)))?.head?.link ?? null;

/** The rekey rows a phone holds queued for the group, still to run. */
const queuedRekeys = (p: Phone) =>
  p.db.getAllFresh<{ n: number }>(
    `SELECT 1 AS n FROM group_log_overlay WHERE json_extract(intent, '$.kind') = 'rekey'`,
  );

describe("the new owner edits the group right after the hand-over", () => {
  it("A hands the group to B and leaves; B renames at once, taps Done again, and every member sees the name", async () => {
    await threePhones();
    w.paid = true; // an admin and an heir are paid capabilities (T-ADMIN, GROUP_TIER_OWNER)
    await createGroup();
    await accept("B");
    await accept("C");
    await changePrivateRole(w.phone("A").rt, {
      conversationId: CONV,
      targetUserId: ACCOUNT.B,
      newRole: "ADMIN",
    });
    await w.settle();
    // B's phone offered by itself once it read the promotion: nobody tapped.
    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: true,
    });
    await w.settle();
    const b = w.phone("B");
    const h = (await headOf(b))!;
    expect(h.members.find(m => m.userId === ACCOUNT.B)).toMatchObject({ role: "OWNER" });
    expect(h.members.some(m => m.userId === ACCOUNT.A)).toBe(false);
    // B owes the rekey of A's leave and waits for another admin's first: it is queued,
    // and not due for at least a minute.
    expect(await queuedRekeys(b)).toHaveLength(1);

    // B renames, and taps Done twice more with the same name.
    for (let i = 0; i < 3; i++) {
      await updatePrivateSettings(b.rt, { conversationId: CONV, changes: { name: "Trip 2" } });
    }
    await w.settle();
    // MUTATION: the duty lane dropped — the rename waits behind the rekey, and B still shows "Trip".
    expect((await headOf(b))!.settings.name).toBe("Trip 2");
    expect((await headOf(w.phone("C")))!.settings.name).toBe("Trip 2");
    // The rekey is still waiting on its own clock; then it runs, and nothing is refused.
    expect(await queuedRekeys(b)).toHaveLength(1);
    w.clock += REKEY_WAIT_MAX_MS;
    await w.settle();
    expect(await queuedRekeys(b)).toHaveLength(0);
    // MUTATION: "already so" dropped — the two copies are refused GROUP_KIND_DIFF.
    expect(w.jobErrors).toEqual([]);
    expect(warns.filter(([m]) => m === "glog.change_refused")).toEqual([]);
    for (const n of ["B", "C"] as const) {
      expect((await headOf(w.phone(n)))!.settings.name).toBe("Trip 2");
    }
    // Every member reads what the new owner sends after it.
    await w.send("B", CONV, "from B");
    await w.send("C", CONV, "from C");
    await w.settle();
    expect(w.pendingMessages()).toEqual([]);
    expect(w.phone("C").opened.map(o => o.text)).toContain("from B");
    expect(w.phone("B").opened.map(o => o.text)).toContain("from C");
  });
});

/** The offer of `n` a phone holds on record for the group, or null. */
const offerOn = (p: Phone, n: Name) =>
  p.db.runInTransaction(tx => p.store.offerOf(CONV, ACCOUNT[n], tx));

/** The owner offers a phone holds queued for the group, still to land. */
const queuedOffers = (p: Phone) =>
  p.db.getAllFresh<{ n: number }>(
    `SELECT 1 AS n FROM group_log_overlay WHERE json_extract(intent, '$.kind') = 'owner-offer'`,
  );

const roleOn = async (p: Phone, n: Name) =>
  (await headOf(p))!.members.find(m => m.userId === ACCOUNT[n])?.role ?? null;

async function promote(n: Name, role: "ADMIN" | "MEMBER" = "ADMIN"): Promise<void> {
  await changePrivateRole(w.phone("A").rt, {
    conversationId: CONV,
    targetUserId: ACCOUNT[n],
    newRole: role,
  });
  await w.settle();
}

describe("an admin's offer to take the group is its phone's own (as on main)", () => {
  beforeEach(async () => {
    await threePhones();
    w.paid = true; // an admin and an heir are paid capabilities (T-ADMIN, GROUP_TIER_OWNER)
    await createGroup();
    await accept("B");
    await accept("C");
  });

  it("A makes B an admin; B's phone offers with nobody tapping, once; A hands the group over", async () => {
    for (const n of NAMES) expect(await offerOn(w.phone(n), "B")).toBeNull();
    await promote("B");
    // MUTATION: `offerIfOwed` not run after a page — no phone holds an offer of B.
    for (const n of NAMES) expect(await offerOn(w.phone(n), "B")).not.toBeNull();
    // Once: nothing more is queued, and a later page offers nothing again.
    expect(await queuedOffers(w.phone("B"))).toHaveLength(0);
    const first = await offerOn(w.phone("A"), "B");
    await updatePrivateSettings(w.phone("A").rt, {
      conversationId: CONV,
      changes: { name: "Trip 2" },
    });
    await w.settle();
    expect(await offerOn(w.phone("A"), "B")).toEqual(first);
    expect(await queuedOffers(w.phone("B"))).toHaveLength(0);
    // Only an admin offers: the owner and a member never do.
    for (const n of NAMES) {
      expect(await offerOn(w.phone(n), "A")).toBeNull();
      expect(await offerOn(w.phone(n), "C")).toBeNull();
    }

    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: false,
    });
    await w.settle();
    for (const n of NAMES) {
      expect(await roleOn(w.phone(n), "B")).toBe("OWNER");
      expect(await roleOn(w.phone(n), "A")).toBe("ADMIN");
      // B's offer, taken, no longer counts; A, an admin now, offered by itself in turn.
      expect(await offerOn(w.phone(n), "B")).toBeNull();
      expect(await offerOn(w.phone(n), "A")).not.toBeNull();
    }
    expect(warns.filter(([m]) => m === "glog.change_refused")).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("a demoted admin's offer stops counting; made admin again, its phone offers afresh", async () => {
    await promote("B");
    const first = (await offerOn(w.phone("A"), "B"))!;
    expect(first).not.toBeNull();

    await promote("B", "MEMBER");
    // MUTATION: the applier keeping a demoted admin's offers — the old one is still on record.
    for (const n of NAMES) expect(await offerOn(w.phone(n), "B")).toBeNull();
    await expect(
      transferPrivateOwnership(w.phone("A").rt, {
        conversationId: CONV,
        newOwnerUserId: ACCOUNT.B,
        thenLeave: false,
      }),
    ).rejects.toMatchObject({ code: GROUP_TRANSFER_WITHOUT_OFFER });

    await promote("B");
    const again = (await offerOn(w.phone("A"), "B"))!;
    expect(again).not.toBeNull();
    expect(again.rev).toBeGreaterThan(first.rev);
    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: false,
    });
    await w.settle();
    for (const n of NAMES) expect(await roleOn(w.phone(n), "B")).toBe("OWNER");
    expect(warns.filter(([m]) => m === "glog.change_refused")).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("the owner who hands the group over before the offer landed is told by name; a moment later it works", async () => {
    // B's phone hears nothing of the log for now: it has not read its promotion.
    w.holdControl = (_from, to, type) => to === "B" && type.startsWith("glog.");
    await promote("B");
    expect(await offerOn(w.phone("A"), "B")).toBeNull();
    await expect(
      transferPrivateOwnership(w.phone("A").rt, {
        conversationId: CONV,
        newOwnerUserId: ACCOUNT.B,
        thenLeave: false,
      }),
    ).rejects.toMatchObject({ code: GROUP_TRANSFER_WITHOUT_OFFER });

    // B's phone comes online: it reads the promotion and offers, with nobody tapping.
    w.holdControl = null;
    await w.settle();
    expect(await offerOn(w.phone("A"), "B")).not.toBeNull();
    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: false,
    });
    await w.settle();
    for (const n of NAMES) expect(await roleOn(w.phone(n), "B")).toBe("OWNER");
    expect(w.jobErrors).toEqual([]);
  });
});

describe("a member who joined after the offer reads the hand-over it names", () => {
  it("A owner, B admin offers, C joins after; A hands the group to B: C sees B as owner and takes B's later root entry", async () => {
    await threePhones();
    w.paid = true;
    await createPrivateGroup(w.phone("A").rt, {
      creatorUserId: ACCOUNT.A,
      name: "Trip",
      memberUserIds: [ACCOUNT.B],
      conversationId: CONV,
    });
    await w.settle();
    await accept("B");
    await promote("B");
    expect(await offerOn(w.phone("A"), "B")).not.toBeNull();

    // C is invited and joins after B's offer landed: its reading starts at its invitation.
    await invitePrivateMembers(w.phone("A").rt, {
      conversationId: CONV,
      userIdsToAdd: [ACCOUNT.C],
    });
    await w.settle();
    await accept("C");
    expect(await statusOf(w.phone("C"), "C")).toBe("ACCEPTED");
    expect(await offerOn(w.phone("C"), "B")).toBeNull();

    // MUTATION: the transfer naming the offer by hash only — C holds no such offer, refuses the
    // entry, and still shows A as the owner.
    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: false,
    });
    await w.settle();
    for (const n of NAMES) {
      expect(await roleOn(w.phone(n), "B")).toBe("OWNER");
      expect(await roleOn(w.phone(n), "A")).toBe("ADMIN");
    }
    const ownerPubOn = async (n: Name) =>
      hexOfBytes(
        (await w.phone(n).db.runInTransaction(tx => w.phone(n).store.load(CONV, tx)))!.ownerPub!,
      );
    expect(await ownerPubOn("C")).toBe(await ownerPubOn("A"));

    // B's later root entry, under the owner key it took: the group back to A (who, an admin
    // again, offered by itself). C takes it as everyone does.
    await transferPrivateOwnership(w.phone("B").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.A,
      thenLeave: false,
    });
    await w.settle();
    for (const n of NAMES) {
      expect(await roleOn(w.phone(n), "A")).toBe("OWNER");
      expect(await roleOn(w.phone(n), "B")).toBe("ADMIN");
    }
    expect(await ownerPubOn("C")).toBe(await ownerPubOn("B"));
    expect(warns.filter(([m]) => m === "glog.change_refused")).toEqual([]);
    expect(w.jobErrors).toEqual([]);

    // And everyone still reads everyone.
    await everyoneSendsAndReads();
  });
});

/** The membership hash a phone's sender keys are bound to now. */
const membershipOf = async (p: Phone) =>
  p.db.runInTransaction(async tx => {
    const v = await privateChainVerdict({ store: p.store }, CONV, tx);
    if (v.kind !== "verified") throw new Error(`no verified log on ${p.name}`);
    return toBase64(v.head);
  });

const tailRevOf = async (p: Phone) =>
  (await p.db.runInTransaction(tx => p.store.load(CONV, tx)))!.tailRev!;

/**
 * A owner, B admin, C member, all reading each other; B removes C, C's phone erases the group;
 * A and B write while C is out; A invites C back to the same group. C has the card again.
 */
async function removedAndInvitedBack(): Promise<{ outRev: number; before: string }> {
  await threePhones();
  w.paid = true; // B is made an admin (T-ADMIN)
  await createGroup();
  await accept("B");
  await accept("C");
  await changePrivateRole(w.phone("A").rt, {
    conversationId: CONV,
    targetUserId: ACCOUNT.B,
    newRole: "ADMIN",
  });
  await w.settle();
  await everyoneSendsAndReads();
  const before = await membershipOf(w.phone("A"));

  await removePrivateMember(w.phone("B").rt, { conversationId: CONV, targetUserId: ACCOUNT.C });
  await w.settle();
  for (const n of ["A", "B"] as const) expect(await statusOf(w.phone(n), "C")).toBeNull();
  expect(await w.carryOutWipes("C")).toEqual({ wiped: 1, reopened: 0 });

  await w.send("A", CONV, "A, while C was out");
  await w.send("B", CONV, "B, while C was out");
  await w.settle();
  const outRev = await tailRevOf(w.phone("A"));

  await invitePrivateMembers(w.phone("A").rt, { conversationId: CONV, userIdsToAdd: [ACCOUNT.C] });
  await w.settle();
  return { outRev, before };
}

describe("the owner deletes a private group: every member's phone closes it", () => {
  let infos: Array<[string, unknown]>;
  beforeEach(async () => {
    infos = [];
    jest.spyOn(logger, "info").mockImplementation((m: string, f?: unknown) => {
      infos.push([m, f]);
    });
    await threePhones();
    w.paid = true; // B is made an admin (T-ADMIN)
    await createGroup();
    await accept("B");
    await accept("C");
    await changePrivateRole(w.phone("A").rt, {
      conversationId: CONV,
      targetUserId: ACCOUNT.B,
      newRole: "ADMIN",
    });
    await w.settle();
  });

  const stateOf = async (n: Name) =>
    (await w.phone(n).db.runInTransaction(tx => w.phone(n).store.load(CONV, tx)))?.state ?? null;
  const wipeOf = (n: Name) =>
    w
      .phone(n)
      .db.getFresh<{
        reason: string;
      }>(`SELECT reason FROM conversation_wipes WHERE conversation_id = ?`, [CONV]);
  /** The finals applied, in order, on every phone (B's first, then C's). */
  const applied = () =>
    infos
      .filter(
        ([m, f]) =>
          m === "glog.gone_final_applied" &&
          (f as { conversation_id: string }).conversation_id === CONV,
      )
      .map(([, f]) => f);

  it("an admin is refused; the owner deletes, and B (read up to it) and C (behind a pruned gap) both erase the group", async () => {
    // Only the owner deletes (as on main): an admin's tap is refused by name.
    await expect(
      deletePrivateGroup(w.phone("B").rt, { conversationId: CONV }),
    ).rejects.toMatchObject({ reason: "GROUP_AUTHOR_NOT_ALLOWED" });
    await w.settle();
    for (const n of NAMES) expect(await stateOf(n)).toBe("live");

    // C's phone is offline for the log's notices: it misses the rename, then the delete.
    w.holdControl = (_from, to, type) => to === "C" && type === "glog.notice";
    await updatePrivateSettings(w.phone("A").rt, {
      conversationId: CONV,
      changes: { name: "Trip 2" },
    });
    await w.settle();
    await deletePrivateGroup(w.phone("A").rt, { conversationId: CONV });
    await w.settle();

    // The owner's own phone, and B, which read the log up to the delete: the final entry is the
    // next one after B's tail, applied as a page.
    expect(await stateOf("A")).toBe("deleted");
    expect(await stateOf("B")).toBe("deleted");
    expect(await wipeOf("B")).toEqual({ reason: "deleted" });
    expect(applied()).toEqual([expect.objectContaining({ contiguous: true, state: "deleted" })]);
    expect(await stateOf("C")).toBe("live");

    // C comes back: the rename's notice wakes a read that the server answers GLOG_GONE, the log
    // pruned to its final entry past C's tail. The final is verified (receipt, owner key) and
    // applied without the span it never read.
    w.holdControl = null;
    await w.settle();
    expect(await stateOf("C")).toBe("deleted");
    expect(await wipeOf("C")).toEqual({ reason: "deleted" });
    expect(applied().slice(1)).toEqual([
      expect.objectContaining({ contiguous: false, state: "deleted" }),
    ]);
    for (const n of NAMES) expect(await w.carryOutWipes(n)).toEqual({ wiped: 1, reopened: 0 });

    // A daily read of a group that ended reads nothing and fails nothing.
    await w.phone("C").stack.runtime.daily(CONV);
    expect(
      warns.filter(([m]) => m === "after_commit.failed" || m === "glog.gone_final_unverified"),
    ).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("a gone answer whose final does not verify is said by name and leaves the group as it is; the true one closes it", async () => {
    w.holdControl = (_from, to, type) => to === "C" && type === "glog.notice";
    await updatePrivateSettings(w.phone("A").rt, {
      conversationId: CONV,
      changes: { name: "Trip 2" },
    });
    await w.settle();
    // B's admin key, as the log holds it at the delete: what a forged final is signed with.
    const b = w.phone("B");
    const adminSeed = (await b.db.runInTransaction(tx => b.store.adminLayer(CONV, tx)))!.layer
      .adminSignSeed;
    const logId = (await w.phone("C").db.runInTransaction(tx => w.phone("C").store.load(CONV, tx)))!
      .logId;
    await deletePrivateGroup(w.phone("A").rt, { conversationId: CONV });
    await w.settle();

    /** The final entry re-signed by the ADMIN key alone, with a receipt the server signs. */
    const adminSigned = (final: Readonly<Record<string, unknown>>) => {
      const hex = (k: string) => new Uint8Array(Buffer.from(final[k] as string, "hex"));
      const rev = final.rev as number;
      const wire = decodeClearWire(new Uint8Array(Buffer.from(final.clear as string, "base64")));
      const clear = encodeClearWire({
        body: wire.body,
        sigAdmin: ed25519Sign(adminSeed, adminSigMessage(wire.body)),
        sigOwner: null,
      });
      const hash = entryHashFromHashes(
        logId,
        rev,
        hex("prev_hash"),
        clear,
        hex("sealed_hash"),
        hex("removal_hash"),
      );
      return {
        ...final,
        clear: Buffer.from(clear).toString("base64"),
        entry_hash: hexOf(hash),
        whole: false,
        receipt: Buffer.from(
          ed25519Sign(TEST_ONLY_GLOG_RECEIPT_SEED, receiptMessage(logId, rev, hash)),
        ).toString("base64"),
      };
    };

    // The server's answer to C, tampered: first with no final entry, then with a final whose
    // receipt is not the server's, then a delete the admin key signed (a server that lets one
    // land: the receipt is good).
    const read = w.double.read.bind(w.double);
    let tamper: "none" | "receipt" | "admin" | null = "none";
    jest.spyOn(w.double, "read").mockImplementation(async req => {
      try {
        return await read(req);
      } catch (err) {
        if (!(err instanceof GlogGoneError) || tamper === null || !err.final) throw err;
        if (tamper === "none") throw new GlogGoneError(err.reason, null);
        if (tamper === "admin") {
          throw new GlogGoneError(err.reason, adminSigned(err.final), err.ownerChain);
        }
        const receipt = Buffer.from(err.final.receipt as string, "base64");
        receipt[0] ^= 1;
        throw new GlogGoneError(
          err.reason,
          { ...err.final, receipt: receipt.toString("base64") },
          err.ownerChain,
        );
      }
    });
    const unverified = () =>
      warns
        .filter(([m]) => m === "glog.gone_final_unverified")
        .map(([, f]) => (f as { reason: string }).reason);

    // C stays offline for the notices (it holds no receipt of the final entry): its daily
    // reads ask the log, and each tampered answer is said by name.
    const c = w.phone("C");
    // MUTATION: a gone answer wiping on the claim alone — C's group erased with no final entry.
    await c.stack.runtime.daily(CONV);
    expect(unverified()).toEqual(["GLOG_GONE_FINAL_MISSING"]);
    expect(await stateOf("C")).toBe("live");
    expect(await wipeOf("C")).toBeNull();

    tamper = "receipt";
    await c.stack.runtime.daily(CONV);
    expect(unverified()).toEqual(["GLOG_GONE_FINAL_MISSING", "GLOG_RECEIPT_INVALID"]);
    expect(await stateOf("C")).toBe("live");

    // MUTATION: the owner-key check dropped — the admin's delete erases C's group.
    tamper = "admin";
    await c.stack.runtime.daily(CONV);
    expect(unverified()).toEqual([
      "GLOG_GONE_FINAL_MISSING",
      "GLOG_RECEIPT_INVALID",
      "GLOG_GONE_FINAL_NOT_OWNER",
    ]);
    expect(await stateOf("C")).toBe("live");
    expect(await wipeOf("C")).toBeNull();

    // None failed the daily pass.
    expect(warns.filter(([m]) => m === "glog.frozen" || m === "after_commit.failed")).toEqual([]);
    expect(w.jobErrors).toEqual([]);

    tamper = null;
    await c.stack.runtime.daily(CONV);
    expect(await stateOf("C")).toBe("deleted");
    expect(await wipeOf("C")).toEqual({ reason: "deleted" });
    // The notices C missed arrive after it closed the group: nothing more is read or failed.
    w.holdControl = null;
    await w.settle();
    expect(await stateOf("C")).toBe("deleted");
    expect(warns.filter(([m]) => m === "after_commit.failed")).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });
});

describe("the owner leaves, the group passes to its admin, the admin deletes it: an offline member closes it too", () => {
  let infos: Array<[string, unknown]>;
  beforeEach(async () => {
    infos = [];
    jest.spyOn(logger, "info").mockImplementation((m: string, f?: unknown) => {
      infos.push([m, f]);
    });
    await threePhones();
    w.paid = true; // B is made an admin and takes the group (T-ADMIN, GROUP_TIER_OWNER)
    await createGroup();
    await accept("B");
    await accept("C");
    await promote("B");
  });

  const stateOf = async (n: Name) =>
    (await w.phone(n).db.runInTransaction(tx => w.phone(n).store.load(CONV, tx)))?.state ?? null;
  const wipeOf = (n: Name) =>
    w
      .phone(n)
      .db.getFresh<{
        reason: string;
      }>(`SELECT reason FROM conversation_wipes WHERE conversation_id = ?`, [CONV]);
  const unverified = () =>
    warns
      .filter(([m]) => m === "glog.gone_final_unverified")
      .map(([, f]) => f as { reason: string; rev: number | null });
  const appliedOn = () =>
    infos
      .filter(
        ([m, f]) =>
          m === "glog.gone_final_applied" &&
          (f as { conversation_id: string }).conversation_id === CONV,
      )
      .map(([, f]) => f);

  /**
   * C's app is closed: it hears nothing of the group (no control reaches it) and reads nothing.
   * A leaves, which hands the group to its admin B first (the transfer, under A's owner key,
   * rotating the owner key to B's offered one); B's rekey for A's leave runs; B deletes.
   */
  async function handOverThenDeleteWhileCIsAway(): Promise<{ transferRev: number }> {
    w.holdControl = (_from, to) => to === "C";
    const cTail = await tailRevOf(w.phone("C"));
    await transferPrivateOwnership(w.phone("A").rt, {
      conversationId: CONV,
      newOwnerUserId: ACCOUNT.B,
      thenLeave: true,
    });
    await w.settle();
    const b = w.phone("B");
    expect(await roleOn(b, "B")).toBe("OWNER");
    expect((await headOf(b))!.members.some(m => m.userId === ACCOUNT.A)).toBe(false);
    const transferRev = (await b.db.runInTransaction(tx => b.store.load(CONV, tx)))!.ownerChain.at(
      -1,
    )!.rev;
    expect(transferRev).toBeGreaterThan(cTail);
    w.clock += REKEY_WAIT_MAX_MS;
    await w.settle();
    await deletePrivateGroup(b.rt, { conversationId: CONV });
    await w.settle();
    expect(await stateOf("B")).toBe("deleted");
    // C never heard of any of it: still the group as it was, A its owner.
    expect(await tailRevOf(w.phone("C"))).toBe(cTail);
    expect(await stateOf("C")).toBe("live");
    expect(await roleOn(w.phone("C"), "A")).toBe("OWNER");
    return { transferRev };
  }

  it("C comes back: the gone answer's owner chain takes it from A's key to B's, and B's delete closes the group as on B's phone", async () => {
    await handOverThenDeleteWhileCIsAway();
    // C's app opens: the notices it missed wake a read, which the server answers GLOG_GONE with
    // the final entry and the transfer's clear (everything else of the log is gone).
    w.holdControl = null;
    await w.settle();
    // MUTATION: the walk dropped from `applyGoneFinal` (B's delete checked under A's key) — C
    // keeps the group, GLOG_GONE_FINAL_NOT_OWNER, exactly the device's log line.
    expect(unverified()).toEqual([]);
    expect(await stateOf("C")).toBe("deleted");
    expect(await wipeOf("C")).toEqual({ reason: "deleted" });
    expect(appliedOn()).toContainEqual(
      expect.objectContaining({ state: "deleted", contiguous: false, owner_changes_walked: 1 }),
    );
    expect(await w.carryOutWipes("C")).toEqual({ wiped: 1, reopened: 0 });
    // The owner key C verified the delete under is the one B took at the transfer.
    const ownerPubOf = async (n: Name) =>
      hexOfBytes(
        (await w.phone(n).db.runInTransaction(tx => w.phone(n).store.load(CONV, tx)))!.ownerPub!,
      );
    expect(await ownerPubOf("C")).toBe(await ownerPubOf("B"));
    // A daily read of the closed group reads nothing and fails nothing.
    await w.phone("C").stack.runtime.daily(CONV);
    expect(warns.filter(([m]) => m === "after_commit.failed" || m === "glog.frozen")).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("a chain that does not verify (a link signed by no owner, a rotation withheld, a link with a forged receipt) is said by name and leaves C's group as it is; the true one closes it", async () => {
    const { transferRev } = await handOverThenDeleteWhileCIsAway();
    const c = w.phone("C");
    const logId = (await c.db.runInTransaction(tx => c.store.load(CONV, tx)))!.logId;
    /** A chain link with its clear replaced, and the hash and receipt the server would give it. */
    const serverSigned = (k: Readonly<Record<string, unknown>>, clear: Uint8Array) => {
      const hex = (f: string) => new Uint8Array(Buffer.from(k[f] as string, "hex"));
      const rev = k.rev as number;
      const hash = entryHashFromHashes(
        logId,
        rev,
        hex("prev_hash"),
        clear,
        hex("sealed_hash"),
        hex("removal_hash"),
      );
      return {
        ...k,
        clear: Buffer.from(clear).toString("base64"),
        entry_hash: hexOf(hash),
        receipt: Buffer.from(
          ed25519Sign(TEST_ONLY_GLOG_RECEIPT_SEED, receiptMessage(logId, rev, hash)),
        ).toString("base64"),
      };
    };
    /** The transfer's clear, its owner signature made by a key that is no owner's. */
    const signedByNobody = (k: Readonly<Record<string, unknown>>) => {
      const wire = decodeClearWire(new Uint8Array(Buffer.from(k.clear as string, "base64")));
      const clear = encodeClearWire({
        body: wire.body,
        sigAdmin: wire.sigAdmin,
        sigOwner: ed25519Sign(new Uint8Array(32).fill(7), ownerSigMessage(wire.body)),
      });
      return serverSigned(k, clear);
    };
    const read = w.double.read.bind(w.double);
    let tamper: "forged" | "withheld" | "receipt" | null = "forged";
    jest.spyOn(w.double, "read").mockImplementation(async req => {
      try {
        return await read(req);
      } catch (err) {
        if (!(err instanceof GlogGoneError) || tamper === null || !err.ownerChain) throw err;
        const chain = err.ownerChain as Array<Record<string, unknown>>;
        // The double hands exactly the transfer: the log's one owner change after genesis.
        expect(chain.map(k => k.rev)).toEqual([transferRev]);
        if (tamper === "withheld") throw new GlogGoneError(err.reason, err.final, []);
        if (tamper === "forged") {
          throw new GlogGoneError(err.reason, err.final, [signedByNobody(chain[0])]);
        }
        const receipt = Buffer.from(chain[0].receipt as string, "base64");
        receipt[0] ^= 1;
        throw new GlogGoneError(err.reason, err.final, [
          { ...chain[0], receipt: receipt.toString("base64") },
        ]);
      }
    });

    // C's daily read asks the log; each tampered answer is said by name.
    // MUTATION: the walk's signature check dropped — the forged link hands on B's key and C's
    // group is erased.
    await c.stack.runtime.daily(CONV);
    expect(unverified()).toEqual([
      expect.objectContaining({ reason: "GLOG_GONE_CHAIN_FORGED", rev: transferRev }),
    ]);
    expect(await stateOf("C")).toBe("live");
    expect(await wipeOf("C")).toBeNull();

    // A server that withholds the rotation: the final does not verify under A's key.
    tamper = "withheld";
    await c.stack.runtime.daily(CONV);
    expect(unverified().map(u => u.reason)).toEqual([
      "GLOG_GONE_CHAIN_FORGED",
      "GLOG_GONE_FINAL_NOT_OWNER",
    ]);
    expect(await stateOf("C")).toBe("live");

    // MUTATION: the walk's receipt check dropped — the link with a forged receipt is walked and
    // C's group is erased.
    tamper = "receipt";
    await c.stack.runtime.daily(CONV);
    expect(unverified().map(u => u.reason)).toEqual([
      "GLOG_GONE_CHAIN_FORGED",
      "GLOG_GONE_FINAL_NOT_OWNER",
      "GLOG_GONE_CHAIN_RECEIPT_INVALID",
    ]);
    expect(await stateOf("C")).toBe("live");
    expect(await wipeOf("C")).toBeNull();
    expect(await roleOn(c, "A")).toBe("OWNER");
    // None failed the daily pass, and none froze the group.
    expect(warns.filter(([m]) => m === "glog.frozen" || m === "after_commit.failed")).toEqual([]);
    expect(w.jobErrors).toEqual([]);

    tamper = null;
    await c.stack.runtime.daily(CONV);
    expect(await stateOf("C")).toBe("deleted");
    expect(await wipeOf("C")).toEqual({ reason: "deleted" });
    expect(appliedOn()).toContainEqual(
      expect.objectContaining({ state: "deleted", contiguous: false, owner_changes_walked: 1 }),
    );
  });
});

describe("a member removed and invited back to the same group", () => {
  it("C's first message after accepting again reaches A and B, also when its inviter has not read the accept yet; nothing from while C was out reaches C", async () => {
    const { outRev, before } = await removedAndInvitedBack();
    // C's floor is the re-invitation's rev: what A and B wrote while C was out is below it.
    for (const n of ["A", "B"] as const) {
      const floor = await w
        .phone(n)
        .db.runInTransaction(tx => logJoinFloor(w.phone(n).store, CONV, ACCOUNT.C, tx));
      expect(floor.kind).toBe("at");
      expect(belowLogFloor(outRev, floor)).toBe(true);
    }

    // A, the inviter, is offline for the log's notices: C's key reaches it through the door the
    // invitation carried before A has read C's accept (on the device: the owner, who re-invited).
    w.holdControl = (_from, to, type) => to === "A" && type.startsWith("glog.");
    await accept("C");
    expect(await statusOf(w.phone("C"), "C")).toBe("ACCEPTED");
    expect(await statusOf(w.phone("A"), "C")).not.toBe("ACCEPTED");
    // The group with C back in is the membership from before its removal, hash for hash: the
    // recurrence the binding met on the device.
    expect(await membershipOf(w.phone("C"))).toBe(before);

    await w.send("C", CONV, "C is back");
    await w.settle();
    // A parked the key it could not judge yet and read the log for it; it never refused it.
    // MUTATION: the binding judged by its hash alone — A refuses C's key as stale, for the epoch.
    expect(warns.filter(([m]) => m === "groupCrypto.sender_key_refused_on_receipt")).toEqual([]);
    expect(await statusOf(w.phone("A"), "C")).toBe("ACCEPTED");
    expect(w.phone("A").opened.map(o => o.text)).toContain("C is back");

    w.holdControl = null;
    await w.settle();
    expect(w.phone("B").opened.map(o => o.text)).toContain("C is back");
    await w.send("A", CONV, "A, after C came back");
    await w.send("B", CONV, "B, after C came back");
    await w.settle();
    const atC = w.phone("C").opened.map(o => o.text);
    expect(atC).toEqual(expect.arrayContaining(["A, after C came back", "B, after C came back"]));
    expect(atC.filter(t => t.includes("while C was out"))).toEqual([]);
    expect(w.pendingMessages()).toEqual([]);
    expect(w.unopened).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("a message C writes while its accept is on its way waits for the accept, and is sealed at the head that holds C", async () => {
    await removedAndInvitedBack();
    const c = w.phone("C");
    expect(await acceptPrivateInvitation(c.rt, { conversationId: CONV })).toBe("queued");

    // Not a member until the accept lands: nothing is sealed under a membership without C.
    // MUTATION: the sealer's check dropped — C's key is bound to a membership without C.
    await expect(w.send("C", CONV, "too early")).rejects.toThrow(GroupStateUnsendableError);
    await expect(w.send("C", CONV, "too early")).rejects.toMatchObject({ kind: "not-a-member" });

    // The composer's write, as the tap queues it: held behind the accept, not planned.
    const { outbox_id } = await c.db.runInTransaction(tx =>
      c.outbox.enqueue(tx, {
        op: GRP_SEND_OP,
        idempotency_key: "c-written-while-accepting",
        conversation_id: CONV,
        payload: { message_id: "c-written-while-accepting", conversation_id: CONV },
      }),
    );
    const due = async () => (await c.outbox.peekDue(50)).map(r => r.op);
    // MUTATION: the hold dropped — the message is due before C is a member.
    expect(await due()).toContain(GROUP_LOG_APPEND_OP);
    expect(await due()).not.toContain(GRP_SEND_OP);
    expect(await c.outbox.peekDueOfOps([GRP_SEND_OP], 10)).toEqual([]);

    await w.settle();
    // The accept landed (applied and settled in one transaction): the message goes now, sealed
    // at a head that lists C.
    expect(await statusOf(c, "C")).toBe("ACCEPTED");
    expect((await c.outbox.peekDueOfOps([GRP_SEND_OP], 10)).map(r => r.outbox_id)).toEqual([
      outbox_id,
    ]);
    await c.outbox.markSynced(outbox_id);

    await w.send("C", CONV, "C, first after the accept");
    await w.settle();
    for (const n of ["A", "B"] as const) {
      expect(w.phone(n).opened.map(o => o.text)).toContain("C, first after the accept");
    }
    expect(warns.filter(([m]) => m === "groupCrypto.sender_key_refused_on_receipt")).toEqual([]);
    expect(w.unopened).toEqual([]);
    expect(w.jobErrors).toEqual([]);
  });

  it("C, offline for the log's notices, gets its removal and its re-invitation invite-first: kept untold, the log read, the erase keeps it, then shown and told once", async () => {
    await threePhones();
    w.paid = true; // B is made an admin (T-ADMIN)
    await createGroup();
    await accept("B");
    await accept("C");
    await changePrivateRole(w.phone("A").rt, {
      conversationId: CONV,
      targetUserId: ACCOUNT.B,
      newRole: "ADMIN",
    });
    await w.settle();
    const c = w.phone("C");
    c.told.length = 0;
    // C hears none of the log's notices: the removal reaches it only through its own read.
    w.holdControl = (_from, to, type) => to === "C" && type === "glog.notice";
    await removePrivateMember(w.phone("B").rt, { conversationId: CONV, targetUserId: ACCOUNT.C });
    await w.settle();
    expect(await statusOf(c, "C")).toBe("ACCEPTED");
    await invitePrivateMembers(w.phone("A").rt, {
      conversationId: CONV,
      userIdsToAdd: [ACCOUNT.C],
    });
    await w.settle();

    // The invitation was kept, C's log read past the removal (the erase armed), and nothing told
    // while that erase is owed.
    // MUTATION (GroupLogRuntime.onInvitation): the stale head decides — the invitation is dropped
    // GROUP_ALREADY_MEMBER and C ends removed, with no invitation (i13).
    const kept = () =>
      c.db.getAllFresh<{ tell_owed: number }>(
        `SELECT tell_owed FROM group_log_invitations_in WHERE conversation_id = ?`,
        [CONV],
      );
    expect(await kept()).toEqual([{ tell_owed: 1 }]);
    expect((await c.db.runInTransaction(tx => c.store.load(CONV, tx)))?.state).toBe("left");
    expect(c.told).toEqual([]);

    // The erase is carried out; it keeps the invitation, which is followed and told at once.
    // MUTATION (wipeConversation's ROW_ERASE): the erase deletes `group_log_invitations_in` —
    // nothing is left to follow, and C has no invitation.
    expect(await w.carryOutWipes("C")).toEqual({ wiped: 1, reopened: 0 });
    await w.settle();
    expect(c.told).toEqual([{ conversationId: CONV, how: "judged" }]);
    expect(await kept()).toEqual([]);
    expect(await statusOf(c, "C")).toBe("PENDING");
    await accept("C");
    expect(await statusOf(c, "C")).toBe("ACCEPTED");
    w.holdControl = null;
    await w.settle();
    for (const n of ["A", "B"] as const) expect(await statusOf(w.phone(n), "C")).toBe("ACCEPTED");
    expect(c.told).toEqual([{ conversationId: CONV, how: "judged" }]);
    expect(w.jobErrors).toEqual([]);
  });

  it("the outbox's spelling of the group ops is the planners' and the writer's", () => {
    expect(GROUP_LOG_APPEND_OP_SQL).toBe(GROUP_LOG_APPEND_OP);
    expect([...GRP_CONTENT_OPS].sort()).toEqual(
      [GRP_SEND_OP, GRP_EDIT_OP, GRP_DELETE_OP, GRP_REACT_OP, GRP_PIN_OP, GRP_RECEIPT_OP].sort(),
    );
  });
});
