/**
 * What the door pass owes each contact (R-D, R-F):
 *
 *  - `handoverDue`: a new door on the epoch, on a lapsed coverage with nothing handed since the
 *    peer's word, on a statement owed that nothing covers (or half an epoch on); a statement alone
 *    when covered; nothing for a co-member whose door is not held; a refused hand-over waited out;
 *  - the steady state: an on-time renewal to a covered peer seals PLAIN;
 *  - a co-member pair converges to one box, one forced hand-over, one statement, then no boxes,
 *    and two devices answering each other's words do not loop (phase lock);
 *  - a hand-over refused for good gives its door back and is handed again after the interval;
 *  - the replacement door survives the peer's merge, the removed device's held doors closed.
 */
import { requestDm } from "@/core/use-cases/dm/requestDm";
import { acceptDm } from "@/core/use-cases/dm/acceptDm";
import {
  DOOR_EPOCH_MS,
  FORCED_CO_MEMBER_HANDOVERS,
  HANDOVER_SEAL_WAIT_MS,
  HANDED_DOORS_KEPT_PER_PEER,
  HANDOVER_POOL_RESERVE,
  NON_PRIMARY_DUTY_DELAY_MS,
  NON_PRIMARY_STATEMENT_DELAY_MS,
  STATED_DOOR_MARGIN_MS,
} from "@/config/deliveryTiming";
import {
  DoorPoolEmptyError,
  dutyHere,
  handoverDue,
  heldDoorToState,
  peerWordAtLocal,
  refusalWaitMs,
  POOL_MIN_LIFE_MS,
  readContact,
  ROTATION_MIN_INTERVAL_MS,
  type ContactBody,
  type DoorFromPeer,
  type DoorToPeer,
  type HandedDoor,
} from "@/infrastructure/delivery/doorKeeper";
import { handoverProofNeed } from "@/infrastructure/delivery/DepositScheduler";
import { HANDOVER_DOOR_REVOKED } from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { mergeRecord } from "@/data/crypto/v2/accountRecord";
import { PairDoors } from "@/infrastructure/grouplog/pairDoors";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { deliver, goLive, makeParty, type Party } from "../helpers/w1Party";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 10, 22, 12);
const NOW_MIN = Math.floor(NOW / 60_000);
const hex = (n: number) => n.toString(16).padStart(32, "0");
const OWN = new Set(["dev-a"]);

const handed = (n: number, over: Partial<DoorToPeer> = {}): DoorToPeer => ({
  door_id: hex(n),
  token: `t${n}.mac`,
  expires_min: NOW_MIN + 4 * 1440,
  issued_by_device: "dev-a",
  handed_at: NOW - DAY,
  ...over,
});
const from = (n: number, over: Record<string, unknown> = {}) => ({
  door_id: hex(100 + n),
  token: `p${n}.mac`,
  expires_min: NOW_MIN + 5 * 1440,
  issuer_device: "peer-1",
  received_at: NOW - DAY,
  ...over,
});
const contact = (over: Partial<ContactBody> = {}): ContactBody => ({
  conversation_id: "c-1",
  generation: 1,
  state: "active",
  state_at: 1,
  doors_from_peer: [from(1)],
  doors_to_peer: [handed(1)],
  peer_names: { door_id: hex(1), at: NOW - DAY + 1000 },
  named: { door_id: hex(101), at: NOW - DAY },
  exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
  ...over,
});
const due = (
  c: ContactBody,
  now = NOW,
  opts: {
    canRenew?: boolean;
    serverNowMs?: number;
    primary?: boolean;
    recordsCurrent?: boolean;
    tokensSpare?: boolean;
  } = {},
) =>
  handoverDue(c, now, OWN, DOOR_EPOCH_MS, {
    serverNowMs: opts.serverNowMs ?? now,
    canRenew: opts.canRenew ?? true,
    primary: opts.primary ?? opts.canRenew ?? true,
    recordsCurrent: opts.recordsCurrent,
    tokensSpare: opts.tokensSpare,
  });

