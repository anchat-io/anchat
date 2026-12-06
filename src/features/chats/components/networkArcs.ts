/**
 * The status globe's lights: the globe
 * does NOT turn; about ten thin arcs run between ANY two points of its visible side, each trip
 * about 3.6 s, starting one after another, each trip between a different pair. Every function
 * here is a worklet of the clock (ms) and pure, so a spec computes the same frames the UI
 * thread draws.
 *
 * Reconnecting: four of them, amber and dashed, searching. Offline: none (the globe dims).
 */

/** The globe's drawing square, in points. */
export const GLOBE_SIZE = 200;
const CENTER = GLOBE_SIZE / 2;
/** The globe's radius. */
export const GLOBE_RADIUS = 82;

/** How many lights run while connected, and while reconnecting. */
export const ARC_COUNT = 10;
export const RECONNECTING_ARC_COUNT = 4;
/** One trip, on average; each light keeps its own pace around it (`arcTripMs`). */
export const ARC_TRIP_MS = 3600;
/** Two ends of one arc are at least this far apart, in points. */
const MIN_ARC_SPAN = 40;
/** How far the arc bulges out from the globe, as a share of its span. */
const ARC_LIFT = 0.35;

export interface GlobeDot {
  cx: number;
  cy: number;
  /** 0 at the rim, 1 facing the viewer. */
  depth: number;
}

function fibonacciSphere(n: number): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  const phi = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const theta = phi * i;
    out.push({ x: Math.cos(theta) * r, y, z: Math.sin(theta) * r });
  }
  return out;
}

/** The dots of the globe's visible side (fixed: the globe does not turn). */
export const GLOBE_DOTS: readonly GlobeDot[] = fibonacciSphere(240)
  .filter(p => p.z > 0.02)
  .map(p => ({ cx: CENTER + p.x * GLOBE_RADIUS, cy: CENTER + p.y * GLOBE_RADIUS, depth: p.z }));

/** The points a light may leave from or reach: the visible side, away from the rim. */
export const ARC_ANCHORS: readonly GlobeDot[] = GLOBE_DOTS.filter(d => d.depth > 0.3);

/** How many fixed nodes the signals run between. */
export const NODE_COUNT = 12;

/**
 * The network's nodes: a fixed few of the anchors, drawn brighter and
 * never moving; only the signals travel, from one node to another. Chosen far apart (each the
 * anchor farthest from those already chosen, starting from the one facing the viewer), so they
 * spread over the visible side.
 */
export const NETWORK_NODES: readonly GlobeDot[] = (() => {
  const first = ARC_ANCHORS.reduce((a, b) => (b.depth > a.depth ? b : a));
  const chosen: GlobeDot[] = [first];
  while (chosen.length < NODE_COUNT) {
    let best: GlobeDot | null = null;
    let bestGap = -1;
    for (const a of ARC_ANCHORS) {
      const gap = Math.min(...chosen.map(c => Math.hypot(a.cx - c.cx, a.cy - c.cy)));
      if (gap > bestGap) {
        bestGap = gap;
        best = a;
      }
    }
    if (best === null) throw new Error("NETWORK_NODES: no anchor left");
    chosen.push(best);
  }
  return chosen;
})();

/** The signal's length, as a share of its arc: it leaves a node, travels, and enters the next. */
export const SIGNAL_LENGTH = 0.35;

/** Light `i`'s own trip, between 0.85 and 1.15 of `ARC_TRIP_MS`. */
export function arcTripMs(i: number): number {
  "worklet";
  return ARC_TRIP_MS * (0.85 + (0.3 * ((i * 7) % 10)) / 9);
}

/** A light starts this long after the one before it. */
export function arcStartMs(i: number): number {
  "worklet";
  return (i * ARC_TRIP_MS) / ARC_COUNT;
}

