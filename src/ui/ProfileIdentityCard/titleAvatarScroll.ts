/**
 * The avatar coming into a profile title (Settings own, a friend's): as the hero's avatar
 * scrolls up under the bar, the small avatar in the title panel, just left of
 * "Settings", opens its slot and fades and grows in, so the eye reads the avatar
 * going into the title. Worklets of the scroll offset (UI thread), pure, so a spec
 * computes the same numbers. Reduced motion: a switch at half way, shown with the
 * reduced fade, nothing grows.
 */

/** The small avatar in the title panel. */
export const TITLE_AVATAR_SIZE = 28;
/** The small avatar's scale as it starts to come in. */
export const TITLE_AVATAR_MIN_SCALE = 0.6;

/**
 * The range of the scroll over which the hero's avatar passes under the bar: from
 * its top reaching the bar's bottom to its bottom doing so. `avatarTop` is the
 * avatar's top in the scroll content, `extent` its height with its ring.
 */
export function titleAvatarRange(
  avatarTop: number,
  extent: number,
  barBottom: number,
): { from: number; to: number } {
  const from = Math.max(0, avatarTop - barBottom);
  return { from, to: from + extent };
}

/** 0 (not in the title) to 1 (in it). Reduced: a switch at half way. */
export function titleAvatarProgress(
  scrollY: number,
  from: number,
  to: number,
  reduced: boolean,
): number {
  "worklet";
  const p = to <= from ? (scrollY >= to ? 1 : 0) : (scrollY - from) / (to - from);
  const clamped = p < 0 ? 0 : p > 1 ? 1 : p;
  if (reduced) return clamped >= 0.5 ? 1 : 0;
  return clamped;
}

/**
 * The hero's avatar (or icon) going up into the bar, as a style of the scroll offset `y`
 * (relative to the page at rest): it fades over `from`..`to` and eases down to `toSize` as the
 * page scrolls `to`. `size` is the avatar with its ring. Reduced motion: it only switches off at
 * half way. Shared by the profile's cover hero and the wallet's hero.
 */
export function avatarCollapseStyle(
  y: number,
  from: number,
  to: number,
  size: number,
  toSize: number,
  reduced: boolean,
): { opacity: number; transform: { scale: number }[] } {
  "worklet";
  const fade = to <= from ? (y >= to ? 1 : 0) : Math.min(1, Math.max(0, (y - from) / (to - from)));
  if (reduced) return { opacity: fade >= 0.5 ? 0 : 1, transform: [] };
  const grow = to <= 0 ? 1 : Math.min(1, Math.max(0, y / to));
  const end = toSize / size;
  // Eased, so it starts gently and gathers as it reaches the bar.
  const eased = grow * grow * (3 - 2 * grow);
  return { opacity: 1 - fade, transform: [{ scale: 1 - (1 - end) * eased }] };
}