describe("handoverDue", () => {
  it("nothing while the stated door covers, the newest hand is fresh and the peer was told what is held", () => {
    expect(due(contact())).toBeNull();
  });

  it("renew on the epoch", () => {
    // MUTATION (epoch test inverted): doors run out in a week.
    expect(due(contact({ doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS })] }))).toBe(
      "renew",
    );
    // Never a door handed: due at once.
    expect(due(contact({ doors_to_peer: [] }))).toBe("renew");
  });

  it("renew when the stated door runs out within the margin and nothing was handed since the peer's word; not while a newer hand-over is on its way", () => {
    const lapsing = handed(1, { expires_min: NOW_MIN + STATED_DOOR_MARGIN_MS / 60_000 });
    expect(due(contact({ doors_to_peer: [lapsing] }))).toBe("renew");
    // Named none (its box, a door-bearing hand-over without `holds_door`): the same.
    expect(due(contact({ peer_names: { door_id: null, at: NOW - 1000 } }))).toBe("renew");
    // A door handed after the word: its answer is awaited, not another door.
    // MUTATION (`newest <= sinceWord` dropped): a door every pass until the peer answers.
    expect(
      due(contact({ doors_to_peer: [lapsing, handed(2, { handed_at: NOW - 60_000 })] })),
    ).toBeNull();
  });

  it("state when a statement is owed and covered; renew when owed and uncovered, or half an epoch on", () => {
    const owed = { named: { door_id: hex(999), at: NOW - DAY } };
    expect(due(contact(owed))).toBe("state");
    expect(
      due(contact({ ...owed, doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS / 2 })] })),
    ).toBe("renew");
    const lapsedFresh = contact({
      ...owed,
      doors_to_peer: [handed(1, { expires_min: NOW_MIN + 60 }), handed(2, { handed_at: NOW })],
    });
    // Owed and uncovered, but a door was handed this very minute: not before the rotation
    // interval, and no statement while nothing covers it.
    expect(due(lapsedFresh)).toBeNull();
    expect(due(lapsedFresh, NOW + ROTATION_MIN_INTERVAL_MS)).toBe("renew");
    // Nothing held to name: nothing owed.
    expect(due(contact({ ...owed, doors_from_peer: [] }))).toBeNull();
  });

  it("a co-member whose door this account does not hold is owed nothing: its box is its road", () => {
    expect(due(contact({ state: "co_member", doors_from_peer: [], doors_to_peer: [] }))).toBeNull();
    expect(due(contact({ state: "co_member", doors_to_peer: [] }))).toBe("renew");
  });

  it("a hand-over refused for good is handed again only after its back-off (a statement may go meanwhile)", () => {
    const refused = contact({
      doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS })],
      handover_refused: { at: NOW - 60_000, wait_ms: ROTATION_MIN_INTERVAL_MS },
    });
    // MUTATION (no wait): handed again every pass, refused every pass.
    expect(due(refused)).toBeNull();
    expect(due(refused, NOW - 60_000 + ROTATION_MIN_INTERVAL_MS)).toBe("renew");
    expect(due({ ...refused, named: { door_id: hex(999), at: 1 } })).toBe("state");
    // A landed hand-over's word ends the back-off.
    expect(due({ ...refused, handover_refused: { at: NOW - 60_000, wait_ms: 0 } })).toBe("renew");
  });

  it("the back-off doubles per refusal in a row up to an epoch; a refusal naming the hand-over waits an epoch at once", () => {
    let word: ContactBody["handover_refused"];
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const wait = refusalWaitMs(word, DOOR_EPOCH_MS, false);
      waits.push(wait);
      word = { at: NOW, wait_ms: wait };
    }
    // MUTATION (a fixed interval): a refusal that never ends is retried every hour for ever.
    expect(waits.slice(0, 4)).toEqual([1, 2, 4, 8].map(k => k * ROTATION_MIN_INTERVAL_MS));
    expect(Math.max(...waits)).toBe(DOOR_EPOCH_MS);
    expect(waits.at(-1)).toBe(DOOR_EPOCH_MS);
    // MUTATION (roster-proof-unfit backed off like any): retried within the hour, refused again.
    expect(refusalWaitMs(undefined, DOOR_EPOCH_MS, true)).toBe(DOOR_EPOCH_MS);
    // After a landed hand-over (`wait_ms` 0) the next refusal starts at the interval again.
    expect(refusalWaitMs({ at: NOW, wait_ms: 0 }, DOOR_EPOCH_MS, false)).toBe(
      ROTATION_MIN_INTERVAL_MS,
    );
  });

  it("no renewal within the rotation interval of the newest hand, whatever the word; a word naming a door never handed triggers nothing", () => {
    // The peer's word "none" a minute after a door handed a minute ago: wanted, floored.
    const fresh = contact({
      doors_to_peer: [handed(1, { handed_at: NOW - 60_000 })],
      peer_names: { door_id: null, at: NOW - 1000 },
    });
    // MUTATION (no floor): a door for every word, one every five seconds.
    expect(due(fresh)).toBeNull();
    expect(due(fresh, NOW - 60_000 + ROTATION_MIN_INTERVAL_MS)).toBe("renew");
    // A word naming an id never handed (noise) beside a proofed door: nothing.
    const junk = contact({
      doors_to_peer: [handed(1, { proofed: true })],
      peer_names: { door_id: hex(4242), at: NOW - 1000 },
    });
    // MUTATION (any word since the hand counts): the peer's noise hands a door an hour.
    expect(due(junk)).toBeNull();
    // The same instant, a word of "none": a word on record, after the newest hand.
    expect(due({ ...junk, peer_names: { door_id: null, at: NOW - 1000 } })).toBe("renew");
  });

  it("the word's server-clock stamp is moved to this device's clock and clamped to now", () => {
    const c = contact({
      doors_to_peer: [handed(1, { handed_at: NOW - 2 * 3600_000, proofed: true })],
      peer_names: { door_id: null, at: NOW + 10 * 3600_000 },
    });
    // A word stamped ten hours ahead reads as now — after the hand: renew.
    expect(peerWordAtLocal(c, NOW, NOW)).toBe(NOW);
    // The server runs 3 h ahead of this device: a word said (server time) 1 h before the server's
    // now was said 1 h ago here — after the hand two hours ago.
    const ahead = { ...c, peer_names: { door_id: null, at: NOW + 2 * 3600_000 } };
    expect(peerWordAtLocal(ahead, NOW, NOW + 3 * 3600_000)).toBe(NOW - 3600_000);
    expect(due(ahead, NOW, { serverNowMs: NOW + 3 * 3600_000 })).toBe("renew");
    // MUTATION (the stamp read as this device's clock): a word said 4 h before the server's now
    //   (2 h before the hand, here) reads as later than the hand, and a door goes.
    const before = { ...c, peer_names: { door_id: null, at: NOW - 3600_000 } };
    expect(due(before, NOW, { serverNowMs: NOW + 3 * 3600_000 })).toBeNull();
  });

  it("a lapsed coverage after a PLAIN seal renews (proved); a proofed newest spares it", () => {
    // The peer named door 1, which runs out within the margin; the newest door (2) was sealed
    // plain, after the word: the peer, away, will hold only a hand-over it cannot judge.
    const plain = contact({
      doors_to_peer: [
        handed(1, { expires_min: NOW_MIN + 60, handed_at: NOW - 4 * DAY }),
        handed(2, { handed_at: NOW - 2 * 3600_000, queued: true, plain: true }),
      ],
      peer_names: { door_id: hex(1), at: NOW - 4 * DAY + 1000 },
    });
    // MUTATION (T3 not asked): nothing until the next epoch.
    expect(due(plain)).toBe("renew");
    const proved = {
      ...plain,
      doors_to_peer: [plain.doors_to_peer[0], { ...plain.doors_to_peer[1], proofed: true }],
    };
    expect(due(proved)).toBeNull();
    // A box's door is never a proofed hand-over, nor the newest hand.
    const boxed = {
      ...plain,
      doors_to_peer: [plain.doors_to_peer[0], { ...plain.doors_to_peer[1], box: true }],
    };
    expect(due(boxed)).toBe("renew");
    // Only after a plain SEAL — a door of an older build (no flags) or one still awaiting its
    //   seal is no plain hand-over.
    // MUTATION (`!proofed` as the test): a hand-over on its way, or of an older build, renewed
    //   every hour.
    const unflagged = { ...plain.doors_to_peer[1], queued: undefined, plain: undefined };
    expect(due({ ...plain, doors_to_peer: [plain.doors_to_peer[0], unflagged] })).toBeNull();
  });

  it("nothing more while a live hand-over of this generation awaits its seal; not once parked, nor past an epoch", () => {
    // Wanted: a statement owed, nothing covering it (the peer named none of ours).
    const waiting = handed(2, { handed_at: NOW - DOOR_EPOCH_MS / 2, queued: true });
    const first = handed(1, { handed_at: NOW - DOOR_EPOCH_MS - DAY });
    const c = contact({
      doors_to_peer: [first, waiting],
      peer_names: { door_id: null, at: NOW - DOOR_EPOCH_MS },
      named: { door_id: hex(999), at: NOW - DAY },
    });
    // MUTATION (U1 not asked): a door every epoch (and every hour on a lapse) for a peer that
    //   cannot be reached, each one more pending row.
    expect(due(c)).toBeNull();
    // Sealed (either way): due again.
    expect(due({ ...c, doors_to_peer: [first, { ...waiting, plain: true }] })).toBe("renew");
    expect(due({ ...c, doors_to_peer: [first, { ...waiting, proofed: true }] })).toBe("renew");
    // Its row parked (sent again only by a boot): it holds nothing.
    // MUTATION (parked not read): the contact's renewal waits for the door's week.
    expect(due({ ...c, doors_to_peer: [first, { ...waiting, parked: true }] })).toBe("renew");
    // Never sealed nor settled an epoch on (a row of a device no longer the primary): due.
    // MUTATION (no age bound): null until the door runs out.
    const stale = { ...waiting, handed_at: NOW - HANDOVER_SEAL_WAIT_MS };
    expect(due({ ...c, doors_to_peer: [first, stale] })).toBe("renew");
    expect(
      due({ ...c, doors_to_peer: [first, { ...stale, handed_at: stale.handed_at + 60_000 }] }),
    ).toBeNull();
    // Its door run out: it can never land, and holds nothing.
    const dead = { ...waiting, expires_min: NOW_MIN - 1 };
    expect(due({ ...c, doors_to_peer: [first, dead] })).toBe("renew");
    // The peer named it: it holds it.
    expect(due({ ...c, peer_names: { door_id: waiting.door_id, at: NOW - 1000 } }, NOW)).toBe(
      "renew",
    );
    // Handed by a removed device of ours: no road of ours.
    expect(
      due({ ...c, doors_to_peer: [first, { ...waiting, issued_by_device: "dev-gone" }] }),
    ).toBe("renew");
    // A statement may still go while it waits.
    const owed = contact({
      doors_to_peer: [handed(1), { ...waiting, handed_at: NOW - 2 * 3600_000 }],
      named: { door_id: hex(999), at: NOW - DAY },
    });
    expect(due(owed)).toBe("state");
  });

  it("an active contact with no door of the peer's and no live intro door is the lookup's, not the pass's", () => {
    const doorless = contact({ doors_from_peer: [], doors_to_peer: [] });
    // MUTATION: a hand-over every epoch waits AWAITING_DOOR beside the lookup.
    expect(due(doorless)).toBeNull();
    const intro = {
      door_id: hex(300),
      token: "intro.mac",
      expires_min: NOW_MIN + 1440,
    };
    expect(due({ ...doorless, peer_intro: intro })).toBe("renew");
    expect(due({ ...doorless, peer_intro: { ...intro, closed_at: 1 } })).toBeNull();
  });

  it("no live hand-over door from a standing device of ours is a renewal now", () => {
    const c = contact({ doors_to_peer: [handed(1, { issued_by_device: "dev-gone" })] });
    // MUTATION (only the epoch): after a removal the contact holds dead doors for three days.
    expect(due(c)).toBe("renew");
  });

  it("a device that is not the primary states a door only after it had time to hear a sibling's statement", () => {
    const fresh = contact({
      doors_from_peer: [from(1, { received_at: NOW - 60_000 })],
      named: { door_id: hex(999), at: NOW - DAY },
    });
    // MUTATION (U9 no wait): every device of the account states the new door at once.
    expect(due(fresh, NOW, { canRenew: false, primary: false })).toBeNull();
    expect(
      due(fresh, NOW + NON_PRIMARY_STATEMENT_DELAY_MS, { canRenew: false, primary: false }),
    ).toBe("state");
    expect(due(fresh, NOW, { canRenew: false, primary: true })).toBe("state");
  });

  it("U6: `named.at` and the refusal's `at` are read on the server's clock", () => {
    const owed = contact({ named: { door_id: hex(999), at: NOW + 3 * 3600_000 - 60_000 } });
    // Said a minute ago on the server, whose clock runs three hours ahead of this device.
    // MUTATION (the device clock): read as said three hours from now, and no statement for hours.
    expect(due(owed, NOW, { serverNowMs: NOW + 3 * 3600_000 })).toBeNull();
    expect(due(owed, NOW, { serverNowMs: NOW + 4 * 3600_000 })).toBe("state");
    const refused = contact({
      doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS })],
      handover_refused: {
        at: NOW + 3 * 3600_000 - 2 * ROTATION_MIN_INTERVAL_MS,
        wait_ms: ROTATION_MIN_INTERVAL_MS,
      },
    });
    expect(due(refused, NOW, { serverNowMs: NOW + 3 * 3600_000 })).toBe("renew");
  });

  it("a box's door postpones no renewal", () => {
    const c = contact({
      state: "co_member",
      doors_to_peer: [handed(1, { handed_at: NOW - 60_000, box: true })],
    });
    // MUTATION (box doors counted as the newest hand): the direct renewal waits an epoch.
    expect(due(c)).toBe("renew");
  });

  it("a device that is not the primary states (after U9's wait), and never renews", () => {
    const owed = contact({ named: { door_id: hex(999), at: NOW - DAY } });
    expect(due(owed, NOW, { canRenew: false })).toBe("state");
    expect(due(contact({ doors_to_peer: [] }), NOW, { canRenew: false })).toBeNull();
    // Told within the rotation interval: no second statement (the record's `named`).
    expect(due({ ...owed, named: { door_id: hex(999), at: NOW - 60_000 } })).toBeNull();
  });

  describe("any device keeps the doors once the primary is late (the primary goes first)", () => {
    const sibling = { primary: false, recordsCurrent: true };
    it("a sibling with current records renews only once the duty has stood five minutes", () => {
      const epochAt = (ago: number) =>
        contact({ doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS - ago })] });
      // MUTATION (no delay in `dutyHere`): two devices open at once both hand the same door.
      expect(due(epochAt(4 * 60_000), NOW, sibling)).toBeNull();
      expect(due(epochAt(NON_PRIMARY_DUTY_DELAY_MS), NOW, sibling)).toBe("renew");
      // The primary: at once.
      expect(due(epochAt(0), NOW, { primary: true })).toBe("renew");
    });

    it("a sibling whose records are not current renews nothing, however overdue", () => {
      const overdue = contact({
        doors_to_peer: [handed(1, { handed_at: NOW - DOOR_EPOCH_MS - DAY })],
      });
      // MUTATION (`recordsCurrent` not asked): a phone opened after a week hands every contact a door.
      expect(due(overdue, NOW, { primary: false, recordsCurrent: false })).toBeNull();
      expect(due(overdue, NOW, sibling)).toBe("renew");
    });

    it("the duty rule itself", () => {
      const base = { primary: false, recordsCurrent: true, dueSinceMs: NOW, nowMs: NOW };
      expect(dutyHere({ ...base, primary: true })).toBe(true);
      expect(dutyHere(base)).toBe(false);
      expect(dutyHere({ ...base, nowMs: NOW + NON_PRIMARY_DUTY_DELAY_MS })).toBe(true);
      expect(
        dutyHere({ ...base, recordsCurrent: false, nowMs: NOW + NON_PRIMARY_DUTY_DELAY_MS }),
      ).toBe(false);
    });
  });

  describe("a phone with no door of an active contact asks through the contact's intro door, once per loss", () => {
    const intro = { door_id: hex(300), token: "intro.mac", expires_min: NOW_MIN + 1440 };
    // Our doors live and fresh, the peer's last door closed an hour ago.
    const lost = (over: Partial<ContactBody> = {}) =>
      contact({
        doors_from_peer: [from(1, { closed_at: NOW - 3600_000 })],
        doors_to_peer: [handed(1, { handed_at: NOW - 2 * 3600_000 })],
        peer_intro: intro,
        ...over,
      });

    it("asks, then asks no more for that loss, also past the hourly floor", () => {
      // MUTATION (no ask reason): silent until the epoch, as the pair that stopped for a week.
      expect(due(lost())).toBe("renew");
      const asked = lost({
        doors_to_peer: [
          handed(1, { handed_at: NOW - 2 * 3600_000 }),
          handed(2, { handed_at: NOW - 30 * 60_000 }),
        ],
      });
      expect(due(asked)).toBeNull();
      // MUTATION (no `asked`): a door every hour to a peer that cannot answer.
      expect(due(asked, NOW + 2 * ROTATION_MIN_INTERVAL_MS)).toBeNull();
    });

    it("a second loss asks once more", () => {
      const relost = lost({
        doors_from_peer: [
          from(1, { closed_at: NOW - 3600_000 }),
          from(2, { closed_at: NOW - 60_000, received_at: NOW - 20 * 60_000 }),
        ],
        doors_to_peer: [
          handed(1, { handed_at: NOW - 2 * 3600_000 }),
          handed(2, { handed_at: NOW - 50 * 60_000 - ROTATION_MIN_INTERVAL_MS }),
        ],
      });
      expect(due(relost)).toBe("renew");
    });

    it("no ask while the intro tokens are at their reserve", () => {
      // MUTATION (`tokensSpare` not asked): the person's own search finds no token.
      expect(due(lost(), NOW, { tokensSpare: false })).toBeNull();
    });

    it("a sibling asks too once its records are current and the loss stood five minutes", () => {
      const sibling = { primary: false, recordsCurrent: true };
      expect(
        due(lost({ doors_from_peer: [from(1, { closed_at: NOW - 60_000 })] }), NOW, sibling),
      ).toBeNull();
      expect(due(lost(), NOW, sibling)).toBe("renew");
    });

    it("a co-member is never asked this way: its box is its road", () => {
      expect(due(lost({ state: "co_member" }))).toBeNull();
    });
  });

  it("the margin's arithmetic: a door handed with the pool's least life, renewed an epoch and a pass later, still covers by the margin — the renewal seals plain", () => {
    const handedAt = NOW;
    const doorExp = Math.floor((handedAt + POOL_MIN_LIFE_MS) / 60_000);
    const renewalAt = handedAt + DOOR_EPOCH_MS + 60 * 60 * 1000;
    const left = doorExp * 60_000 - renewalAt;
    expect(left).toBeGreaterThanOrEqual(23 * 3600 * 1000 - 60_000);
    expect(
      handoverProofNeed({
        handed: { doorId: hex(9), expiresMin: Math.floor(renewalAt / 60_000) + 7 * 1440 },
        stated: [{ doorId: hex(1), expiresMin: doorExp }],
        nowMin: Math.floor(renewalAt / 60_000),
        marginMin: STATED_DOOR_MARGIN_MS / 60_000,
      }),
    ).toBe("none");
  });
});

