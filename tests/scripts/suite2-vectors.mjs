#!/usr/bin/env node
/**
 * Writes the vectors of suite 2's core primitives, each a file under tests/vectors/ read by `cargo test`
 * (native/crypto-core/tests/suite2_vectors.rs) and by Jest
 * (tests/specs/suite2-core-vectors.test.ts):
 *
 *   V1  suite2-erasure.json          Reed-Solomon over GF(2^16)
 *   V2  suite2-mlkem-incremental.json the braid's split ML-KEM-768
 *   V3  suite2-epoch.json            H_e, s_e, mac_e
 *   V4  suite2-root.json             the suite-2 root turn
 *
 * Every answer comes from something OTHER than the crate under test:
 *   - V1 from a Reed-Solomon written here, in another form than the crate's
 *     (Newton's divided differences and Horner's rule, where the crate takes
 *     Lagrange's basis), and every decode re-checked by re-encoding;
 *   - V2 from @noble/post-quantum's deterministic `encapsulate(ek, m)` and
 *     `decapsulate`, on FIPS 203 keyGen seeds (the NIST ACVP cases already pinned
 *     in crypto-core.json) and on the ACVP encapsulation cases. R11: V2 is
 *     FIXED here, against an independent ML-KEM, before the tree drops
 *     @noble/post-quantum; from then on the file is the contract;
 *   - V3 and V4 from node:crypto (OpenSSL's SHA-256, HKDF and HMAC), composed
 *     step by step from those primitives.
 *
 * Deterministic: inputs are derived from fixed labels, so a rerun rewrites the
 * same bytes.
 *
 *   pnpm crypto-core:suite2-vectors
 */

import { createHash, createHmac, hkdfSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VECTORS = join(ROOT, "tests", "vectors");
const NOBLE_VERSION = JSON.parse(
  readFileSync(
    join(ROOT, "tests", "node_modules", "@noble", "post-quantum", "package.json"),
    "utf8",
  ),
).version;

const hex = b => Buffer.from(b).toString("hex");
const unhex = h => new Uint8Array(Buffer.from(h, "hex"));
const sha256 = b => new Uint8Array(createHash("sha256").update(b).digest());
const sha3 = b => new Uint8Array(createHash("sha3-256").update(b).digest());
const cat = (...parts) => new Uint8Array(Buffer.concat(parts.map(p => Buffer.from(p))));
const u32be = n => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const ascii = s => new TextEncoder().encode(s);
const hkdf = (ikm, salt, info, n) => new Uint8Array(hkdfSync("sha256", ikm, salt, info, n));
const hmac = (key, data) => new Uint8Array(createHmac("sha256", key).update(data).digest());
const lp = x => cat(new Uint8Array([x.length >> 8, x.length & 0xff]), x);

/** A deterministic byte string for a label: SHA-256 chained, never random. */
function det(label, n) {
  const out = [];
  let block = sha256(ascii(label));
  while (out.length * 32 < n) {
    out.push(block);
    block = sha256(block);
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, n));
}

function assertEq(a, b, what) {
  if (hex(a) !== hex(b))
    throw new Error(`generator cross-check failed: ${what}\n${hex(a)}\n${hex(b)}`);
}

function write(name, body) {
  writeFileSync(join(VECTORS, name), JSON.stringify(body, null, 2) + "\n");
  console.log(`wrote tests/vectors/${name}`);
}

// --- V1: Reed-Solomon over GF(2^16) -------------------------------

const POLY = 0x1100b; // x^16 + x^12 + x^3 + x + 1
const CHUNK = 192;
const SYMBOLS = CHUNK / 2;

