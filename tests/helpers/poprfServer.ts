/**
 * The SERVER half of RFC 9497 POPRF (mode 0x02, ristretto255-SHA512), for specs
 * that need a token issuer in process: DeriveKeyPair under POPRF's
 * contextString, BlindEvaluate with the batched DLEQ proof under the tweak of an
 * info, and the non-blinded Evaluate a redemption recomputes. Over
 * @noble/curves; the app never runs it (the client half is the native core). The
 * specs hold it first to RFC 9497 Appendix A.1.3 (`tests/vectors/poprf.json`:
 * the same key, blinds, info and proof scalar give the RFC's evaluated elements,
 * proofs and outputs, byte for byte), so an answer it makes is an answer the Go
 * server (`serverless/introvoprf/poprf.go`) would make.
 */
import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519";
import { expand_message_xmd } from "@noble/curves/abstract/hash-to-curve";
import { sha512 } from "@noble/hashes/sha512";

const Point = ristretto255.Point;
type P = InstanceType<typeof Point>;
const L = BigInt("0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed");
const enc = new TextEncoder();

const CONTEXT = concat(
  enc.encode("OPRFV1-"),
  new Uint8Array([0x02]),
  enc.encode("-ristretto255-SHA512"),
);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const u16 = (n: number) => new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
const lp = (b: Uint8Array) => concat(u16(b.length), b);
const mod = (n: bigint) => ((n % L) + L) % L;

function leToBig(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

function bigToLe32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = mod(n);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function invert(n: bigint): bigint {
  // Fermat: n^(L-2) mod L.
  let result = 1n;
  let base = mod(n);
  let e = L - 2n;
  while (e > 0n) {
    if (e & 1n) result = (result * base) % L;
    base = (base * base) % L;
    e >>= 1n;
  }
  return result;
}

function hashToScalar(msg: Uint8Array, dstPrefix = "HashToScalar-"): bigint {
  const dst = concat(enc.encode(dstPrefix), CONTEXT);
  return leToBig(expand_message_xmd(msg, dst, 64, sha512)) % L;
}

function hashToGroup(input: Uint8Array): P {
  return ristretto255_hasher.hashToCurve(input, {
    DST: concat(enc.encode("HashToGroup-"), CONTEXT),
  }) as unknown as P;
}

/** m = HashToScalar("Info" ‖ I2OSP(len(info), 2) ‖ info). */
function infoScalar(info: Uint8Array): bigint {
  return hashToScalar(concat(enc.encode("Info"), lp(info)));
}

export interface PoprfServerKey {
  sk: bigint;
  pk: Uint8Array;
}

/** RFC 9497 §3.2.1 DeriveKeyPair(seed, keyInfo) in POPRF mode: a family's root. */
export function deriveRootKey(seed: Uint8Array, keyInfo: Uint8Array): PoprfServerKey {
  const deriveInput = concat(seed, lp(keyInfo));
  for (let counter = 0; counter < 256; counter++) {
    const sk = hashToScalar(concat(deriveInput, new Uint8Array([counter])), "DeriveKeyPair");
    if (sk !== 0n) return { sk, pk: Point.BASE.multiply(sk).toBytes() };
  }
  throw new Error("DeriveKeyPair: no non-zero scalar in 256 tries");
}

/** The tweaked key t·G of a root under an info (what a client verifies against). */
export function tweakedKey(key: PoprfServerKey, info: Uint8Array): Uint8Array {
  return Point.BASE.multiply(mod(key.sk + infoScalar(info))).toBytes();
}

/**
 * RFC 9497 §3.3.3 BlindEvaluate for a batch under the root tweaked by `info`:
 * evaluated = t⁻¹·blinded, one proof DLEQ(G, t·G; evaluated, blinded).
 * `proofRandom` (32 LE bytes) for known answers, else drawn.
 */
export function blindEvaluateBatch(
  key: PoprfServerKey,
  blinded: Uint8Array[],
  info: Uint8Array,
  proofRandom?: Uint8Array,
): { evaluated: Uint8Array[]; proof: Uint8Array } {
  const t = mod(key.sk + infoScalar(info));
  if (t === 0n) throw new Error("InverseError");
  const tInv = invert(t);
  const tk = Point.BASE.multiply(t);
  const ds = blinded.map(b => Point.fromBytes(b)); // D = blinded
  const cs = ds.map(d => d.multiply(tInv)); // C = evaluated
  const bm = tk.toBytes();
  const seed = sha512(concat(lp(bm), lp(concat(enc.encode("Seed-"), CONTEXT))));
  let m: P = Point.ZERO;
  cs.forEach((c, i) => {
    const di = hashToScalar(
      concat(lp(seed), u16(i), lp(c.toBytes()), lp(ds[i].toBytes()), enc.encode("Composite")),
    );
    m = c.multiply(di).add(m);
  });
  const z = m.multiply(t);
  let r: bigint;
  if (proofRandom) r = leToBig(proofRandom) % L;
  else {
    const wide = new Uint8Array(64);
    globalThis.crypto.getRandomValues(wide);
    r = (leToBig(wide) % (L - 1n)) + 1n;
  }
  const t2 = Point.BASE.multiply(r);
  const t3 = m.multiply(r);
  const c = hashToScalar(
    concat(
      lp(bm),
      lp(m.toBytes()),
      lp(z.toBytes()),
      lp(t2.toBytes()),
      lp(t3.toBytes()),
      enc.encode("Challenge"),
    ),
  );
  const s = mod(r - c * t);
  return { evaluated: cs.map(e => e.toBytes()), proof: concat(bigToLe32(c), bigToLe32(s)) };
}

/** RFC 9497 §3.3.3 Evaluate (server-side, non-blinded): the `y` a client finalizes for `input`. */
export function evaluate(key: PoprfServerKey, input: Uint8Array, info: Uint8Array): Uint8Array {
  const t = mod(key.sk + infoScalar(info));
  const e = hashToGroup(input).multiply(invert(t)).toBytes();
  return sha512(concat(lp(input), lp(info), lp(e), enc.encode("Finalize")));
}