// ── Parties ─────────────────────────────────────────────────────────────────

const introOf = (p: Party): HandedDoor =>
  JSON.parse(
    (
      p.db.raw.prepare(`SELECT body FROM account_records_local WHERE kind = 'intro'`).get() as {
        body: string;
      }
    ).body,
  );

async function friends(): Promise<{ A: Party; B: Party }> {
  const A = makeParty("alice");
  const B = makeParty("bob");
  await goLive(A);
  await goLive(B);
  await link(A, B);
  return { A, B };
}

/** A requests, B accepts: the pair holds one first-of-relation door each way. */
async function link(A: Party, B: Party): Promise<void> {
  const { conversationId } = await requestDm(
    { peerUserId: B.userId, door: { via: "intro", door: introOf(B), peerTier: "FREE" } },
    A.deps,
  );
  await deliver(A, B);
  await acceptDm({ conversationId }, B.deps);
  await deliver(B, A);
  await deliver(A, B);
}

type HandoverBody = { doors: Array<{ door_id: string; expires_min: number }>; holds_door?: string };
const handoverRows = (p: Party) =>
  p.queued.filter(
    q =>
      q.op === "dm.control" &&
      (q.payload as { type?: string }).type === "door.handover" &&
      (q.payload as { body: { intro?: unknown } }).body.intro === undefined,
  );
