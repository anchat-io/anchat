/**
 * Punycode (RFC 3492), encode only: the ASCII form of one label of an
 * internationalized host name, without its `xn--` prefix. Pure, no I/O.
 *
 * One encoder for the app: the "Leave AnChat?" dialog names a link's host in
 * ASCII with it (`features/browser/linkDestination.ts`), and a link preview
 * converts an internationalized host to ASCII with it before the host policy
 * judges it (`shared/linkPreviewParse.ts`). React Native has no IDNA of its own.
 * Held by the RFC's reference encodings (tests/specs/link-destination.test.ts).
 */

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;

function adapt(delta: number, numPoints: number, first: boolean): number {
  let d = first ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
    d = Math.floor(d / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
}

const digit = (d: number): string => String.fromCharCode(d < 26 ? d + 97 : d + 22);

/** The Punycode of `input` (one label, already NFKC and lower case), without `xn--`. */
export function punycodeEncode(input: string): string {
  const cps = Array.from(input, c => c.codePointAt(0) as number);
  let output = cps
    .filter(c => c < 128)
    .map(c => String.fromCharCode(c))
    .join("");
  const basic = output.length;
  let handled = basic;
  if (basic > 0) output += "-";
  let n = INITIAL_N;
  let delta = 0;
  let bias = INITIAL_BIAS;
  while (handled < cps.length) {
    let m = Infinity;
    for (const c of cps) if (c >= n && c < m) m = c;
    delta += (m - n) * (handled + 1);
    n = m;
    for (const c of cps) {
      if (c < n) delta++;
      if (c === n) {
        let q = delta;
        for (let k = BASE; ; k += BASE) {
          const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
          if (q < t) break;
          output += digit(t + ((q - t) % (BASE - t)));
          q = Math.floor((q - t) / (BASE - t));
        }
        output += digit(q);
        bias = adapt(delta, handled + 1, handled === basic);
        delta = 0;
        handled++;
      }
    }
    delta++;
    n++;
  }
  return output;
}