/** An integer hash of (light, trip), so every trip names its own pair. */
function mix(a: number, b: number, salt: number): number {
  "worklet";
  let h = Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 7, 0x85ebca77) ^ Math.imul(salt, 0xc2b2ae3d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

/** The two anchors trip `trip` of light `i` runs between: distinct, at least `MIN_ARC_SPAN` apart. */
export function arcEnds(
  i: number,
  trip: number,
  anchors: readonly GlobeDot[],
): { from: GlobeDot; to: GlobeDot } {
  "worklet";
  const n = anchors.length;
  const from = anchors[mix(i, trip, 1) % n];
  for (let k = 0; k < n; k++) {
    const to = anchors[mix(i, trip, 2 + k) % n];
    if (Math.hypot(to.cx - from.cx, to.cy - from.cy) >= MIN_ARC_SPAN) return { from, to };
  }
  throw new Error("arcEnds: no anchor far enough from the start");
}

export interface ArcFrame {
  /** The signal: a piece of its arc (an SVG path); "" when not running. */
  d: string;
  /** The signal's front. */
  headX: number;
  headY: number;
  /** 0 to 1: fades in as it leaves its node, out as it enters the next. */
  opacity: number;
}

const HIDDEN: ArcFrame = { d: "", headX: CENTER, headY: CENTER, opacity: 0 };

/**
 * Light `i` at clock `t` (ms): a signal of `SIGNAL_LENGTH` of its arc, its front running from
 * the start node past the end node until its tail has entered it. Before its start it is not
 * drawn. Nothing but the signal moves: the nodes are drawn apart, fixed.
 */
export function arcFrame(i: number, t: number, anchors: readonly GlobeDot[]): ArcFrame {
  "worklet";
  const local = t - arcStartMs(i);
  if (local < 0) return HIDDEN;
  const tripMs = arcTripMs(i);
  const trip = Math.floor(local / tripMs);
  // The front runs 0 → 1 + SIGNAL_LENGTH over the trip, so the tail reaches the end node too.
  const s = ((local - trip * tripMs) / tripMs) * (1 + SIGNAL_LENGTH);
  const { from, to } = arcEnds(i, trip, anchors);

  // The control point: the middle of the chord, pushed away from the globe's centre.
  const mx = (from.cx + to.cx) / 2;
  const my = (from.cy + to.cy) / 2;
  const span = Math.hypot(to.cx - from.cx, to.cy - from.cy);
  let ox = mx - CENTER;
  let oy = my - CENTER;
  const off = Math.hypot(ox, oy);
  if (off < 1) {
    // A chord through the centre bulges to its side.
    ox = -(to.cy - from.cy);
    oy = to.cx - from.cx;
  }
  const norm = Math.hypot(ox, oy);
  const cx = mx + (ox / norm) * span * ARC_LIFT;
  const cy = my + (oy / norm) * span * ARC_LIFT;

  // The sub-curve [a, b] of the quadratic, by its blossom: its ends B(a), B(b) and its control
  // point (1-a)(1-b)P0 + ((1-a)b + a(1-b))C + ab P2.
  const a = Math.max(0, s - SIGNAL_LENGTH);
  const b = Math.min(1, s);
  const at = (u: number, p0: number, c: number, p2: number) =>
    (1 - u) * (1 - u) * p0 + 2 * (1 - u) * u * c + u * u * p2;
  const ax = at(a, from.cx, cx, to.cx);
  const ay = at(a, from.cy, cy, to.cy);
  const bx = at(b, from.cx, cx, to.cx);
  const by = at(b, from.cy, cy, to.cy);
  const wc = (1 - a) * b + a * (1 - b);
  const qx = (1 - a) * (1 - b) * from.cx + wc * cx + a * b * to.cx;
  const qy = (1 - a) * (1 - b) * from.cy + wc * cy + a * b * to.cy;

  const opacity = s < 0.1 ? s / 0.1 : s > 1 ? Math.max(0, 1 - (s - 1) / SIGNAL_LENGTH) : 1;
  return {
    d: `M${ax.toFixed(1)},${ay.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${bx.toFixed(1)},${by.toFixed(1)}`,
    headX: bx,
    headY: by,
    opacity,
  };
}

/** The clock a still globe (reduced motion) is drawn at: every light partway along its trip. */
export const STILL_CLOCK_MS = ARC_TRIP_MS * 2.5;