/** Multiplication in GF(2^16), shift-and-add with reduction at every step. */
function mul(a, b) {
  let r = 0;
  while (b) {
    if (b & 1) r ^= a;
    b >>>= 1;
    a <<= 1;
    if (a & 0x10000) a ^= POLY;
  }
  return r;
}
function inv(a) {
  // Brute force against the generator's own multiplication: independent of any
  // exponent identity.
  if (a === 0) throw new Error("zero has no inverse");
  for (let x = 1; x < 0x10000; x++) if (mul(a, x) === 1) return x;
  throw new Error(`${a} has no inverse: the polynomial is not irreducible`);
}
const invCache = new Map();
const invOf = a => {
  if (!invCache.has(a)) invCache.set(a, inv(a));
  return invCache.get(a);
};

/** Newton's divided differences through (xs, ys), evaluated at x by Horner's rule. */
function interpolate(xs, ys, x) {
  const k = xs.length;
  const coef = ys.slice();
  for (let level = 1; level < k; level++) {
    for (let i = k - 1; i >= level; i--) {
      coef[i] = mul(coef[i] ^ coef[i - 1], invOf(xs[i] ^ xs[i - level]));
    }
  }
  let acc = coef[k - 1];
  for (let i = k - 2; i >= 0; i--) acc = mul(acc, x ^ xs[i]) ^ coef[i];
  return acc;
}

const symbolsOf = chunk =>
  Array.from({ length: SYMBOLS }, (_, s) => (chunk[2 * s] << 8) | chunk[2 * s + 1]);
function chunkOf(symbols) {
  const out = new Uint8Array(CHUNK);
  symbols.forEach((v, s) => {
    out[2 * s] = v >> 8;
    out[2 * s + 1] = v & 0xff;
  });
  return out;
}

/** The chunk at x of the polynomial through the points (xs, chunks). */
function evaluate(xs, chunks, x) {
  const sym = chunks.map(symbolsOf);
  return chunkOf(
    Array.from({ length: SYMBOLS }, (_, s) =>
      interpolate(
        xs,
        sym.map(c => c[s]),
        x,
      ),
    ),
  );
}

function combinations(n, k) {
  const out = [];
  const pick = (start, acc) => {
    if (acc.length === k) return out.push(acc.slice());
    for (let i = start; i < n; i++) pick(i + 1, [...acc, i]);
  };
  pick(0, []);
  return out;
}

function erasure() {
  const mulSamples = [
    [0x8000, 0x0002],
    [0x1234, 0xabcd],
    [0xffff, 0xffff],
    [0x0001, 0xbeef],
    [0x0000, 0xbeef],
  ].map(([a, b]) => ({ a, b, product: mul(a, b) }));
  // x^15 * x = x^16 = x^12 + x^3 + x + 1: the field polynomial itself.
  if (mul(0x8000, 2) !== 0x100b) throw new Error("x^16 is not the field polynomial");

  const streams = [];
  for (const [name, k] of [
    ["KEY", 7],
    ["C1", 5],
    ["C2", 1],
  ]) {
    const data = det(`suite2-erasure-${name}`, k * CHUNK);
    const chunks = Array.from({ length: k }, (_, j) => data.subarray(j * CHUNK, (j + 1) * CHUNK));
    const xs = Array.from({ length: k }, (_, j) => j);
    const indices = [...Array.from({ length: k + 3 }, (_, i) => i), 65533, 65534, 65535];
    const codewords = indices.map(index => {
      const chunk = evaluate(xs, chunks, index);
      // Systematic: the first k are the data. A k = 1 stream is a repetition.
      if (index < k) assertEq(chunk, chunks[index], `${name} systematic ${index}`);
      if (k === 1) assertEq(chunk, chunks[0], `${name} repetition ${index}`);
      return { index, chunk: hex(chunk) };
    });
    // Every k-subset of the first k + 3 codewords, and subsets across the index
    // wrap (a sender's indices run 0, 1, 2, … and wrap at 65 536), in scrambled order.
    const first = codewords.slice(0, k + 3).map(c => c.index);
    const subsets = combinations(k + 3, k).map(s => s.map(i => first[i]));
    const across = [65535, 0, 65534, 1, 65533, 2, 3].slice(0, k);
    const decodes = [...subsets, across, across.slice().reverse()];
    for (const picked of decodes) {
      const ys = picked.map(i => unhex(codewords.find(c => c.index === i).chunk));
      for (let j = 0; j < k; j++) {
        assertEq(evaluate(picked, ys, j), chunks[j], `${name} decode ${picked} chunk ${j}`);
      }
    }
    streams.push({ name, k, data: hex(data), codewords, decodes });
  }

  const c1 = streams.find(s => s.name === "C1");
  const word = i => c1.codewords.find(c => c.index === i);
  const refusals = [
    { name: "a repeated index", k: 5, codewords: [1, 1, 2, 3, 4].map(word) },
    { name: "one codeword short", k: 5, codewords: [1, 2, 3, 4].map(word) },
    { name: "one codeword over", k: 5, codewords: [0, 1, 2, 3, 4, 5].map(word) },
    { name: "no stream has 0 data chunks", k: 0, codewords: [] },
    { name: "no stream has 8 data chunks", k: 8, codewords: [0, 1, 2, 3, 4, 5, 6, 7].map(word) },
    {
      name: "a chunk of 191 bytes",
      k: 5,
      codewords: [...[1, 2, 3, 4].map(word), { index: 6, chunk: word(6).chunk.slice(0, 382) }],
    },
  ];
  write("suite2-erasure.json", {
    _about:
      "V1: systematic Reed-Solomon over GF(2^16), polynomial x^16+x^12+x^3+x+1, 192-byte chunks of 96 big-endian u16 symbols. `decodes` lists index sets each of which decodes to `data`. Written by tests/scripts/suite2-vectors.mjs (Newton interpolation, independent of the crate's Lagrange).",
    polynomial: POLY,
    multiplication: mulSamples,
    streams,
    refusals,
  });
}

