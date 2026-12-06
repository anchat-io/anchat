/**
 * AN UNKNOWN FLAG NEVER READS AS OFF.
 *
 * Ghost Trail and the screenshot block travel inside the encrypted profile. A
 * peer whose profile this device does not hold has no flag — and "no flag" must
 * not mean "not a ghost" or "no screenshot block". Absence is a placeholder, not a
 * default. Every reader that acts on a peer's flags is held here:
 *
 *   - MembersSection (member rows)           drawnMembers
 *   - ChatInput @-mentions                   isMentionCandidate
 *   - the DM screenshot guard                deriveScreenshotGuard
 *
 * (The chat-list status line is `holdsProfile` itself, held in verify-handle.)
 */
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { drawnMembers } from "@/features/profile/memberVisibility";
import { deriveScreenshotGuard } from "@/features/screenshotBlock/hooks/useChatScreenshotGuard";
import { isMentionCandidate } from "@/ui/ChatInput/mentionEligibility";

const held = { profile_state: null, profile_version: 4 };
const missing = { profile_state: "profile-grant-missing", profile_version: null };

describe("member lists", () => {
  const me = "me";
  const members = [
    { user_id: "me", ...held },
    { user_id: "plain", ghost_trail_enabled: false, ...held },
    { user_id: "ghost", ghost_trail_enabled: true, ...held },
    { user_id: "exempt-ghost", ghost_trail_enabled: true, ghost_trail_exempt: true, ...held },
    { user_id: "no-profile", ...missing },
    { user_id: "no-profile-exempt", ghost_trail_exempt: true, ...missing },
  ];
  const ids = (xs: Array<{ user_id: string }>) => xs.map(m => m.user_id);

  it("a member is not drawn to a non-admin until their profile is held (the old default listed a ghost)", () => {
    // MUTATION: dropping the holdsProfile check lists "no-profile" — and on a fresh device every Ghost Trail member.
    expect(ids(drawnMembers(members, { currentUserId: me, canEdit: false }))).toEqual([
      "me",
      "plain",
      "exempt-ghost",
      "no-profile-exempt",
    ]);
  });

  it("an admin sees everyone: a member that cannot be seen cannot be moderated", () => {
    expect(drawnMembers(members, { currentUserId: me, canEdit: true })).toHaveLength(
      members.length,
    );
  });

  it("a card-only profile (public group co-member) holds the Ghost Trail flag, so it is read", () => {
    const card = {
      user_id: "card",
      ghost_trail_enabled: true,
      profile_state: null,
      profile_version: 2,
    };
    expect(drawnMembers([card], { currentUserId: me, canEdit: false })).toEqual([]);
    expect(
      drawnMembers([{ ...card, ghost_trail_enabled: false }], {
        currentUserId: me,
        canEdit: false,
      }),
    ).toHaveLength(1);
  });

  it("a projection that did not select the profile columns draws no one but you", () => {
    expect(
      ids(
        drawnMembers([{ user_id: "x" }, { user_id: "me" }], { currentUserId: me, canEdit: false }),
      ),
    ).toEqual(["me"]);
  });
});

describe("@-mention suggestions", () => {
  const cand = (over: Record<string, unknown>) =>
    isMentionCandidate(
      { user_id: "p", username: "pat", display_name: "Pat", ...held, ...over },
      "me",
    );

  it("offers a member with a profile, not a ghost, not me, not system", () => {
    expect(cand({})).toBe(true);
    expect(cand({ ghost_trail_enabled: true })).toBe(false);
    expect(cand({ user_id: "me" })).toBe(false);
    expect(cand({ username: "system" })).toBe(false);
  });

  it("does not offer a member whose profile is not held: no name, no flag", () => {
    // MUTATION: offering them lists a Ghost Trail member whose flag this device has not read yet.
    expect(cand(missing)).toBe(false);
    expect(cand({ profile_state: "profile-key-stale", profile_version: 1 })).toBe(false);
  });

  it("a lifted exception is a fact of the participant row and stands without a profile", () => {
    expect(cand({ ...missing, ghost_trail_exempt: true })).toBe(true);
    expect(cand({ ghost_trail_enabled: true, ghost_trail_exempt: true })).toBe(true);
  });
});

describe("the DM screenshot guard stays ON until the peer's full profile is held (peer-flags-unknown)", () => {
  const dm = { conversation_type: "DIRECT" } as never;
  const peer = (over: Record<string, unknown>) => ({
    user_id: "peer",
    display_name: "Pat",
    ...over,
  });
  const mine = {
    user_id: "me",
    screenshot_block_enabled: 0,
    ...held,
    profile_tier: PROFILE_TIER_FULL,
  };
  const guard = (peerRow: Record<string, unknown>) =>
    deriveScreenshotGuard(dm, [mine, peer(peerRow)] as never, "me");

  it("no profile held: ON, and it says why — a state, not an error", () => {
    // MUTATION: returning INACTIVE here (the old default) lets a screenshot through in a chat whose peer set the block.
    expect(guard(missing)).toMatchObject({ active: true, state: "peer-flags-unknown" });
  });

  it("only the CARD held: ON — the card never carries the screenshot flag, so it says nothing about it", () => {
    expect(
      guard({ ...held, profile_tier: PROFILE_TIER_CARD, screenshot_block_enabled: 0 }),
    ).toMatchObject({ active: true, state: "peer-flags-unknown" });
  });

  it("the full profile held and the flag off: OFF", () => {
    expect(
      guard({ ...held, profile_tier: PROFILE_TIER_FULL, screenshot_block_enabled: 0 }),
    ).toMatchObject({
      active: false,
      state: "off",
    });
  });

  it("the full profile held and the flag on: ON, as a peer's setting", () => {
    expect(
      guard({ ...held, profile_tier: PROFILE_TIER_FULL, screenshot_block_enabled: 1 }),
    ).toMatchObject({
      active: true,
      state: "peer-setting",
    });
  });

  it("a key that went stale does not release the guard: the profile is not held", () => {
    expect(
      guard({
        profile_state: "profile-key-stale",
        profile_version: 3,
        profile_tier: PROFILE_TIER_FULL,
      }),
    ).toMatchObject({ active: true, state: "peer-flags-unknown" });
  });

  it("my own setting alone is named as mine; a group's flag is the group's", () => {
    const onlyMe = deriveScreenshotGuard(
      dm,
      [{ ...mine, screenshot_block_enabled: 1 }] as never,
      "me",
    );
    expect(onlyMe).toMatchObject({ active: true, state: "own-setting" });
    expect(
      deriveScreenshotGuard(
        { conversation_type: "GROUP", screenshot_block_enabled: 1 } as never,
        [],
        "me",
      ),
    ).toMatchObject({ active: true, state: "group-setting" });
    expect(
      deriveScreenshotGuard(
        { conversation_type: "GROUP", screenshot_block_enabled: 0 } as never,
        [],
        "me",
      ),
    ).toMatchObject({ active: false, state: "off" });
  });
});
