/**
 * The chain page's collapsing hero (W-B): plain functions of the
 * scroll offset, run as worklets on the UI thread while the page scrolls.
 *
 * Pure — tested in tests/specs/wallet-hero-collapse.test.ts.
 */

/** Points of scroll over which the hero collapses into the bar. */
export const HERO_COLLAPSE_DISTANCE = 150;

/** 0 with the page at rest, 1 once the hero has collapsed. `rest` is the offset at rest. */
export function heroProgress(offset: number, rest: number): number {
  "worklet";
  const scrolled = offset - rest;
  return Math.min(1, Math.max(0, scrolled / HERO_COLLAPSE_DISTANCE));
}

/** The hero's opacity: gone a little before the collapse ends. */
export function heroOpacity(progress: number): number {
  "worklet";
  return Math.max(0, 1 - progress * 1.15);
}

/** The bar's compact balance: appears over the last 40 % of the collapse. */
export function compactOpacity(progress: number): number {
  "worklet";
  return Math.min(1, Math.max(0, (progress - 0.6) / 0.4));
}

/**
 * The hero has faded out (and the bar's balance is in): from here the hero takes
 * no touch (its Copy pill is invisible but still under the finger) and the bar's
 * balance takes the Touch Reveal tap.
 */
export function heroCollapsed(progress: number): boolean {
  "worklet";
  return heroOpacity(progress) === 0;
}

/**
 * How far a row laid out at `contentY` must move down to stay pinned at screen
 * height `pinAt` (0 while it is below that line). `offset` is the scroll offset:
 * the row's screen top is `contentY - offset`.
 */
export function pinTranslate(offset: number, contentY: number, pinAt: number): number {
  "worklet";
  if (contentY <= 0) return 0;
  return Math.max(0, pinAt - (contentY - offset));
}
