/**
 * What a tier unlocks follows the gates and the figures: the copy
 * of the trial welcome can never promise what a gate refuses, and a gate that
 * changes without the perk list fails here.
 */
import * as gates from "@/features/subscription/gates";
import * as constants from "@/features/subscription/constants";
import {
  GROUP_MEMBER_LIMIT,
  MAX_FILE_BYTES,
  PRIVATE_GROUP_LIMIT,
  STORAGE_QUOTA_BYTES,
} from "@/features/subscription/constants";
import { tierPerks } from "@/features/subscription/tierPerks";
import type { Tier } from "@/features/subscription/types";

const TIERS: Tier[] = ["FREE", "PREMIUM", "VIP"];
const ids = (tier: Tier) => tierPerks(tier).map(p => p.id);

/** Every perk that is a yes/no gate, written out here independently of the implementation. */
const FLAG_TABLE: Array<[string, (t: Tier) => boolean]> = [
  ["contact", t => gates.canSendContactRequestTo(t, "PREMIUM")],
  ["public-groups", gates.canCreatePublicGroup],
  ["group-admin", gates.canBeGroupAdmin],
  ["username", gates.canEditUsername],
  ["folders", gates.canUseFolders],
  ["wallet", t => gates.canUseWalletChain(t, "ethereum")],
  ["wallet-cloak", gates.canUseWalletCloak],
  ["ghost-trail", gates.canUseGhostTrail],
  ["invite-only", gates.canUseInviteOnly],
  ["screenshot-block", gates.canUseScreenshotBlock],
  ["touch-reveal", gates.canUseTouchReveal],
  ["voice-mask", gates.canUseVoiceMask],
];

/** Gates whose perk is a figure (a limit), not a yes/no; the figure tables are checked below. */
const LIMIT_GATES = ["canCreatePrivateGroup", "canAddGroupMember", "canUploadAttachment"];

/** Gates that unlock nothing per tier, each with its reason. */
const NOT_A_PERK: Record<string, string> = {
  canJoinByTiers: "a group's door, not the viewer's tier",
  canSetJoinPreset: "bounded by the setter's own tier, not a gain",
  canManageGroup: "FREE manages the groups that fit FREE; not a distinct feature",
  canManagePrivateGroup:
    "canManageGroup on a certificate's proven tier: the same exception, asked of a private group",
};

describe("tierPerks follows the gates", () => {
  it("the contact line says 'anyone' only when the tier reaches every tier", () => {
    const line = (t: Tier) => tierPerks(t).find(p => p.id === "contact")?.line;
    for (const tier of TIERS) {
      const reachesAll = TIERS.every(to => gates.canSendContactRequestTo(tier, to));
      if (
        !TIERS.some(
          to =>
            gates.canSendContactRequestTo(tier, to) && !gates.canSendContactRequestTo("FREE", to),
        )
      ) {
        expect(line(tier)).toBeUndefined();
      } else if (reachesAll) {
        expect(line(tier)).toBe("Start chats with anyone");
      } else {
        expect(line(tier)).toMatch(/^Start chats with .* members$/);
      }
    }
  });

  it("Spaces: a paid tier hosts, with the server's own limits (oh.SpaceLimits)", () => {
    const go = require("fs").readFileSync(
      require("path").join(__dirname, "../../serverless/oramahost/spaces.go"),
      "utf8",
    ) as string;
    // The Go limits, read from the source: VIP 100 people and no limit, others 4 and 60.
    expect(go).toMatch(/if tier == "VIP" \{\s*return 100, 0\s*\}\s*return 4, 60/);
    expect(go).toMatch(
      /func CanHostSpace\(tier string\) bool \{ return RequiresPaidTier\(tier\) \}/,
    );
    expect(constants.SPACE_HOST_LIMITS).toEqual({
      FREE: null,
      PREMIUM: { people: 4, minutes: 60 },
      VIP: { people: 100, minutes: null },
    });
    const line = (t: Tier) => tierPerks(t).find(p => p.id === "spaces")?.line;
    expect(line("FREE")).toBeUndefined();
    expect(line("PREMIUM")).toBe("Host Spaces: up to 4 people, 60 minutes");
    expect(line("VIP")).toBe("Host Spaces: up to 100 people, no time limit");
  });

  it("the privacy features come first, as their own group", () => {
    for (const tier of TIERS) {
      const groups = tierPerks(tier).map(p => p.group);
      const firstMore = groups.indexOf("more");
      // MUTATION: a privacy perk listed after the rest.
      expect(groups.slice(firstMore === -1 ? groups.length : firstMore)).not.toContain("privacy");
    }
  });

  it.each(FLAG_TABLE)(
    "%s is listed exactly when the tier has the gate and FREE has not",
    (id, gate) => {
      for (const tier of TIERS) {
        // MUTATION: a perk wired to another gate, or listed whatever the gate says.
        expect(ids(tier).includes(id)).toBe(gate(tier) && !gate("FREE"));
      }
    },
  );

  it("every gate in gates.ts is a perk, a limit or a named exception: a new gate fails here", () => {
    const covered = new Set([
      ...LIMIT_GATES,
      ...Object.keys(NOT_A_PERK),
      "canSendContactRequestTo",
      "canCreatePublicGroup",
      "canBeGroupAdmin",
      "canAddToCall",
      "canEditUsername",
      "canUseFolders",
      "canUseWalletChain",
      "canUseWalletCloak",
      "canUseGhostTrail",
      "canHostSpace",
      "canUseInviteOnly",
      "canUseScreenshotBlock",
      "canUseTouchReveal",
      "canUseVoiceMask",
    ]);
    const named = Object.entries(gates)
      .filter(([name, v]) => typeof v === "function" && /^can[A-Z]/.test(name))
      .map(([name]) => name);
    expect(named.filter(n => !covered.has(n))).toEqual([]);
  });

  it("FREE unlocks nothing; VIP unlocks everything Premium does", () => {
    expect(tierPerks("FREE")).toEqual([]);
    for (const id of ids("PREMIUM")) expect(ids("VIP")).toContain(id);
  });

  it("no tier lists call minutes: Free has no monthly call-minutes limit", () => {
    for (const tier of TIERS) {
      // MUTATION: the call-minutes perk put back — a paid plan sells what Free has.
      for (const perk of tierPerks(tier)) expect(perk.line).not.toMatch(/call minutes/i);
    }
  });

  it("call blocking is never listed", () => {
    for (const tier of TIERS) {
      for (const perk of tierPerks(tier)) expect(perk.line).not.toMatch(/call.*block/i);
    }
  });
});

