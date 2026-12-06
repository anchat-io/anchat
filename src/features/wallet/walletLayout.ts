/**
 * Where the wallet's pages start under their bar: from the real height of
 * `InnerGlassHeader`, never a guessed constant. The bar's row is `headerTopInset` down, a
 * 44-point button and 12 of padding under it; the page's content starts a small gap below.
 * The Android pull-to-refresh spinner is drawn `offsetTop + 16` down, so the offset it is given
 * puts it just under the bar rather than over the hero.
 */
import { headerTopInset } from "@/ui/headerTopInset";
import { titleAvatarRange } from "@/ui/ProfileIdentityCard";

/** The bar's button row and the padding under it (`InnerGlassHeader`: 44 + 12). */
export const WALLET_BAR_ROW = 56;
/** Between the bar's bottom and the page's first content. */
export const WALLET_CONTENT_GAP = 10;
/** The Android spinner's own rest below `offsetTop` (`PullToRefresh`). */
const ANDROID_SPINNER_REST = 16;

/** The bar's bottom edge, in screen points. */
export function walletBarBottom(insetTop: number): number {
  return headerTopInset(insetTop) + WALLET_BAR_ROW;
}

/** Where the page's content starts (iOS: the `contentInset`; Android: the top padding). */
export function walletContentTop(insetTop: number): number {
  return walletBarBottom(insetTop) + WALLET_CONTENT_GAP;
}

/**
 * The `offsetTop` of the page's `PullToRefresh`: the spinner (offset + 16) lands 4 points under
 * the bar, on both the content's gap and its first rows' top.
 */
export function walletPullOffset(insetTop: number): number {
  // Up into the bar's own bottom padding (it sat too low over the token's hero).
  return walletBarBottom(insetTop) - 12 - ANDROID_SPINNER_REST;
}

/** The hero's icon, as the title panel reads it. */
export const WALLET_HERO_ICON = 52;

/**
 * The scroll range (relative to the page at rest) over which the hero's icon passes under the
 * bar and the title panel comes in, as a friend's profile does (`titleAvatarRange`).
 * `iconY` is the icon's top as laid out in the scroll content: on Android the content's top
 * padding is already in it, on iOS the content sits under the bar by `contentInset`.
 */
export function walletIconRange(
  insetTop: number,
  iconY: number,
  extent: number = WALLET_HERO_ICON,
): { from: number; to: number } {
  // Both platforms pad the content (no iOS contentInset): the icon's laid-out top is its place
  // at rest.
  void insetTop;
  return titleAvatarRange(iconY, extent, walletBarBottom(insetTop));
}
