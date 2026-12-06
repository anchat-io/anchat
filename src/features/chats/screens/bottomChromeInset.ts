/**
 * How much of the bottom of the chat list belongs to the floating tab bar.
 *
 * The bar is out of flow on EVERY platform — `(tabs)/_layout.tsx` positions it
 * absolutely over the content — so the list has to end this far above the
 * bottom or its last row sits underneath the bar, where it can be neither seen
 * nor scrolled to. There is therefore no platform where the answer is 0: that is
 * exactly what an earlier bug was, on iOS without liquid glass, where the bar is a
 * BlurView.
 *
 * Pure, with the platform passed in, so the one value that decides it can be
 * tested without React Native.
 */

/** iOS 26+: the GlassView bar. */
const IOS_LIQUID_GLASS_CLEARANCE = 110;
/** iOS before liquid glass: the BlurView bar — the list's `scrollContent` value before 547eae73. */
const IOS_BLUR_CLEARANCE = 100;
/** Android: the solid bar, which sits above the system navigation inset. */
const ANDROID_CLEARANCE = 100;

export function bottomChromeInsetFor(
  os: string,
  hasLiquidGlass: boolean,
  safeAreaBottom: number,
): number {
  if (os === "android") return ANDROID_CLEARANCE + safeAreaBottom;
  return hasLiquidGlass ? IOS_LIQUID_GLASS_CLEARANCE : IOS_BLUR_CLEARANCE;
}
