/**
 * The SERVER half of RFC 9497 VOPRF (mode 0x01, ristretto255-SHA512), for specs
 * that need an evaluator in process: BlindEvaluate with the batched DLEQ proof
 * (ComputeCompositesFast) and the non-blinded Evaluate the server uses
 * to compute a stored tag. Over @noble/curves; the app never runs it (the client
 * half is the native core). `tests/specs/private-lookup.test.ts` first holds it
 * to the RFC's own Appendix A.1.2 (`tests/vectors/voprf.json`: the same sk and
 * proof scalar give the RFC's evaluated elements and proof, byte for byte), so
 * an answer it makes is an answer the Go server would make.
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
  new Uint8Array([0x01]),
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

function leToBig(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

function bigToLe32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = ((n % L) + L) % L;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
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

export interface VoprfServerKey {
  sk: bigint;
  pk: Uint8Array;
}

/**
 * RFC 9497 §3.2.1 DeriveKeyPair(seed, info): what the server derives each
 * purpose's monthly key with (`introvoprf.DeriveKeyWithInfo`).
 */
export function deriveKeyPair(
  seed: Uint8Array,
  info: Uint8Array,
): VoprfServerKey & { skLe: Uint8Array } {
  const deriveInput = concat(seed, lp(info));
  for (let counter = 0; counter < 256; counter++) {
    const sk = hashToScalar(concat(deriveInput, new Uint8Array([counter])), "DeriveKeyPair");
    if (sk !== 0n) return { sk, skLe: bigToLe32(sk), pk: Point.BASE.multiply(sk).toBytes() };
  }
  throw new Error("DeriveKeyPair: no non-zero scalar in 256 tries");
}

export function voprfKeyFromScalar(skLe: Uint8Array): VoprfServerKey {
  const sk = leToBig(skLe) % L;
  return { sk, pk: Point.BASE.multiply(sk).toBytes() };
}

/** RFC 9497 BlindEvaluateBatch; `proofRandom` (32 LE bytes) for known answers, else drawn. */
export function blindEvaluateBatch(
  key: VoprfServerKey,
  blinded: Uint8Array[],
  proofRandom?: Uint8Array,
): { evaluated: Uint8Array[]; proof: Uint8Array } {
  const cs = blinded.map(b => Point.fromBytes(b));
  const ds = cs.map(c => c.multiply(key.sk));
  const bm = key.pk;
  const seed = sha512(concat(lp(bm), lp(concat(enc.encode("Seed-"), CONTEXT))));
  let m: P = Point.ZERO;
  cs.forEach((c, i) => {
    const di = hashToScalar(
      concat(lp(seed), u16(i), lp(c.toBytes()), lp(ds[i].toBytes()), enc.encode("Composite")),
    );
    m = c.multiply(di).add(m);
  });
  const z = m.multiply(key.sk);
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
  const s = (((r - c * key.sk) % L) + L) % L;
  return { evaluated: ds.map(d => d.toBytes()), proof: concat(bigToLe32(c), bigToLe32(s)) };
}

/** RFC 9497 Evaluate (server-side, non-blinded): the `y` a client finalizes for `input`. */
export function evaluate(key: VoprfServerKey, input: Uint8Array): Uint8Array {
  const z = hashToGroup(input).multiply(key.sk).toBytes();
  return sha512(concat(lp(input), lp(z), enc.encode("Finalize")));
}
