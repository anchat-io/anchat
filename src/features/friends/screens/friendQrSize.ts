/** How large the friend QR screen draws the code. */

/** The widest the code is drawn, in dp: on a phone wider than 384 dp it stops growing. */
export const QR_MAX_DP = 320;

/**
 * The code's size for a window `width` dp wide: the content's 16 dp sides and the card's 16 dp
 * padding taken off, up to `QR_MAX_DP`. The card's padding (16 dp) stays at least four of the
 * code's modules at every size it is drawn: the quiet zone a reader needs.
 */
export function qrSizeFor(width: number): number {
  // MUTATION: a fixed 210 — 0.37 mm modules an older phone's camera reads only up close.
  return Math.min(width - 64, QR_MAX_DP);
}
