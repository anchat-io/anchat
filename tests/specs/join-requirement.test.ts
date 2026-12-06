/**
 * Public-group join requirement.
 *
 * The mechanism being pinned: the Public Groups list and the group preview are
 * two doors into the same group, and only one of them knew the join policy. The
 * list derived "locked, needs Premium, say Premium+" inline; the preview had no
 * copy of that derivation at all and offered "Request to Join" to every tier.
 * One derivation shared by both is the fix, so these cases are what BOTH doors
 * now show.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source — here the preset comments in gates.ts
 * (OPEN → "", PREMIUM_PLUS → "PREMIUM,VIP", VIP_ONLY → "VIP") and the list's
 * "cheapest tier in the allowlist" rule this replaces.
 */
import {
  canSetJoinPreset,
  joinLockFor,
  joinPresetToTiers,
  joinRequirement,
} from "@/features/subscription/gates";

describe("who is admitted", () => {
  it("never locks an OPEN group, whatever the tier", () => {
    const open = joinPresetToTiers("OPEN");
    expect(joinRequirement(open, "FREE")).toBeNull();
    expect(joinRequirement(open, "PREMIUM")).toBeNull();
    expect(joinRequirement(open, "VIP")).toBeNull();
  });

  it("admits Premium and VIP to a Premium+ group — joins are hierarchical", () => {
    const premiumPlus = joinPresetToTiers("PREMIUM_PLUS");
    expect(joinRequirement(premiumPlus, "PREMIUM")).toBeNull();
    expect(joinRequirement(premiumPlus, "VIP")).toBeNull();
  });

  it("admits only VIP to a VIP-only group", () => {
    expect(joinRequirement(joinPresetToTiers("VIP_ONLY"), "VIP")).toBeNull();
  });
});

describe("what a locked door asks for", () => {
  it("asks a Free user for Premium on a Premium+ group — the cheapest tier that unlocks it", () => {
    expect(joinRequirement(joinPresetToTiers("PREMIUM_PLUS"), "FREE")).toEqual({
      requiredTier: "PREMIUM",
      label: "Premium+",
    });
  });

  it("asks for VIP on a VIP-only group, from Free and from Premium alike", () => {
    const vipOnly = joinPresetToTiers("VIP_ONLY");
    const expected = { requiredTier: "VIP", label: "VIP only" };
    expect(joinRequirement(vipOnly, "FREE")).toEqual(expected);
    expect(joinRequirement(vipOnly, "PREMIUM")).toEqual(expected);
  });
});

describe("when a join control is locked at all", () => {
  const vipOnly = joinPresetToTiers("VIP_ONLY");

  it("locks a non-member whose known tier the group does not admit — new, or declined and asking again", () => {
    expect(joinLockFor("NONE", "FREE", vipOnly)).not.toBeNull();
    expect(joinLockFor("DECLINED", "FREE", vipOnly)).not.toBeNull();
  });

  it("never locks a pending request — the same button withdraws it", () => {
    expect(joinLockFor("PENDING", "FREE", vipOnly)).toBeNull();
  });

  it("never locks a member", () => {
    expect(joinLockFor("ACTIVE", "FREE", vipOnly)).toBeNull();
  });

  it("does not guess while the viewer's tier is unknown — a VIP must not see a lock flash", () => {
    expect(joinLockFor("NONE", null, vipOnly)).toBeNull();
  });

  it("does not guess when the group's policy is unknown — the server gate decides", () => {
    expect(joinLockFor("NONE", "FREE", undefined)).toBeNull();
  });
});

// A reported case: a Premium member could make a group VIP-only — one
// they could not themselves have asked to join. The join list a member sets
// must admit their own tier; the server applies the same rule
// (oh.CanSetJoinAllowedTiers).
describe("who may set a group's join list", () => {
  it("lets only a VIP make a group VIP-only", () => {
    expect(canSetJoinPreset("VIP", "VIP_ONLY")).toBe(true);
    expect(canSetJoinPreset("PREMIUM", "VIP_ONLY")).toBe(false);
    expect(canSetJoinPreset("FREE", "VIP_ONLY")).toBe(false);
  });

  it("lets a Premium member open a group to everyone, or to Premium and above", () => {
    expect(canSetJoinPreset("PREMIUM", "OPEN")).toBe(true);
    expect(canSetJoinPreset("PREMIUM", "PREMIUM_PLUS")).toBe(true);
    expect(canSetJoinPreset("VIP", "PREMIUM_PLUS")).toBe(true);
  });
});
