/**
 * The profile's scroll effect, as worklets of the scroll offset:
 * the card rises more slowly than the page, shrinks a little and fades; the actions pin under the bar and
 * turn compact; the name appears in the bar. Every function runs on the UI
 * thread from a shared scroll value a parent `Animated.ScrollView` writes
 * (`useProfileScroll`), and is pure, so a spec computes the same numbers.
 *
 * Under reduced motion nothing moves (`src/ui/motion/reducedMotion.ts`): the
 * card only fades, and the compact form is a switch at half the distance, not a
 * glide. Only `transform` and `opacity` change; there is no shadow anywhere (the
 * owner's "no black shadow on scroll").
 */

/** How much more slowly the card moves than the page (0 = with the page, 1 = fixed). */
export const CARD_LAG = 0.4;
/** The card's scale once it has scrolled its own height away. */
export const CARD_MIN_SCALE = 0.94;
/** The distance, in points, over which the actions turn compact once they pin. */
export const COMPACT_DISTANCE = 48;

function clamp01(value: number): number {
  "worklet";
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * How far the card has scrolled away, 0 at rest to 1 once its own height is gone.
 * A card not measured yet (`height <= 0`) stays at rest.
 */
export function cardProgress(scrollY: number, height: number): number {
  "worklet";
  if (height <= 0) return 0;
  return clamp01(scrollY / height);
}

/** The card's style at `scrollY`. A pull past the top (negative offset) leaves it at rest. */
export function cardScrollStyle(
  scrollY: number,
  height: number,
  reduced: boolean,
): { opacity: number; transform: ({ translateY: number } | { scale: number })[] } {
  "worklet";
  const p = cardProgress(scrollY, height);
  const opacity = 1 - p;
  if (reduced) return { opacity, transform: [] };
  const lag = scrollY > 0 ? scrollY * CARD_LAG : 0;
  return {
    opacity,
    transform: [{ translateY: lag }, { scale: 1 - (1 - CARD_MIN_SCALE) * p }],
  };
}

/**
 * How far an element laid out at `offsetTop` in the scroll content must move down
 * to stay `pinTop` points from the top of the viewport: 0 until it gets there.
 */
export function pinOffset(scrollY: number, offsetTop: number, pinTop: number): number {
  "worklet";
  const over = scrollY + pinTop - offsetTop;
  return over > 0 ? over : 0;
}

/**
 * The compact form, 0 (full) to 1 (compact): starts as the element pins and is
 * complete `COMPACT_DISTANCE` later. Under reduced motion, a switch at half way.
 */
export function compactProgress(
  scrollY: number,
  offsetTop: number,
  pinTop: number,
  reduced: boolean,
): number {
  "worklet";
  const p = clamp01(pinOffset(scrollY, offsetTop, pinTop) / COMPACT_DISTANCE);
  if (reduced) return p >= 0.5 ? 1 : 0;
  return p;
}

/** How far before it pins the bar's surface starts to come in (opaque at the pin). */
export const SURFACE_LEAD = 24;

/**
 * The bar's own surface, 0 clear to 1 opaque: complete AT the pin, so what scrolls
 * under the pinned bar never shows through it. Reduced motion: a switch at the pin.
 */
export function surfaceProgress(
  scrollY: number,
  offsetTop: number,
  pinTop: number,
  reduced: boolean,
): number {
  "worklet";
  const toPin = offsetTop - pinTop - scrollY;
  if (reduced) return toPin <= 0 ? 1 : 0;
  return clamp01(1 - toPin / SURFACE_LEAD);
}

/**
 * The compact title in the bar (the small avatar and the name), 0 hidden to 1
 * shown: it appears over the last third of the card's own height.
 */
export function titleProgress(scrollY: number, cardHeight: number, reduced: boolean): number {
  "worklet";
  if (cardHeight <= 0) return 0;
  const p = clamp01((scrollY - cardHeight * (2 / 3)) / (cardHeight / 3));
  if (reduced) return p >= 0.5 ? 1 : 0;
  return p;
}
