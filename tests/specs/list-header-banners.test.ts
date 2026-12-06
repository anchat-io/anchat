/**
 * The expiry banner belongs to All, not to every folder.
 * And only the GRACE banner is left; "ends soon" is a Notice.
 * (The requests row holds the same rule: see requests-entry.test.ts.)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { showsExpiryBanner } from "@/features/chats/listHeaderBanners";
import {
  isInformationalExpiryWindow,
  RENEW_THRESHOLD_DAYS,
} from "@/features/subscription/expiryWindow";

const SRC = join(__dirname, "../../src");
const code = (rel: string) =>
  readFileSync(join(SRC, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("informational expiry window", () => {
  it("grace is not informational: it needs action and keeps its banner", () => {
    expect(isInformationalExpiryWindow("GRACE", -3)).toBe(false);
    expect(isInformationalExpiryWindow("GRACE", null)).toBe(false);
  });
  it("active gives notice for the last RENEW_THRESHOLD_DAYS days only", () => {
    expect(isInformationalExpiryWindow("ACTIVE", RENEW_THRESHOLD_DAYS)).toBe(true);
    expect(isInformationalExpiryWindow("ACTIVE", 1)).toBe(true);
    expect(isInformationalExpiryWindow("ACTIVE", RENEW_THRESHOLD_DAYS + 1)).toBe(false);
    expect(isInformationalExpiryWindow("ACTIVE", 0)).toBe(false);
    expect(isInformationalExpiryWindow("ACTIVE", null)).toBe(false);
  });
  it("expired does not warn", () => {
    expect(isInformationalExpiryWindow("EXPIRED", -1)).toBe(false);
  });
});

describe("expiry banner per view", () => {
  it("shows the grace banner in All", () => {
    expect(showsExpiryBanner({ state: "GRACE", inFolder: false })).toBe(true);
  });
  it("does not show inside a folder", () => {
    expect(showsExpiryBanner({ state: "GRACE", inFolder: true })).toBe(false);
  });
  it("an active subscription ending soon is no banner, in any view", () => {
    expect(showsExpiryBanner({ state: "ACTIVE", inFolder: false })).toBe(false);
    expect(showsExpiryBanner({ state: "ACTIVE", inFolder: true })).toBe(false);
  });
  it("does not show once expired", () => {
    expect(showsExpiryBanner({ state: "EXPIRED", inFolder: false })).toBe(false);
  });
});

describe("ExpiryBanner is the grace banner only", () => {
  const banner = code("features/subscription/components/ExpiryBanner.tsx");

  it("renders nothing outside GRACE", () => {
    expect(banner).toContain('if (state !== "GRACE") return null;');
  });
  it("no longer carries the 'ends soon' variants or their window", () => {
    expect(banner).not.toMatch(/ends soon|RENEW_THRESHOLD_DAYS|isTrial|isPaid/);
  });
  it("is told nothing about the subscription row any more", () => {
    expect(banner).not.toContain("subscription:");
  });
});
