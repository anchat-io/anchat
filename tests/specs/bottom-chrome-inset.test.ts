/**
 * Room the chat list reserves for the floating tab bar.
 *
 * The mechanism being pinned: the tab bar is out of flow on every platform —
 * `(tabs)/_layout.tsx` positions it absolutely over the content (GlassView on
 * iOS 26, BlurView on older iOS, a solid View on Android) — so the list must end
 * that far above the bottom or its last row sits underneath the bar. 547eae73
 * folded the per-platform paddings into one value that came out as 0 on iOS
 * without liquid glass, and on iOS 18 the last chat could no longer be scrolled
 * into view.
 *
 * RULE FOR THIS FILE: every assertion traces to that shipped bug or to the
 * values the list used before it: `styles.scrollContent`
 * paddingBottom 100 on iOS without glass, 110 with glass, 100 + inset on Android.
 */
import { bottomChromeInsetFor } from "@/features/chats/screens/bottomChromeInset";

const HOME_INDICATOR = 34;

it("reserves room for the bar on iOS without liquid glass — the state", () => {
  expect(bottomChromeInsetFor("ios", false, HOME_INDICATOR)).toBe(100);
});

it("never reserves nothing, on any platform, because the bar is out of flow on all of them", () => {
  for (const [os, glass] of [
    ["ios", false],
    ["ios", true],
    ["android", false],
  ] as const) {
    expect(bottomChromeInsetFor(os, glass, HOME_INDICATOR)).toBeGreaterThan(0);
  }
});

it("keeps iOS with liquid glass and Android exactly as they were", () => {
  expect(bottomChromeInsetFor("ios", true, HOME_INDICATOR)).toBe(110);
  expect(bottomChromeInsetFor("android", false, 24)).toBe(124);
});
