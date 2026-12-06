/**
 * The profile key a member's slot in a private group carries is decided per
 * group: the full tier while no block lies between the member and any co-member
 * of that group, the card tier while one does — in either direction this
 * device's rows know of. A slot is one sealed object for every member, so one
 * blocked co-member lowers it for the whole group.
 *
 * And the receiver stores a slot's key at the tier the slot names: a card slot
 * neither lowers nor touches a full key it holds.
 *
 * The real `ProfileDistribution` over real SQLite; the slot's own writing and
 * rewriting are in group-log-slot-profile.test.ts.
 */
import { decodeSlotProfile, encodeSlotProfile } from "@/data/crypto/v2/glogMember";
import {
  PROFILE_TIER_CARD,
  PROFILE_TIER_FULL,
  deriveProfileKey,
} from "@/data/crypto/v2/profileKeys";
import {
  SELF,
  block,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";
import { cardKeyOf, fullKeyOf, makeOwner } from "../helpers/profileFixture";

const TRIP = "group-trip";
const WORK = "group-work";
const bob = makeOwner("bob", 11);

let h: Harness;
let root: Uint8Array;

beforeEach(async () => {
  for (const m of ["log", "info", "warn", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  h = await makeHarness();
  root = await h.giveRoot(3);
  conversation(h, TRIP, "GROUP", SELF);
  for (const id of [SELF, "bob", "cat"]) member(h, TRIP, id);
  conversation(h, WORK, "GROUP", SELF);
  for (const id of [SELF, "cat", "dan"]) member(h, WORK, id);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await h.db.close();
});

const bytes = (b: Uint8Array | undefined | null) => (b ? Array.from(b) : null);
async function slotOf(conversationId: string) {
  const slot = await h.dist.slotProfile(conversationId);
  return { ...decodeSlotProfile(slot.bytes)!, stamp: slot.stamp };
}
const fullKey = () => deriveProfileKey(root, PROFILE_TIER_FULL, SELF, 3);
const cardKey = () => deriveProfileKey(root, PROFILE_TIER_CARD, SELF, 3);

describe("the tier a slot carries is its group's", () => {
  it("FULL while no block lies between this account and any co-member of the group", async () => {
    const slot = await slotOf(TRIP);
    expect(slot.tier).toBe(PROFILE_TIER_FULL);
    expect(slot.epoch).toBe(3);
    expect(bytes(slot.key)).toEqual(bytes(fullKey()));
    expect(slot.stamp).toBe(`${PROFILE_TIER_FULL}:3`);
  });

  it("CARD while this account has blocked a co-member of it: the full key is not in the slot", async () => {
    block(h, SELF, "bob");
    const slot = await slotOf(TRIP);
    // MUTATION: always full — the blocked co-member reads the full profile from the slot.
    expect(slot.tier).toBe(PROFILE_TIER_CARD);
    expect(bytes(slot.key)).toEqual(bytes(cardKey()));
    expect(bytes(slot.key)).not.toEqual(bytes(fullKey()));
    expect(slot.stamp).toBe(`${PROFILE_TIER_CARD}:3`);
  });

  it("CARD while a co-member of it has blocked this account", async () => {
    block(h, "bob", SELF);
    const slot = await slotOf(TRIP);
    // MUTATION: only this account's own blocks read — an account that blocked this
    // one goes on reading its full profile from the slot.
    expect(slot.tier).toBe(PROFILE_TIER_CARD);
    expect(bytes(slot.key)).toEqual(bytes(cardKey()));
  });

  it("one blocked co-member lowers that group alone: a group it is not in stays FULL", async () => {
    block(h, SELF, "bob");
    expect((await slotOf(TRIP)).tier).toBe(PROFILE_TIER_CARD);
    // MUTATION: a block anywhere lowers every slot — nobody is handed the full key
    // by a slot once the account has blocked anyone.
    expect((await slotOf(WORK)).tier).toBe(PROFILE_TIER_FULL);
  });

  it("a block of an account that is no co-member, or of one that left, lowers nothing", async () => {
    block(h, SELF, "stranger");
    block(h, "another-stranger", SELF);
    expect((await slotOf(TRIP)).tier).toBe(PROFILE_TIER_FULL);
    // Bob left the group: the block between the two is no longer inside it.
    block(h, SELF, "bob");
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET left_at = 't' WHERE conversation_id = ? AND user_id = ?`,
      )
      .run(TRIP, "bob");
    expect((await slotOf(TRIP)).tier).toBe(PROFILE_TIER_FULL);
  });

  it("a block between two OTHER members is not this account's: the slot stays FULL", async () => {
    block(h, "bob", "cat");
    expect((await slotOf(TRIP)).tier).toBe(PROFILE_TIER_FULL);
  });

  it("the stamp names the tier and the epoch, so a rotation and a block each move it", async () => {
    const before = (await h.dist.slotProfile(TRIP)).stamp;
    block(h, SELF, "bob");
    const blocked = (await h.dist.slotProfile(TRIP)).stamp;
    expect(blocked).not.toBe(before);
    await h.giveRoot(4);
    const rotated = (await h.dist.slotProfile(TRIP)).stamp;
    expect(rotated).not.toBe(blocked);
    expect(rotated).toBe(`${PROFILE_TIER_CARD}:4`);
    // The stamp carries no key material.
    expect(rotated).toMatch(/^[12]:\d+$/);
  });

  it("a device with no profile root carries nothing, under an empty stamp", async () => {
    const bare = await makeHarness();
    const slot = await bare.dist.slotProfile(TRIP);
    expect(slot.bytes).toHaveLength(0);
    expect(slot.stamp).toBe("");
    await bare.db.close();
  });
});

describe("a co-member's slot, received", () => {
  const receive = (tier: number, epoch: number, key: Uint8Array) =>
    h.db.runInTransaction(tx =>
      h.dist.receiveSlotProfile("bob", encodeSlotProfile({ tier, epoch, key }), tx),
    );
  const held = (tier: typeof PROFILE_TIER_FULL | typeof PROFILE_TIER_CARD) =>
    h.keys.getInboundFresh("bob", tier);

  it("a full slot is stored as the full key", async () => {
    await receive(PROFILE_TIER_FULL, 2, fullKeyOf(bob, 2));
    expect((await held(PROFILE_TIER_FULL))?.epoch).toBe(2);
    expect(await held(PROFILE_TIER_CARD)).toBeNull();
  });

  it("a card slot is stored as the card key, and a full key already held is untouched", async () => {
    await receive(PROFILE_TIER_FULL, 2, fullKeyOf(bob, 2));
    // Bob blocked someone in the group and rotated: its slot now carries the card.
    await receive(PROFILE_TIER_CARD, 3, cardKeyOf(bob, 3));
    const full = await held(PROFILE_TIER_FULL);
    // MUTATION: a card slot written over the full row — the reader's full key is
    // replaced by a card key it cannot open the full profile with.
    expect(full?.epoch).toBe(2);
    expect(bytes(full?.key)).toEqual(bytes(fullKeyOf(bob, 2)));
    const card = await held(PROFILE_TIER_CARD);
    expect(card?.epoch).toBe(3);
    expect(bytes(card?.key)).toEqual(bytes(cardKeyOf(bob, 3)));
  });

  it("a card slot of an epoch not above the card held is ignored", async () => {
    await receive(PROFILE_TIER_CARD, 3, cardKeyOf(bob, 3));
    await receive(PROFILE_TIER_CARD, 2, cardKeyOf(bob, 2));
    expect((await held(PROFILE_TIER_CARD))?.epoch).toBe(3);
  });
});