// --- V2: incremental ML-KEM-768 ----------------------------------

const EK_VECTOR = 1152;
const C1 = 960;

/** `ρ ∥ H(ek)` and `t̂` of a FIPS 203 `ek = t̂ ∥ ρ`. */
function split(ek) {
  const vector = ek.subarray(0, EK_VECTOR);
  const rho = ek.subarray(EK_VECTOR);
  return { header: cat(rho, sha3(ek)), vector };
}

/** A key's whole exchange under `m`, from noble: the vector row. */
function exchangeRow(name, seed, m) {
  const kp = ml_kem768.keygen(seed);
  const e = ml_kem768.encapsulate(kp.publicKey, m);
  const { header, vector } = split(kp.publicKey);
  assertEq(ml_kem768.decapsulate(e.cipherText, kp.secretKey), e.sharedSecret, `${name}: decaps`);
  // Implicit rejection: one flipped byte of c1, or of c2, decapsulates to another value.
  const reject = at => {
    const ct = e.cipherText.slice();
    ct[at] ^= 0x01;
    const k = ml_kem768.decapsulate(ct, kp.secretKey);
    if (hex(k) === hex(e.sharedSecret)) throw new Error(`${name}: a flipped byte kept K`);
    return { ct, k };
  };
  const r1 = reject(0);
  const r2 = reject(C1);
  return {
    name,
    seed: hex(seed),
    m: hex(m),
    header: hex(header),
    vector: hex(vector),
    c1: hex(e.cipherText.subarray(0, C1)),
    c2: hex(e.cipherText.subarray(C1)),
    shared_secret: hex(e.sharedSecret),
    c1_flipped_at_0: hex(r1.ct.subarray(0, C1)),
    implicit_rejection_c1: hex(r1.k),
    c2_flipped_at_0: hex(r2.ct.subarray(C1)),
    implicit_rejection_c2: hex(r2.k),
  };
}

