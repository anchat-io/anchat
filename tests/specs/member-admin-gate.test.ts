/**
 * "Make Admin" for a member of a PRIVATE group reads the member's tier
 * CERTIFICATE, the fact the log's T-ADMIN rule reads, so the button is disabled before the tap
 * for a Free member and enabled for a paid one; with no certificate it says so and is disabled
 * (the rule refuses it, and absent is not Free). A public group keeps the subscription read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockHead = jest.fn();
jest.mock("@/infrastructure/grouplog/head", () => ({
  logHead: (...a: unknown[]) => mockHead(...a),
}));

import {
  ADMIN_NEEDS_PAID_HINT,
  ADMIN_OPEN,
  ADMIN_UNPROVEN_HINT,
  privateAdminButtonState,
  provenTierOfMember,
} from "@/features/profile/memberAdminGate";
import type { TierCert } from "@/data/crypto/v2/tierCert";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const NOW = Date.parse("2026-11-13T10:00:00.000Z");
const cert = (tier: TierCert["tier"], from: number, until: number, userId = "m"): TierCert =>
  ({
    suite: 1,
    userId,
    tier,
    validFrom: new Date(from).toISOString(),
    validUntil: new Date(until).toISOString(),
    sig: new Uint8Array(64),
  }) as TierCert;
const DAY = 24 * 3600 * 1000;

function rt(cached: TierCert | null) {
  return {
    certOf: jest.fn(async () => cached),
    store: {} as never,
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) } as never,
  };
}
const headCarrying = (...certs: TierCert[]) =>
  mockHead.mockResolvedValue({ link: { tierCerts: certs } });

beforeEach(() => {
  mockHead.mockReset();
  mockHead.mockResolvedValue(null);
});

describe("the button, by what the rule can prove", () => {
  it("a Free certificate disables it with the plan's words", () => {
    // MUTATION: privateAdminButtonState(FREE) answers open — the Free member's button is live again.
    expect(privateAdminButtonState("FREE")).toEqual({ blocked: true, hint: ADMIN_NEEDS_PAID_HINT });
  });
  it("a Premium or VIP certificate enables it", () => {
    for (const t of ["PREMIUM", "VIP"] as const) {
      expect(privateAdminButtonState(t)).toBe(ADMIN_OPEN);
    }
  });
  it("no certificate disables it and says so, never 'Free'", () => {
    // MUTATION: null mapped to the Free hint (a guess) or to open (the chain refuses it).
    const s = privateAdminButtonState(null);
    expect(s).toEqual({ blocked: true, hint: ADMIN_UNPROVEN_HINT });
    expect(s.hint).not.toMatch(/Free/i);
    expect(ADMIN_UNPROVEN_HINT).not.toBe(ADMIN_NEEDS_PAID_HINT);
  });
});

describe("provenTierOfMember reads what authorLink's certsFor reads", () => {
  it("the cached, verified certificate first", async () => {
    // MUTATION: ask the subscription service instead — a Premium-by-server member with no
    // certificate reads as allowed while the chain refuses.
    const r = rt(cert("VIP", NOW - DAY, NOW + 6 * DAY));
    expect(await provenTierOfMember(r, "c", "m", NOW)).toBe("VIP");
    expect(mockHead).not.toHaveBeenCalled();
  });
  it("else the certificate the head link carries, while it holds", async () => {
    headCarrying(cert("PREMIUM", NOW - DAY, NOW + 6 * DAY));
    expect(await provenTierOfMember(rt(null), "c", "m", NOW)).toBe("PREMIUM");
  });
  it("a carried certificate that lapsed, or another member's, proves nothing", async () => {
    // MUTATION: drop the validity window or the userId match.
    headCarrying(cert("PREMIUM", NOW - 9 * DAY, NOW - 2 * DAY));
    expect(await provenTierOfMember(rt(null), "c", "m", NOW)).toBeNull();
    headCarrying(cert("PREMIUM", NOW - DAY, NOW + 6 * DAY, "someone-else"));
    expect(await provenTierOfMember(rt(null), "c", "m", NOW)).toBeNull();
  });
  it("no certificate anywhere is null: unknown, not Free", async () => {
    expect(await provenTierOfMember(rt(null), "c", "m", NOW)).toBeNull();
  });
});

describe("the wiring", () => {
  it("the modal draws the gate's state and the screen hands it the group", () => {
    // MUTATION: the modal back on useSubscription alone, or no conversationId handed down.
    const modal = read("src/features/profile/components/MemberManagementModal.tsx");
    expect(modal).toContain("useMemberAdminGate(");
    expect(modal).not.toContain("useSubscription");
    expect(modal).toContain("{promoteHint}");
    expect(read("src/features/profile/screens/GroupProfileScreen.tsx")).toMatch(
      /<MemberManagementModal\s+member=\{managingMember\}\s+conversationId=\{conversationId\}/,
    );
  });

  it("the hook asks the certificate for a private group and the subscription for a public one", () => {
    const hook = read("src/features/profile/hooks/useMemberAdminGate.ts");
    expect(hook).toContain("isPrivateGroupIn(freshReader(infra.db), conversationId)");
    expect(hook).toContain("provenTierOfMember(rt, conversationId, memberUserId, Date.now())");
    // A public group's member by the tier the server vouches for, decided on a stated tier only.
    expect(hook).toContain("return publicAdminButtonState(tier, tierKnown, canBeGroupAdmin);");
    // Unknown kind draws the open button, never a guess.
    expect(hook).toContain('if (kind === "unknown") return ADMIN_OPEN;');
  });

  it("the promote itself asks the same certificate gate for a private group", () => {
    // MUTATION: the courtesy check back on resolveTierStrict for every group.
    const members = read("src/presentation/hooks/useGroupMembers.ts");
    expect(members).toContain("assertPrivateAdminAllowed(");
    expect(members).toContain("provenTierOfMember(rt, conversationId, memberId, Date.now())");
    expect(members.indexOf("isPrivateGroupIn(freshReader(infra.db), conversationId)")).toBeLessThan(
      members.indexOf("resolveTierStrict(memberId)"),
    );
  });
});