describe("every limit has its perk", () => {
  /** Each per-tier figure table in constants.ts, with the perk that lists it. */
  const TABLE_PERK: Record<string, string> = {
    STORAGE_QUOTA_BYTES: "storage",
    MAX_FILE_BYTES: "file-size",
    PRIVATE_GROUP_LIMIT: "private-groups",
    GROUP_MEMBER_LIMIT: "group-size",
    PUBLIC_GROUPS_OWNED_LIMIT: "public-groups",
  };
  const isTierFigures = (v: unknown) =>
    typeof v === "object" &&
    v !== null &&
    Object.keys(v).sort().join() === "FREE,PREMIUM,VIP" &&
    Object.values(v).every(x => x === null || typeof x === "number");

  it("a new per-tier figure table in constants.ts fails here until it has a perk", () => {
    const found = Object.entries(constants)
      .filter(([, v]) => isTierFigures(v))
      .map(([name]) => name)
      .sort();
    expect(found).toEqual(Object.keys(TABLE_PERK).sort());
  });

  it.each(Object.entries(TABLE_PERK))(
    "%s is listed under %s whenever a tier beats FREE",
    (name, id) => {
      const table = (constants as unknown as Record<string, Record<Tier, number | null>>)[name];
      for (const tier of TIERS) {
        const beats =
          table[tier] === null
            ? table.FREE !== null
            : table.FREE !== null && table[tier]! > table.FREE;
        // MUTATION: the table dropped from LIMIT_PERKS.
        expect(ids(tier).includes(id)).toBe(beats);
      }
    },
  );
});

describe("tierPerks follows the figures", () => {
  it("lists a limit only where the tier has more than FREE, and says the figure", () => {
    expect(tierPerks("PREMIUM").find(p => p.id === "file-size")?.line).toBe(
      `Send files up to ${MAX_FILE_BYTES.PREMIUM / 1024 / 1024} MB`,
    );
    expect(tierPerks("VIP").find(p => p.id === "file-size")?.line).toBe(
      `Send files up to ${MAX_FILE_BYTES.VIP / 1024 / 1024} MB`,
    );
    expect(tierPerks("PREMIUM").find(p => p.id === "storage")?.line).toBe(
      `${(STORAGE_QUOTA_BYTES.PREMIUM as number) / 1024 ** 3} GB of network storage`,
    );
    expect(tierPerks("VIP").find(p => p.id === "storage")?.line).toBe(
      `${(STORAGE_QUOTA_BYTES.VIP as number) / 1024 ** 3} GB of network storage`,
    );
  });

  it.each([
    ["private-groups", PRIVATE_GROUP_LIMIT],
    ["group-size", GROUP_MEMBER_LIMIT],
  ] as const)("%s is listed exactly for the tiers whose limit is lifted", (id, table) => {
    for (const tier of TIERS) {
      // MUTATION: listed for FREE, or not for a tier whose limit is null.
      expect(ids(tier).includes(id)).toBe(table[tier] === null && table.FREE !== null);
    }
  });
});
