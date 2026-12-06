/**
 * The fields of a screen's `*.first_paint` line: how long from the
 * screen's mount to the moment everything it shows was there, and whether the
 * background warm had completed before it mounted. Two facts, so the device
 * test can set a cold open beside a warmed one.
 *
 * `ms` is null when it cannot be stated (no mount time was taken): absent, never 0.
 */
export function firstPaintFields(
  mountedAt: number | null,
  paintedAt: number,
  warm: boolean,
): { ms: number | null; warm: boolean } {
  return { ms: mountedAt === null ? null : Math.max(0, Math.round(paintedAt - mountedAt)), warm };
}