/** `t̂` with 12-bit coefficient `i` set to `value` (FIPS 203 ByteEncode₁₂, little-endian). */
function withCoefficient(vector, i, value) {
  const v = vector.slice();
  const at = Math.floor(i / 2) * 3;
  if (i % 2 === 0) {
    v[at] = value & 0xff;
    v[at + 1] = (v[at + 1] & 0xf0) | (value >> 8);
  } else {
    v[at + 1] = (v[at + 1] & 0x0f) | ((value & 0x0f) << 4);
    v[at + 2] = value >> 4;
  }
  return v;
}

function mlkemIncremental() {
  const core = JSON.parse(readFileSync(join(VECTORS, "crypto-core.json"), "utf8")).mlkem768;
  const cases = [];
  for (const kat of core.acvp_keygen) {
    const seed = unhex(kat.seed);
    assertEq(ml_kem768.keygen(seed).publicKey, unhex(kat.ek), `${kat.name}: noble ek`);
    cases.push(
      exchangeRow(
        `${kat.name} (FIPS 203 keyGen seed d || z)`,
        seed,
        det(`suite2-mlkem-m-${kat.name}`, 32),
      ),
    );
  }
  for (let i = 0; i < 24; i++) {
    cases.push(
      exchangeRow(
        `fixed seed ${i}`,
        det(`suite2-mlkem-seed-${i}`, 64),
        det(`suite2-mlkem-m-${i}`, 32),
      ),
    );
  }
  // The ACVP encapsulation cases: (ek, m) -> (c, K) from NIST, which noble matches.
  const acvp = core.acvp_encapsulation.map(t => {
    const ek = unhex(t.ek);
    const e = ml_kem768.encapsulate(ek, unhex(t.m));
    assertEq(e.cipherText, unhex(t.c), `${t.name}: noble c`);
    const { header, vector } = split(ek);
    return {
      name: t.name,
      header: hex(header),
      vector: hex(vector),
      m: t.m,
      c1: t.c.slice(0, 2 * C1),
      c2: t.c.slice(2 * C1),
      shared_secret: t.k,
    };
  });

  const base = cases[0];
  const vector = unhex(base.vector);
  const header = unhex(base.header);
  const rho = header.subarray(0, 32);
  const m = unhex(base.m);
  /** A key named honestly (its header hashes the edited vector), and noble's verdict on it. */
  const honest = (v, what) => {
    const ek = cat(v, rho);
    let e = null;
    try {
      e = ml_kem768.encapsulate(ek, m);
    } catch {
      e = null;
    }
    return { ek, header: cat(rho, sha3(ek)), e, what };
  };

  // FIPS 203's modulus check at its boundary: q - 1 is a coefficient, q is not.
  const atQminus1 = honest(withCoefficient(vector, 0, 3328), "first coefficient 3328 = q - 1");
  if (!atQminus1.e) throw new Error("noble refused a key whose coefficient is q - 1");
  const accepted = [
    {
      name: "a key whose first coefficient is 3328 = q - 1",
      header: hex(atQminus1.header),
      vector: hex(atQminus1.ek.subarray(0, EK_VECTOR)),
      m: base.m,
      c1: hex(atQminus1.e.cipherText.subarray(0, C1)),
      c2: hex(atQminus1.e.cipherText.subarray(C1)),
      shared_secret: hex(atQminus1.e.sharedSecret),
    },
  ];
  const invalid = [
    honest(withCoefficient(vector, 0, 3329), "first coefficient 3329 = q"),
    honest(withCoefficient(vector, 0, 4095), "first coefficient 4095"),
    honest(withCoefficient(vector, 767, 3329), "last coefficient 3329 = q"),
  ];
  for (const k of invalid) {
    if (k.e) throw new Error(`noble encapsulated to a key with ${k.what}`);
  }
  const mismatched = vector.slice();
  mismatched[0] ^= 0x01;
  const flippedRho = header.slice();
  flippedRho[0] ^= 0x01;
  const refusals = [
    {
      name: "a vector the header's H(ek) does not name",
      header: base.header,
      vector: hex(mismatched),
      m: base.m,
      c1: base.c1,
      error: "PqEkMismatch",
    },
    {
      name: "a flipped rho, H(ek) unchanged",
      header: hex(flippedRho),
      vector: base.vector,
      m: base.m,
      c1: base.c1,
      error: "PqEkMismatch",
    },
    ...invalid.map(k => ({
      name: `a key named honestly with its ${k.what}`,
      header: hex(k.header),
      vector: hex(k.ek.subarray(0, EK_VECTOR)),
      m: base.m,
      c1: base.c1,
      error: "PqEkInvalid",
    })),
    {
      name: "a c1 made to another key's header",
      header: base.header,
      vector: base.vector,
      m: base.m,
      c1: cases[1].c1,
      error: "PqC1Mismatch",
    },
    {
      name: "an all-zero m",
      header: base.header,
      vector: base.vector,
      m: "00".repeat(32),
      c1: base.c1,
      error: "InvalidInput",
    },
  ];
  write("suite2-mlkem-incremental.json", {
    _about:
      "V2: (rho, H(ek), m) -> c1 and (t-hat, m, c1) -> (c2, K) equal ML-KEM.Encaps_internal(ek, m); c1 || c2 decapsulates to K under the seed; a flipped c1 or c2 byte decapsulates to the implicit-rejection value. The second half refuses, in order: a vector H(ek) does not name or a flipped rho (PqEkMismatch), a key FIPS 203's check refuses (PqEkInvalid: q at the first or last coefficient; q - 1 is accepted), a c1 this header and m do not make (PqC1Mismatch), an all-zero m. Fixed against @noble/post-quantum, an independent implementation. header = rho || SHA3-256(ek), vector = t-hat, ek = t-hat || rho.",
    noble_post_quantum: NOBLE_VERSION,
    cases,
    acvp_encapsulation: acvp,
    accepted,
    refusals,
  });
  return cases[0];
}