const bodyOf = (q: { payload: unknown }) => (q.payload as { body: HandoverBody }).body;
const record = async (p: Party, peer: Party) => (await readContact(p.db as never, peer.userId))!;

/** What the scheduler's seal would decide for `p`'s newest hand-over row to `peer`. */
async function sealOf(p: Party, peer: Party) {
  const body = bodyOf(handoverRows(p).at(-1)!);
  const d = body.doors[0];
  return handoverProofNeed({
    handed: d ? { doorId: d.door_id, expiresMin: d.expires_min } : null,
    stated: await p.doors.statedDoorsFor(peer.userId),
    nowMin: Math.floor(p.clock.now / 60_000),
    marginMin: STATED_DOOR_MARGIN_MS / 60_000,
  });
}

const pairOf = (p: Party) =>
  new PairDoors({
    selfUserId: p.userId,
    deviceId: p.deviceId,
    doors: p.doors,
    records: p.records,
    outbox: {
      enqueue: async () => {
        throw new Error("no group control in this spec");
      },
    },
    callWithToken: async () => {
      throw new Error("no door read in this spec");
    },
    verifier: {} as never,
    db: p.db as never,
    nowMs: () => p.clock.now,
    random: () => 0,
  });

describe("the steady state: an on-time renewal to a covered peer seals plain", () => {
  it("renewed on the epoch, sealed with no proof (no session replaced, no prekey)", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    B.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    // MUTATION (the epoch as the bar): the stated door has ≥ 3 days of 7 left, never one
    //   epoch more: proof-required, a new session and a one-time prekey every renewal.
    expect(await sealOf(A, B)).toBe("none");
  });
});

