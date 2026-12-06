/**
 * An admin promoted after a join request drew the
 * requester as "User ?".
 *
 * The requester's half was already right (a want from an account outside its
 * list makes it read `join-request.admins` and answer a new admin). The new admin's device never
 * sent that want: it had wanted the same person's profile minutes earlier — as a plain member, when
 * that person was a member — and the record of that want (`profile_wants_out`: one want per
 * owner, tier and epoch per hour) held every later want back. The promotion changed the relation;
 * the record did not know it, and said nothing (the log showed `profile.grant_missing` for the
 * requester after the promotion, then no `device-mail.send`).
 *
 * Now, when this account newly administers a group, the open requesters' want records go and their
 * profiles are read in full (`requestsNowAdministered`, called with what
 * `reconcileGroupJoinRequests` laid in): the `grant-missing` that follows sends the want at once.
 * A want held back by the hour is said by name (`profile.want_not_sent`).
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { SELF, makeHarness, type Harness } from "../helpers/profileDistributionHarness";

const REQUESTER = "requester";
const OTHER = "other";

beforeAll(() => runRngHealthCheck());

let h: Harness;
beforeEach(async () => {
  (logger.info as jest.Mock).mockClear();
  h = await makeHarness();
  h.setDevices(REQUESTER, ["dev-req-1"]);
  h.setDevices(OTHER, ["dev-other-1"]);
});
afterEach(() => h.db.close());

const wantsTo = (userId: string) =>
  h.mail().filter(m => m.kind === "profile.want" && m.recipientUserId === userId).length;
const keyMissing = async (ownerUserId: string) => {
  h.dist.onKeyMissing({
    ownerUserId,
    tier: PROFILE_TIER_CARD,
    heldEpoch: 0,
    reason: "grant-missing",
  });
  await h.settle();
};
const infoLines = (msg: string) =>
  (logger.info as jest.Mock).mock.calls.filter(c => c[0] === msg).map(c => c[1]);

describe("a promotion asks the requester again", () => {
  it("a want sent as a member holds the next back for the hour, said by name — the bug", async () => {
    await keyMissing(REQUESTER);
    expect(wantsTo(REQUESTER)).toBe(1);
    h.clock.ms += 5 * 60_000;
    await keyMissing(REQUESTER);
    // The hour's bound itself is right; what was missing is that a new relation outruns it.
    expect(wantsTo(REQUESTER)).toBe(1);
    // MUTATION: the log dropped — a held-back want is silent again, as it once was.
    expect(infoLines("profile.want_not_sent")).toEqual([
      { ownerUserId: REQUESTER, tier: PROFILE_TIER_CARD, reason: "asked-within-the-hour" },
    ]);
  });

  it("newly administering the group forgets that want, reads the requester in full, and the next want goes", async () => {
    await keyMissing(REQUESTER);
    h.clock.ms += 5 * 60_000;

    h.dist.requestsNowAdministered([REQUESTER]);
    await h.settle();
    // MUTATION: the record not forgotten — the want after the read is held back for the hour.
    expect(await h.keys.wantedOutAt(REQUESTER, PROFILE_TIER_CARD, 0)).toBeNull();
    // MUTATION: no read asked, or asked with a reason that keeps the version hint — no blob is
    // opened, so no `grant-missing` follows and nothing asks.
    expect(h.profileReads).toContainEqual({ ids: [REQUESTER], reason: "request-administered" });

    // The read finds the blob it holds no key for: ProfileSync's `grant-missing`.
    await keyMissing(REQUESTER);
    expect(wantsTo(REQUESTER)).toBe(2);
  });

  it("forgets only the requesters' wants, of every tier and epoch", async () => {
    await keyMissing(OTHER);
    await keyMissing(REQUESTER);
    h.dist.onKeyMissing({
      ownerUserId: REQUESTER,
      tier: PROFILE_TIER_FULL,
      heldEpoch: 2,
      reason: "key-stale",
    });
    await h.settle();

    h.dist.requestsNowAdministered([REQUESTER, REQUESTER]);
    await h.settle();
    expect(await h.keys.wantedOutAt(REQUESTER, PROFILE_TIER_CARD, 0)).toBeNull();
    expect(await h.keys.wantedOutAt(REQUESTER, PROFILE_TIER_FULL, 2)).toBeNull();
    // MUTATION: every record deleted — an account this one does not decide on is asked again.
    expect(await h.keys.wantedOutAt(OTHER, PROFILE_TIER_CARD, 0)).not.toBeNull();
    expect(infoLines("profile.requests_administered")).toEqual([{ requesters: 1, forgotten: 2 }]);
  });

  it("no requester (or only this account) asks nothing", async () => {
    h.dist.requestsNowAdministered([]);
    h.dist.requestsNowAdministered([SELF, ""]);
    await h.settle();
    // MUTATION: the empty list not short-cut — an empty read is asked for each promotion.
    expect(h.profileReads).toEqual([]);
  });
});

describe("a want that no row was queued for leaves no record", () => {
  it("no relation with the owner: the record goes with the ask that was never made, and the next ask is not held back", async () => {
    const mail = (
      h.dist as unknown as {
        deps: { mail: { relationOf: unknown; wantRelationOf: unknown; forgetGrant: unknown } };
      }
    ).deps.mail;
    const relationOf = mail.relationOf;
    const wantRelationOf = mail.wantRelationOf;
    mail.relationOf = async () => "none";
    mail.wantRelationOf = async () => "none";
    mail.forgetGrant = async () => undefined;
    await keyMissing(REQUESTER);
    expect(wantsTo(REQUESTER)).toBe(0);
    // MUTATION: the record kept — it holds the next ask back for an hour with no mail on its way.
    expect(await h.keys.wantedOutAt(REQUESTER, PROFILE_TIER_CARD, 0)).toBeNull();

    // The relation appears (a request arrives): the ask goes at once.
    mail.relationOf = relationOf;
    mail.wantRelationOf = wantRelationOf;
    await keyMissing(REQUESTER);
    expect(wantsTo(REQUESTER)).toBe(1);
    expect(infoLines("profile.want_not_sent")).toEqual([]);
  });
});