// --- V3: the epoch secret, bound and confirmed --------------------

const LABEL_TRANSCRIPT = "anchat-pq-epoch-transcript-v1";
const LABEL_SECRET = "anchat-pq-epoch-v1";
const LABEL_MAC = "anchat-pq-epoch-mac-v1";
const ZERO32 = new Uint8Array(32);

function epochOf(i) {
  const h = sha256(
    cat(ascii(LABEL_TRANSCRIPT), i.session_id, u32be(i.epoch), i.rho, i.ek_hash, i.c1, i.c2),
  );
  const s = hkdf(i.k, ZERO32, cat(ascii(LABEL_SECRET), h), 32);
  const mac = hmac(hkdf(i.k, ZERO32, ascii(LABEL_MAC), 32), h);
  return { transcript_hash: h, epoch_secret: s, mac };
}

function epoch(exchange) {
  const header = unhex(exchange.header);
  const base = {
    k: unhex(exchange.shared_secret),
    session_id: det("suite2-epoch-session-id", 8),
    epoch: 3,
    rho: header.subarray(0, 32),
    ek_hash: header.subarray(32),
    c1: unhex(exchange.c1),
    c2: unhex(exchange.c2),
  };
  const row = (name, input) => {
    const out = epochOf(input);
    return {
      name,
      k: hex(input.k),
      session_id: hex(input.session_id),
      epoch: input.epoch,
      rho: hex(input.rho),
      ek_hash: hex(input.ek_hash),
      c1: hex(input.c1),
      c2: hex(input.c2),
      transcript_hash: hex(out.transcript_hash),
      epoch_secret: hex(out.epoch_secret),
      mac: hex(out.mac),
    };
  };
  const flip = b => {
    const c = b.slice();
    c[c.length - 1] ^= 0x80;
    return c;
  };
  const variants = [
    ["K", { k: flip(base.k) }],
    ["session_id", { session_id: flip(base.session_id) }],
    ["epoch", { epoch: base.epoch + 1 }],
    ["rho", { rho: flip(base.rho) }],
    ["ek_hash", { ek_hash: flip(base.ek_hash) }],
    ["c1", { c1: flip(base.c1) }],
    ["c2", { c2: flip(base.c2) }],
  ].map(([changed, edit]) => ({
    changed,
    ...row(`${changed} changed alone`, { ...base, ...edit }),
  }));
  const baseRow = row("the exchange of V2's first case, session epoch 3", base);
  write("suite2-epoch.json", {
    _about:
      "V3: H_e = SHA-256(label || session_id(8) || u32be(e) || rho || H(ek) || c1 || c2); s_e = HKDF-SHA256(ikm K, salt 0^32, info label || H_e, 32); mac_e = HMAC-SHA256(HKDF-SHA256(K, 0^32, label, 32), H_e). Each variant changes one input of `base`: a transcript input changes all three; K changes s_e and mac_e (H_e is not a function of K).",
    labels: { transcript: LABEL_TRANSCRIPT, secret: LABEL_SECRET, mac: LABEL_MAC },
    base: baseRow,
    variants,
  });
  return unhex(baseRow.epoch_secret);
}