describe("a co-member pair converges, and two devices answering words do not loop", () => {
  it("one box, one forced hand-over, one plain hand-over, one statement, then no boxes and nothing more owed", async () => {
    const A = makeParty("alice");
    const B = makeParty("bob");
    await goLive(A);
    await goLive(B);
    const conv = "grp-1";
    const pA = pairOf(A);
    const pB = pairOf(B);
    // A's box for B: a door from A's pool, handed on A's co-member record, marked a box's.
    const box = await A.db.runInTransaction(tx => pA.handDoorFor(tx as never, B.userId, conv));
    if (!("door" in box)) throw new Error("no box door");
    expect((await record(A, B)).doors_to_peer[0].box).toBe(true);
    await B.db.runInTransaction(tx => pB.adoptDoorFrom(tx as never, A.userId, conv, box.door));
    // B's word on A: A reaches B by no door of B's.
    expect((await record(B, A)).peer_names?.door_id).toBeNull();

    // The one forced hand-over: B hands its door, proved, naming A's box door as held.
    expect(await B.doors.handoverPass()).toEqual({ renewed: 1, stated: 0 });
    expect(bodyOf(handoverRows(B).at(-1)!).holds_door).toBe(box.door.doorId);
    expect(await sealOf(B, A)).toBe("proof-required");
    await deliver(B, A);

    // A's box door is no hand-over: A hands a door of its own, plain — its box door is
    // stated now — naming B's door as held.
    // MUTATION (box doors as the newest hand): A states only, and B holds no door of A's but the
    //   box's for an epoch.
    expect(await A.doors.handoverPass()).toEqual({ renewed: 1, stated: 0 });
    const plain = bodyOf(handoverRows(A).at(-1)!);
    expect(plain.doors).toHaveLength(1);
    expect(plain.holds_door).toBe(
      heldDoorToState(await record(A, B), Math.floor(A.clock.now / 60_000)),
    );
    expect(await sealOf(A, B)).toBe("none");
    await deliver(A, B);

    // Both roads stand both ways now.
    const roadsOf = (p: Party, pd: PairDoors, peer: Party) =>
      p.db.runInTransaction(async tx =>
        pd.roads(peer.userId, tx as never, await p.doors.ownStandingDevices(tx as never)),
      );
    expect(await roadsOf(A, pA, B)).toMatchObject({ from: true, to: true });
    expect(await roadsOf(B, pB, A)).toMatchObject({ from: true, to: true });

    // B told A a door within the hour (its forced hand-over): its statement of A's new door waits
    // the rotation interval, then goes once, plain.
    expect(await B.doors.handoverPass()).toEqual({ renewed: 0, stated: 0 });
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    B.clock.now += ROTATION_MIN_INTERVAL_MS;
    expect(await B.doors.handoverPass()).toEqual({ renewed: 0, stated: 1 });
    expect(bodyOf(handoverRows(B).at(-1)!).doors).toEqual([]);
    expect(await sealOf(B, A)).toBe("none");
    await deliver(B, A);

    // Then nothing: both roads stand both ways, no box owed, nothing due — round after round.
    const rows = () => handoverRows(A).length + handoverRows(B).length;
    const settled = rows();
    for (let round = 0; round < 3; round++) {
      // MUTATION (a statement answered by a statement): the pair phase-locks, a deposit a pass.
      expect(await A.doors.handoverPass()).toEqual({ renewed: 0, stated: 0 });
      expect(await B.doors.handoverPass()).toEqual({ renewed: 0, stated: 0 });
      await deliver(A, B);
      await deliver(B, A);
      A.clock.now += ROTATION_MIN_INTERVAL_MS;
      B.clock.now += ROTATION_MIN_INTERVAL_MS;
    }
    expect(rows()).toBe(settled);
    expect(await roadsOf(A, pA, B)).toMatchObject({ from: true, to: true });
    expect(await roadsOf(B, pB, A)).toMatchObject({ from: true, to: true });
  });
});

describe("no loop and no unbounded spend from the peer's words", () => {
  it("a stream of door-bearing hand-overs naming none, every five minutes for six hours: one door an hour at most, at most four live", async () => {
    const { A, B } = await friends();
    const peerDoor = (n: number) => ({
      door_id: hex(5000 + n),
      token: `junk${n}.mac`,
      expires_min: Math.floor(A.clock.now / 60_000) + 7 * 1440,
    });
    const before = handoverRows(A).length;
    let renewed = 0;
    for (let i = 0; i < 72; i++) {
      A.clock.now += 5 * 60_000;
      await A.db.runInTransaction(tx =>
        A.doors.mergeHandover(
          tx as never,
          { userId: B.userId, deviceId: B.deviceId },
          { doors: [peerDoor(i)], said_at: A.clock.now },
        ),
      );
      renewed += (await A.doors.handoverPass()).renewed;
      const live = (await record(A, B)).doors_to_peer.filter(
        d => !d.box && d.expires_min > Math.floor(A.clock.now / 60_000),
      );
      // MUTATION (no cap): one more door open for a week per renewal.
      expect(live.length).toBeLessThanOrEqual(HANDED_DOORS_KEPT_PER_PEER);
    }
    // MUTATION (no floor): a door for each of the 72 words.
    expect(renewed).toBeLessThanOrEqual(6);
    expect(renewed).toBeGreaterThan(0);
    expect(handoverRows(A).length - before).toBe(renewed);
    // The doors past the cap were revoked, never the one the peer named.
    const after = await record(A, B);
    const revokedIds = A.ops("door.revoke").flatMap(
      q => (q.payload as { door_ids: string[] }).door_ids,
    );
    for (const r of after.revoked_to ?? []) expect(revokedIds).toContain(r.door_id);
  });

  it("junk statements naming an id never handed: nothing at all", async () => {
    const { A, B } = await friends();
    const before = handoverRows(A).length;
    for (let i = 0; i < 24; i++) {
      A.clock.now += 5 * 60_000;
      await A.db.runInTransaction(tx =>
        A.doors.mergeHandover(
          tx as never,
          { userId: B.userId, deviceId: B.deviceId },
          { doors: [], holds_door: hex(9000 + i), said_at: A.clock.now },
        ),
      );
      expect(await A.doors.handoverPass()).toEqual({ renewed: 0, stated: 0 });
    }
    // The relation's first hand-over went proofed: the peer can open what it holds of ours.
    expect(handoverRows(A).length).toBe(before);
  });
});

describe("a hand-over refused for good (R-F)", () => {
  it("gives its door back in the settling transaction, and is handed again after the interval", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    const row = handoverRows(A).at(-1)!;
    const doorId = bodyOf(row).doors[0].door_id;
    expect((await record(A, B)).doors_to_peer.map(d => d.door_id)).toContain(doorId);
    await A.db.runInTransaction(tx =>
      A.planners.get("dm.control")!.onPeerJobsSettled(
        {
          outbox_id: row.outbox_id,
          op: row.op,
          payload: JSON.stringify(row.payload),
        } as OutboxRow,
        "refused",
        tx as never,
        "device-left",
      ),
    );
    const after = await record(A, B);
    // MUTATION (nothing taken back): the refused door reads as handed for three days.
    expect(after.doors_to_peer.map(d => d.door_id)).not.toContain(doorId);
    // Revoked one by one: named in `revoked_to`, so no sibling's copy brings it back.
    expect(after.revoked_to?.map(r => r.door_id)).toContain(doorId);
    expect(after.handover_refused).toEqual({ at: A.clock.now, wait_ms: ROTATION_MIN_INTERVAL_MS });
    // Its door is revoked (nobody holds it).
    expect(
      A.ops("door.revoke").some(q =>
        (q.payload as { door_ids: string[] }).door_ids.includes(doorId),
      ),
    ).toBe(true);
    // Not handed again at once…
    expect((await A.doors.handoverPass()).renewed).toBe(0);
    // …but after the rotation interval.
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    // Refused again: twice the wait.
    const settle = async (outcome: "refused" | "sent", refusal?: string) => {
      const r = handoverRows(A).at(-1)!;
      await A.db.runInTransaction(tx =>
        A.planners
          .get("dm.control")!
          .onPeerJobsSettled(
            { outbox_id: r.outbox_id, op: r.op, payload: JSON.stringify(r.payload) } as OutboxRow,
            outcome,
            tx as never,
            refusal,
          ),
      );
    };
    await settle("refused", "device-left");
    expect((await record(A, B)).handover_refused?.wait_ms).toBe(2 * ROTATION_MIN_INTERVAL_MS);
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    // MUTATION (a fixed interval): handed again after one hour.
    expect((await A.doors.handoverPass()).renewed).toBe(0);
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    // A refusal naming the hand-over itself: an epoch at once.
    await settle("refused", "roster-proof-unfit");
    expect((await record(A, B)).handover_refused?.wait_ms).toBe(DOOR_EPOCH_MS);
    A.clock.now += DOOR_EPOCH_MS;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    // It lands: the refusals in a row end.
    await settle("sent");
    expect((await record(A, B)).handover_refused).toEqual({ at: A.clock.now, wait_ms: 0 });
  });

  it("a sibling's copy from before the refusal does not bring the door back", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    await A.doors.handoverPass();
    const row = handoverRows(A).at(-1)!;
    const doorId = bodyOf(row).doors[0].door_id;
    const siblingCopy = await record(A, B);
    await A.db.runInTransaction(tx =>
      A.planners.get("dm.control")!.onPeerJobsSettled(
        {
          outbox_id: row.outbox_id,
          op: row.op,
          payload: JSON.stringify(row.payload),
        } as OutboxRow,
        "refused",
        tx as never,
        "device-left",
      ),
    );
    const merged = mergeRecord(
      { kind: "contact", key: B.userId, setAt: 1, body: await record(A, B) },
      { kind: "contact", key: B.userId, setAt: 2, body: siblingCopy },
      { nowMs: A.clock.now, ownDeviceId: A.deviceId },
    ).body as ContactBody;
    // MUTATION (filtered, no revocation named): the refused door returns and counts as the
    //   newest hand for three days.
    expect(merged.doors_to_peer.map(d => d.door_id)).not.toContain(doorId);
  });
});

