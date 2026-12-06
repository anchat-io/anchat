/**
 * Seen on a phone (Seeker, Play release): an incoming call on a LOCKED phone, cold
 * start, the app launched over the keyguard by the call's trampoline. The wallet's password is
 * sealed under the history key, unreadable while the phone is locked, so the recovery parks in
 * `locked` — correctly — and the yellow "Unlock your phone to restore your session" banner was
 * drawn over the call screen the whole call. The call does not need the session. The banner is
 * now held back while the call surface covers the app (the App Lock's two facts), and comes back
 * after its usual delay if `locked` still holds once the call no longer covers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sessionRecoveryBannerEligible } from "@/features/auth/components/sessionRecoveryBannerRule";
import type { RecoveryState } from "@/infrastructure/auth/SessionRecoveryController";

const root = path.join(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

const STATES: RecoveryState[] = ["idle", "locked", "recovering", "live", "needs_onboarding"];

describe("the banner is for `locked` alone, and never over a call", () => {
  it("locked with no call covering: eligible", () => {
    expect(sessionRecoveryBannerEligible("locked", false, false)).toBe(true);
  });

  it("locked while the seated call's surface covers the app: not drawn", () => {
    // MUTATION: the call surface term dropped — the banner over the call, the bug itself.
    expect(sessionRecoveryBannerEligible("locked", true, false)).toBe(false);
  });

  it("locked while a call launch is unsettled (before the call is seated): not drawn", () => {
    // MUTATION: the launch term dropped — the banner over the cold start's first seconds.
    expect(sessionRecoveryBannerEligible("locked", false, true)).toBe(false);
    expect(sessionRecoveryBannerEligible("locked", true, true)).toBe(false);
  });

  it("every other state is never drawn, call or not (nothing else is hidden or shown)", () => {
    // MUTATION: `state !== "live"` or any widening — recovering flickers the banner again.
    for (const s of STATES.filter(x => x !== "locked")) {
      for (const covers of [false, true]) {
        for (const launch of [false, true]) {
          expect(sessionRecoveryBannerEligible(s, covers, launch)).toBe(false);
        }
      }
    }
  });
});

describe("the banner reads the App Lock's facts and keeps its delay", () => {
  const banner = read("src/features/auth/components/SessionRecoveryBanner.tsx");

  it("the call facts are the App Lock's own: the seated call's surface and the launch hold", () => {
    expect(banner).toMatch(
      /useCallStore\(s => selectCallSurfaceCoversApp\(s, Platform\.OS\)\)/,
    );
    expect(banner).toMatch(/const callLaunchUnsettled = useCallLaunchUnsettled\(\);/);
    expect(banner).toMatch(
      /sessionRecoveryBannerEligible\(state, callSurfaceCoversApp, callLaunchUnsettled\)/,
    );
  });

  it("the 2 s delay is keyed on eligibility, so it starts again when the call stops covering", () => {
    // MUTATION: keyed on `state` — a `locked` that held through the call is not re-timed and
    // the banner either never comes back (state unchanged) or appears without the delay.
    const effect = banner.slice(banner.indexOf("useEffect(() => {\n    if (timerRef.current)"));
    expect(effect).toMatch(/if \(eligible\) \{\s*timerRef\.current = setTimeout\(\(\) => setShowLocked\(true\), LOCKED_SHOW_DELAY_MS\)/);
    expect(effect).toMatch(/\}, \[eligible\]\);/);
    expect(banner).toMatch(/const LOCKED_SHOW_DELAY_MS = 2000;/);
  });

  it("a call that comes to cover hides the banner in the same render", () => {
    // MUTATION: `if (!showLocked)` alone — one frame of banner over the call before the effect.
    expect(banner).toMatch(/if \(!showLocked \|\| !eligible\) return null;/);
  });

  it("the recovery is untouched: Retry still calls the controller", () => {
    expect(banner).toMatch(/void sessionRecoveryController\.recover\(\);/);
  });
});