// --- V4: the suite-2 root turn -----------------------------------

const LABEL_ROOT_S2 = "anchat-root-ratchet-s2-v1";
const LABEL_ROOT_S1 = "anchat-root-ratchet-v2";

function rootTurn(rk, dh, mixEpoch, x) {
  const out = hkdf(cat(lp(dh), lp(x)), rk, cat(ascii(LABEL_ROOT_S2), u32be(mixEpoch)), 96);
  return {
    root_key: hex(out.subarray(0, 32)),
    chain_key: hex(out.subarray(32, 64)),
    next_header_key: hex(out.subarray(64)),
  };
}
function suite1Turn(rk, dh, kemSs) {
  const out = hkdf(cat(lp(dh), lp(kemSs)), rk, ascii(LABEL_ROOT_S1), 96);
  return {
    root_key: hex(out.subarray(0, 32)),
    chain_key: hex(out.subarray(32, 64)),
    next_header_key: hex(out.subarray(64)),
  };
}

function root(epochSecret) {
  const rk = det("suite2-root-rk", 32);
  const dh = det("suite2-root-dh", 32);
  const cases = [
    { name: "nothing mixed: mix_epoch 0, x the zero block", mix_epoch: 0, x: ZERO32 },
    { name: "epoch 3 mixed: x = s_3 of V3", mix_epoch: 3, x: epochSecret },
    {
      name: "the same secret named as epoch 4: the epoch is in info",
      mix_epoch: 4,
      x: epochSecret,
    },
  ].map(c => ({
    name: c.name,
    root_key_in: hex(rk),
    dh_out: hex(dh),
    mix_epoch: c.mix_epoch,
    x: hex(c.x),
    out: rootTurn(rk, dh, c.mix_epoch, c.x),
    // Suite 1's label and layout over the same bytes (x as its KEM secret).
    suite1_out: suite1Turn(rk, dh, c.x),
  }));
  const outs = cases.map(c => c.out.root_key);
  if (new Set(outs).size !== outs.length) throw new Error("two suite-2 root turns gave one root");
  for (const c of cases) {
    if (c.out.root_key === c.suite1_out.root_key) throw new Error(`${c.name}: suite 1's root`);
  }
  write("suite2-root.json", {
    _about:
      "V4: RK', CK, NHK = HKDF-SHA256(ikm LP(dh_out) || LP(x), salt RK, info 'anchat-root-ratchet-s2-v1' || u32be(mix_epoch), 96), x = s_mix_epoch or 0^32. suite1_out is suite 1's turn (label 'anchat-root-ratchet-v2', no epoch) on the same bytes: other keys.",
    labels: { suite2: LABEL_ROOT_S2, suite1: LABEL_ROOT_S1 },
    cases,
  });
}

erasure();
const exchange = mlkemIncremental();
root(epoch(exchange));