describe("two siblings revoking every handed door from one base", () => {
  const mergeOf = (a: ContactBody, b: ContactBody) =>
    mergeRecord(
      { kind: "contact", key: "peer", setAt: 1, body: a },
      { kind: "contact", key: "peer", setAt: 2, body: b },
      { nowMs: NOW, ownDeviceId: "dev-a" },
    ).body as ContactBody;
  // Base: generation 3. Sibling A revoked and handed `a`; sibling B revoked and handed `b`, each
  // without the other's door.
  const fromA = contact({
    to_gen: 4,
    to_gen_by: "dev-a",
    doors_to_peer: [handed(11, { gen: 4, handed_at: NOW - 60_000 })],
  });
  const fromB = contact({
    to_gen: 4,
    to_gen_by: "dev-b",
    doors_to_peer: [handed(12, { gen: 4, issued_by_device: "dev-b", handed_at: NOW - 30_000 })],
  });

  it("the generation is raised once more and both doors go, on both sides alike", () => {
    // MUTATION (the shared generation kept): `a`, handed to a device B's revocation removed,
    //   stays open under generation 4.
    const ab = mergeOf(fromA, fromB);
    const ba = mergeOf(fromB, fromA);
    expect(ab.to_gen).toBe(5);
    expect(ab.doors_to_peer).toEqual([]);
    expect(ba).toEqual(ab);
    expect(ab.to_gen_by).toBe("dev-b");
    // Merged again with either copy: settled, nothing raised again.
    expect(mergeOf(ab, fromA)).toEqual(ab);
    expect(mergeOf(fromB, ab)).toEqual(ab);
  });

  it("one revocation's copies, and a generation no device stamped, are not a collision", () => {
    const later = { ...fromA, doors_to_peer: [...fromA.doors_to_peer, handed(13, { gen: 4 })] };
    const same = mergeOf(fromA, later);
    expect(same.to_gen).toBe(4);
    expect(same.doors_to_peer.map(d => d.door_id)).toEqual([hex(11), hex(13)]);
    const { to_gen_by: _by, ...unstamped } = fromB;
    expect(mergeOf(fromA, unstamped).to_gen).toBe(4);
    expect(mergeOf(unstamped, fromA).to_gen_by).toBe("dev-a");
  });

  it("a revocation names the device that made it", async () => {
    const { A, B } = await friends();
    const next = await A.db.runInTransaction(async tx =>
      A.doors.revokeAllHandedTo(tx as never, (await readContact(tx as never, B.userId))!),
    );
    // MUTATION (not stamped): two siblings' revocations read as one.
    expect(next.to_gen_by).toBe(A.deviceId);
  });
});

describe("the replacement door survives the peer's merge (R-D)", () => {
  it("the incoming door is kept though it expires first; the removed device's held door is closed; the replacement is named", async () => {
    const { A, B } = await friends();
    // B holds a door of A's issued by a device A has since removed, living longer than any new one,
    // received under A's roster version 2 (which listed that device).
    const dead = {
      door_id: hex(777),
      token: "dead.mac",
      expires_min: Math.floor(B.clock.now / 60_000) + 7 * 1440 + 5,
      issuer_device: "dev-alice-removed",
      received_at: B.clock.now - DAY,
      listed_in: 2,
    };
    await B.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, A.userId))!;
      await B.records.put(
        "contact",
        A.userId,
        { ...c, doors_from_peer: [...c.doors_from_peer, dead] },
        tx,
      );
    });
    B.peerRosterDevices.set(A.userId, new Set([A.deviceId]));
    B.heldRosterVersions.set(A.userId, 3);
    // A's rotation: every door revoked and one new door handed, from a pool minted earlier.
    A.clock.now += 2 * 3600 * 1000;
    B.clock.now += 2 * 3600 * 1000;
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.doors.queueHandover(
        tx as never,
        B.userId,
        await A.doors.revokeAllHandedTo(tx as never, c),
      );
    });
    const replacement = bodyOf(handoverRows(A).at(-1)!).doors[0].door_id;
    await deliver(A, B);
    const held = (await record(B, A)).doors_from_peer;
    // MUTATION (kept by expiry): the dead door outranks the replacement and is named as held.
    expect(held.find(d => d.door_id === replacement)?.closed_at).toBeUndefined();
    expect(held.find(d => d.door_id === dead.door_id)?.closed_at).toBe(B.clock.now);
    expect(heldDoorToState(await record(B, A), Math.floor(B.clock.now / 60_000))).toBe(replacement);
    // The incoming door carries the roster version it was received under.
    expect(held.find(d => d.door_id === replacement)?.listed_in).toBe(3);
  });

  it("a roster held behind the one that listed the issuer closes nothing; one at least as new does", async () => {
    const { A, B } = await friends();
    const nowMin = () => Math.floor(B.clock.now / 60_000);
    // A door from A's newly admitted device, merged by a sibling of B's whose roster (version 5)
    // lists it; this device of B's holds version 4, which does not.
    const newer = {
      door_id: hex(778),
      token: "new.mac",
      expires_min: nowMin() + 6 * 1440,
      issuer_device: "dev-alice-new",
      // The most recently received of the doors held: the slot beside the incoming one is its.
      received_at: B.clock.now + 1,
      listed_in: 5,
    };
    const putHeld = (door: DoorFromPeer) =>
      B.db.runInTransaction(async tx => {
        const c = (await readContact(tx as never, A.userId))!;
        await B.records.put(
          "contact",
          A.userId,
          {
            ...c,
            doors_from_peer: [...c.doors_from_peer.filter(d => d.door_id !== door.door_id), door],
          },
          tx,
        );
      });
    await putHeld(newer);
    B.peerRosterDevices.set(A.userId, new Set([A.deviceId]));
    B.heldRosterVersions.set(A.userId, 4);
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    B.clock.now += 60_000;
    await A.doors.handoverPass();
    await deliver(A, B);
    // MUTATION (judged by the roster held whatever its age): closed for the whole account.
    const kept = (await record(B, A)).doors_from_peer.find(d => d.door_id === newer.door_id);
    expect(kept).toBeDefined();
    expect(kept?.closed_at).toBeUndefined();
    // A door no roster was known to list is not judged either.
    const { listed_in: _listed, ...unjudged } = { ...newer, received_at: B.clock.now };
    await putHeld(unjudged);
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.doors.queueHandover(tx as never, B.userId, c);
    });
    await deliver(A, B);
    const still = (await record(B, A)).doors_from_peer.find(d => d.door_id === newer.door_id);
    expect(still).toBeDefined();
    expect(still?.closed_at).toBeUndefined();
    // The roster reaches version 6, which no longer lists it: a hand-over closes it.
    B.heldRosterVersions.set(A.userId, 6);
    B.clock.now += 60_000;
    await putHeld({ ...newer, received_at: B.clock.now });
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.doors.queueHandover(tx as never, B.userId, c);
    });
    await deliver(A, B);
    expect(
      (await record(B, A)).doors_from_peer.find(d => d.door_id === newer.door_id)?.closed_at,
    ).toBe(B.clock.now);
  });
});

// ── Round 6e ────────────────────────────────────────────────────────────────

const settleRow = (
  p: Party,
  row: { outbox_id: string; op: string; payload: unknown },
  refusal: string,
) =>
  p.db.runInTransaction(tx =>
    p.planners
      .get("dm.control")!
      .onPeerJobsSettled(
        { outbox_id: row.outbox_id, op: row.op, payload: JSON.stringify(row.payload) } as OutboxRow,
        "refused",
        tx as never,
        refusal,
      ),
  );
const sealAs = (p: Party, peer: Party, doorId: string, how: "plain" | "proofed") =>
  p.db.runInTransaction(tx => p.doors.markHandedSealed(tx as never, peer.userId, doorId, how));
const hours = async (p: Party, n: number) => {
  let renewed = 0;
  for (let h = 0; h < n; h++) {
    p.clock.now += ROTATION_MIN_INTERVAL_MS;
    renewed += (await p.doors.handoverPass()).renewed;
  }
  return renewed;
};

describe("a contact that cannot be reached costs one pending hand-over at a time", () => {
  it("dormant: one renewal on the epoch, nothing hourly (nor at the next epoch) while it awaits its seal; after a plain seal and a lapse one forced renewal, then nothing", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    const waiting = bodyOf(handoverRows(A).at(-1)!).doors[0].door_id;
    expect((await record(A, B)).doors_to_peer.find(d => d.door_id === waiting)?.queued).toBe(true);
    // Three days of hourly passes, up to the next epoch: nothing while it waits.
    // MUTATION (U1 not asked): a door, a row and (uncovered) a forced session every hour.
    expect(await hours(A, 71)).toBe(0);
    // Its seal goes plain (the peer's stated door still covered it); the epoch renews, plain.
    await sealAs(A, B, waiting, "plain");
    expect(await hours(A, 1)).toBe(1);
    expect(await sealOf(A, B)).toBe("none");
    await sealAs(A, B, bodyOf(handoverRows(A).at(-1)!).doors[0].door_id, "plain");
    // The stated door lapses: one forced renewal, which awaits its seal in turn.
    const lapsed = await hours(A, 24);
    expect(lapsed).toBe(1);
    const forced = bodyOf(handoverRows(A).at(-1)!).doors[0].door_id;
    expect(await sealOf(A, B)).toBe("proof-required");
    await sealAs(A, B, forced, "proofed");
    // Proofed: the peer can open it whenever it comes back; nothing more before the epoch.
    // MUTATION (T3 on `!proofed` alone, or on any lapse): a door every hour.
    expect(await hours(A, 48)).toBe(0);
  });

  it("a hand-over that never seals holds the next one an epoch, not its door's life", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    expect(await hours(A, 71)).toBe(0);
    // An epoch on, never sealed nor settled (queued by a device that is no longer the primary,
    // its parent refused): the next renewal goes, and then one an epoch again.
    // MUTATION (no age bound): 0 until the door runs out four days later.
    expect(await hours(A, 1)).toBe(1);
    expect(await hours(A, 71)).toBe(0);
  });

  it("a parked hand-over no longer holds the next one (its door is kept)", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(1);
    const row = handoverRows(A).at(-1)!;
    const doorId = bodyOf(row).doors[0].door_id;
    // The stated door lapses meanwhile and the peer's word came after the hand: renewal wanted.
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.records.put(
        "contact",
        B.userId,
        { ...c, peer_names: { door_id: null, at: A.clock.now + 1000 } },
        tx,
      );
    });
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    expect((await A.doors.handoverPass()).renewed).toBe(0);
    await A.db.runInTransaction(tx =>
      A.planners.get("dm.control")!.onPeerJobsSettled(
        {
          outbox_id: row.outbox_id,
          op: row.op,
          payload: JSON.stringify(row.payload),
        } as OutboxRow,
        "parked",
        tx as never,
      ),
    );
    const parked = (await record(A, B)).doors_to_peer.find(d => d.door_id === doorId);
    expect(parked?.parked).toBe(true);
    // MUTATION (parked not told): 0 — the renewal waits for the door's week.
    expect((await A.doors.handoverPass()).renewed).toBe(1);
  });

  it("a hand-over whose door a rotation revoked settles by name — no back-off, the replacement's word kept", async () => {
    const { A, B } = await friends();
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    await A.doors.handoverPass();
    const first = handoverRows(A).at(-1)!;
    const firstDoor = bodyOf(first).doors[0].door_id;
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.doors.queueHandover(
        tx as never,
        B.userId,
        await A.doors.revokeAllHandedTo(tx as never, c),
      );
    });
    const replacement = bodyOf(handoverRows(A).at(-1)!).doors[0].door_id;
    expect(await A.doors.handedDoorStands(B.userId, firstDoor)).toBe(false);
    expect(await A.doors.handedDoorStands(B.userId, replacement)).toBe(true);
    const before = await record(A, B);
    await settleRow(A, first, HANDOVER_DOOR_REVOKED);
    const after = await record(A, B);
    // MUTATION (handled as any refusal): the replacement's word unsaid and a back-off stamped.
    expect(after.handover_refused).toBeUndefined();
    expect(after.named).toEqual(before.named);
    expect(after.doors_to_peer.map(d => d.door_id)).toContain(replacement);
  });
});

describe("the pass hands in order of need, keeps a reserve, and goes on past an empty pool", () => {
  async function three() {
    const { A, B } = await friends();
    const C = makeParty("carol");
    await goLive(C);
    C.clock.now = A.clock.now;
    await link(A, C);
    // C's stated door runs out a day before B's.
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, C.userId))!;
      const named = c.peer_names!.door_id;
      await A.records.put(
        "contact",
        C.userId,
        {
          ...c,
          doors_to_peer: c.doors_to_peer.map(d =>
            d.door_id === named ? { ...d, expires_min: d.expires_min - 1440 } : d,
          ),
        },
        tx,
      );
    });
    return { A, B, C };
  }

  it("the soonest-lapsing coverage first; every take keeps the reserve", async () => {
    const { A, B, C } = await three();
    const order: string[] = [];
    const reserves: Array<number | undefined> = [];
    const take = A.doors.takeFromPool.bind(A.doors);
    jest.spyOn(A.doors, "takeFromPool").mockImplementation(async (tx, n, o) => {
      reserves.push(o?.reserve);
      return take(tx, n, o);
    });
    const queue = A.doors.queueHandover.bind(A.doors);
    jest.spyOn(A.doors, "queueHandover").mockImplementation(async (tx, peer, c, o) => {
      order.push(peer);
      return queue(tx, peer, c, o);
    });
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    expect((await A.doors.handoverPass()).renewed).toBe(2);
    // MUTATION (listing order): B (covered a day longer) may take the last door before C.
    expect(order).toEqual([C.userId, B.userId]);
    // MUTATION (no reserve): the pass takes the door an accept or an unblock needs.
    expect(reserves).toEqual([HANDOVER_POOL_RESERVE, HANDOVER_POOL_RESERVE]);
    // A take that would go under its reserve is the pool's emptiness.
    await expect(
      A.db.runInTransaction(tx => A.doors.takeFromPool(tx as never, 1, { reserve: 10_000 })),
    ).rejects.toBeInstanceOf(DoorPoolEmptyError);
  });

  it("an empty pool is said by name and the pass goes on: no renewal after it, a statement still goes; any other error is thrown", async () => {
    const { A, B, C } = await three();
    // B is owed a statement (the door told is not the one held).
    await A.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, B.userId))!;
      await A.records.put("contact", B.userId, { ...c, named: { door_id: hex(999), at: 1 } }, tx);
    });
    const info = jest.spyOn(logger, "info");
    const take = jest.spyOn(A.doors, "takeFromPool").mockRejectedValue(new DoorPoolEmptyError());
    A.clock.now += DOOR_EPOCH_MS + 60_000;
    // MUTATION (rethrown): the pass ends at C, and B's statement waits with it.
    expect(await A.doors.handoverPass()).toEqual({ renewed: 0, stated: 1 });
    expect(info.mock.calls.some(c => c[0] === "doors.handover_pool_empty")).toBe(true);
    // Asked once: after the empty pool no renewal is tried this pass.
    expect(take).toHaveBeenCalledTimes(1);
    expect(handoverRows(A).at(-1)!.payload).toMatchObject({ peer_user_id: B.userId });
    void C;
    take.mockRejectedValue(new Error("boom"));
    A.clock.now += ROTATION_MIN_INTERVAL_MS;
    // MUTATION (every error swallowed): a broken pool reads as an empty one, for good.
    await expect(A.doors.handoverPass()).rejects.toThrow("boom");
    take.mockRestore();
    info.mockRestore();
  });
});

describe("forced hand-overs to co-members are capped per window, across passes", () => {
  it("a 20-member join: 16 forced hand-overs within the hour however many passes run, the other 4 after it", async () => {
    const A = makeParty("alice");
    await goLive(A);
    const nowMin = () => Math.floor(A.clock.now / 60_000);
    await A.db.runInTransaction(async tx => {
      for (let i = 0; i < 20; i++) {
        const peer = `member-${i}`;
        await A.records.put(
          "contact",
          peer,
          {
            conversation_id: `co-member:${peer}`,
            generation: 1,
            state: "co_member",
            state_at: 1,
            via_groups: ["grp-1"],
            doors_from_peer: [
              {
                door_id: hex(2000 + i),
                token: `m${i}.mac`,
                expires_min: nowMin() + 7 * 1440,
                issuer_device: `${peer}-dev`,
                received_at: A.clock.now,
              },
            ],
            doors_to_peer: [],
            exempt: { ghost_trail: false, wallet_cloak: false, voice_mask: false, set_at: 1 },
          } satisfies ContactBody,
          tx,
        );
      }
    });
    const cap = FORCED_CO_MEMBER_HANDOVERS.perWindow;
    // MUTATION (no cap): 20 forced sessions at once (255 in a full group).
    expect((await A.doors.handoverPass()).renewed).toBe(cap);
    // The passes a burst of door changes runs, seconds apart: the window's budget is spent.
    // MUTATION (counted per pass): 4 more here, and 16 a pass in a 256-member group.
    A.clock.now += 5_000;
    expect((await A.doors.handoverPass()).renewed).toBe(0);
    A.clock.now += FORCED_CO_MEMBER_HANDOVERS.windowMs;
    expect((await A.doors.handoverPass()).renewed).toBe(20 - cap);
    A.clock.now += 5_000;
    expect((await A.doors.handoverPass()).renewed).toBe(0);
  });
});

describe("a sender's roster read closes a removed device's door first", () => {
  it("closes the door of an issuer the held roster no longer lists, under the listed_in guard, with no socket", async () => {
    const { A, B } = await friends();
    const nowMin = Math.floor(B.clock.now / 60_000);
    const door = (n: number, issuer: string, listedIn?: number): DoorFromPeer => ({
      door_id: hex(900 + n),
      token: `d${n}.mac`,
      expires_min: nowMin + 6 * 1440,
      issuer_device: issuer,
      received_at: B.clock.now - DAY,
      ...(listedIn !== undefined ? { listed_in: listedIn } : {}),
    });
    // Removed since roster 2 listed it; admitted in roster 5, which B has not read; never judged.
    const removed = door(1, "dev-alice-removed", 2);
    const admittedSince = door(2, "dev-alice-new", 5);
    const unjudged = door(3, "dev-alice-unknown");
    await B.db.runInTransaction(async tx => {
      const c = (await readContact(tx as never, A.userId))!;
      await B.records.put(
        "contact",
        A.userId,
        { ...c, doors_from_peer: [...c.doors_from_peer, removed, admittedSince, unjudged] },
        tx,
      );
    });
    B.peerRosterDevices.set(A.userId, new Set([A.deviceId]));
    B.heldRosterVersions.set(A.userId, 4);

    // MUTATION (the listed_in guard dropped): the newly admitted device's door is closed too.
    expect(await B.doors.closeDoorsOfUnlistedIssuers(A.userId)).toBe(1);
    const held = (await record(B, A)).doors_from_peer;
    expect(held.find(d => d.door_id === removed.door_id)?.closed_at).toBe(B.clock.now);
    expect(held.find(d => d.door_id === admittedSince.door_id)?.closed_at).toBeUndefined();
    expect(held.find(d => d.door_id === unjudged.door_id)?.closed_at).toBeUndefined();
    // Nothing more to close: no write.
    expect(await B.doors.closeDoorsOfUnlistedIssuers(A.userId)).toBe(0);
    // No roster held: nothing is judged.
    B.peerRosterDevices.delete(A.userId);
    B.heldRosterVersions.delete(A.userId);
    expect(await B.doors.closeDoorsOfUnlistedIssuers(A.userId)).toBe(0);
  });
});
