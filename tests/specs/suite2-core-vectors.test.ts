/**
 * Suite 2's core primitives through the facade the app calls: V1 to V4.
 *
 * The files are written by `tests/scripts/suite2-vectors.mjs` from implementations
 * other than the crate (an independent Reed-Solomon, `@noble/post-quantum`,
 * OpenSSL); `cargo test` reads the same files against the crate directly
 * (`native/crypto-core/tests/suite2_vectors.rs`), so each vector is checked through
 * both doors.
 *
 * - V1 the erasure code: `rsEncode` / `rsDecode`;
 * - V2 the braid's incremental ML-KEM-768: `mlkem768SplitKeyFromSeed`,
 *   `mlkem768Encapsulate1`, `mlkem768Encapsulate2`, and decapsulation with the seed.
 *   Fixed against `@noble/post-quantum`, and checked against it LIVE
 *   here for fresh seeds while it is still in the tree;
 * - V3 the epoch secret and V4 the suite-2 root turn, through the
 *   production functions (`pqBraid.deriveEpoch`, `ratchetRoot.deriveRootSuite2`).
 *   Their expected values are OpenSSL's, from the generator.
 *
 * RULE FOR THIS FILE: every assertion traces to a stated rule of the braid or to a vector, and each
 * MUTATION line names what its removal breaks.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

import * as core from "@/data/crypto/core";
import { deriveEpoch } from "@/data/crypto/v2/pqBraid";
import { deriveRoot, deriveRootSuite2 } from "@/data/crypto/v2/ratchetRoot";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

beforeAll(() => runRngHealthCheck());

type Row = Record<string, any>;
const file = (name: string): Row =>
  JSON.parse(readFileSync(resolve(__dirname, "../vectors", name), "utf8")) as Row;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const cat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const ascii = (s: string) => new TextEncoder().encode(s);
const u32be = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const lp = (x: Uint8Array) => cat(new Uint8Array([x.length >> 8, x.length & 0xff]), x);

describe("V1: the erasure code over GF(2^16)", () => {
  const v1 = file("suite2-erasure.json");
  const codeword = (c: Row): core.RsCodeword => ({ index: c.index, chunk: unhex(c.chunk) });

  it("names the field polynomial x^16 + x^12 + x^3 + x + 1", () => {
    expect(v1.polynomial).toBe(0x1100b);
  });

  it.each(v1.streams as Row[])("$name: every codeword, systematic for the first k", s => {
    const data = unhex(s.data);
    for (const c of s.codewords as Row[]) {
      // MUTATION: another polynomial, another symbol order, or the index read as an
      // integer instead of a field element — every non-systematic codeword moves.
      expect(hex(core.rsEncode(data, c.index))).toBe(c.chunk);
      if (c.index < s.k) expect(c.chunk).toBe(s.data.slice(c.index * 384, (c.index + 1) * 384));
    }
  });

  it.each(v1.streams as Row[])(
    "$name: any k distinct codewords decode, in any order, across the index wrap",
    s => {
      const words = s.codewords as Row[];
      for (const set of s.decodes as number[][]) {
        const picked = set.map(i => codeword(words.find(c => c.index === i)!));
        expect(hex(core.rsDecode(s.k, picked))).toBe(s.data);
      }
    },
  );

  it("a k = 1 stream is a repetition: every codeword is the data", () => {
    const c2 = (v1.streams as Row[]).find(s => s.k === 1)!;
    for (const c of c2.codewords as Row[]) expect(c.chunk).toBe(c2.data);
  });

  it.each(v1.refusals as Row[])("refuses $name", r => {
    // MUTATION: a repeated index, a short set or a 191-byte chunk accepted — the
    // decode divides by zero or reads past the chunk.
    // A k or a chunk length the facade can judge alone is refused there; a
    // repeated index or a count that is not k reaches the core and is refused there.
    const facade = r.k < 1 || r.k > 7 || (r.codewords as Row[]).some(c => c.chunk.length !== 384);
    expect(() => core.rsDecode(r.k, (r.codewords as Row[]).map(codeword))).toThrow(
      facade ? core.ErasureInputError : core.CryptoCoreError,
    );
  });
});

describe("V1 at the facade: what the bindings would wrap is refused by name", () => {
  const data = new Uint8Array(5 * 192);
  const word = (index: number): core.RsCodeword => ({ index, chunk: new Uint8Array(192) });

  it("an index outside 0 … 65535 or not an integer", () => {
    // MUTATION: the facade not checking — the bindings cast 65536 to 0, and a
    // counter left unwrapped names data chunk 0 with no error.
    for (const index of [65536, -1, 1.5, Number.NaN]) {
      expect(() => core.rsEncode(data, index)).toThrow(core.ErasureInputError);
      expect(() => core.rsDecode(5, [word(index), word(1), word(2), word(3), word(4)])).toThrow(
        core.ErasureInputError,
      );
    }
    expect(core.rsEncode(data, 65535)).toHaveLength(192);
  });

  it("a k outside 1 … 7, a chunk not 192 bytes, a stream not whole chunks", () => {
    for (const k of [0, 8, 2.5, 2 ** 32 + 5]) {
      expect(() => core.rsDecode(k, [])).toThrow(core.ErasureInputError);
    }
    expect(() => core.rsDecode(1, [{ index: 0, chunk: new Uint8Array(191) }])).toThrow(
      core.ErasureInputError,
    );
    for (const n of [0, 191, 8 * 192]) {
      expect(() => core.rsEncode(new Uint8Array(n), 0)).toThrow(core.ErasureInputError);
    }
  });
});

describe("V2: the braid's incremental ML-KEM-768", () => {
  const v2 = file("suite2-mlkem-incremental.json");

  /** Both halves under the row's m, held to the row. */
  function halves(c: Row) {
    const c1 = core.mlkem768Encapsulate1Derand(unhex(c.header), unhex(c.m));
    expect(hex(c1)).toBe(c.c1);
    const second = core.mlkem768Encapsulate2(unhex(c.header), unhex(c.vector), unhex(c.m), c1);
    expect(hex(second.c2)).toBe(c.c2);
    expect(hex(second.sharedSecret)).toBe(c.shared_secret);
    return { c1, ...second };
  }

  it("is fixed against @noble/post-quantum, on the KAT seeds and 24 fixed seeds", () => {
    expect(v2.noble_post_quantum).toMatch(/^0\.6\./);
    expect((v2.cases as Row[]).length).toBeGreaterThanOrEqual(27);
  });

  it.each(v2.cases as Row[])("$name: the halves are one Encaps_internal(ek, m)", c => {
    const seed = unhex(c.seed);
    const key = core.mlkem768SplitKeyFromSeed(seed);
    expect(hex(key.header)).toBe(c.header);
    expect(hex(key.vector)).toBe(c.vector);
    const { c1, c2 } = halves(c);
    // c1 ∥ c2 is the FIPS 203 ciphertext: the key owner decapsulates it with its seed.
    expect(hex(core.mlkem768DecapsulateParts(c1, c2, seed))).toBe(c.shared_secret);
    expect(hex(core.mlkem768DecapsulateWithSeed(cat(c1, c2), seed))).toBe(c.shared_secret);
    // Implicit rejection: a flipped byte of c1 or of c2 is another K, never an error
    // — which is why the epoch carries mac_e.
    const r1 = core.mlkem768DecapsulateParts(unhex(c.c1_flipped_at_0), c2, seed);
    const r2 = core.mlkem768DecapsulateParts(c1, unhex(c.c2_flipped_at_0), seed);
    expect([hex(r1), hex(r2)]).toEqual([c.implicit_rejection_c1, c.implicit_rejection_c2]);
    expect(hex(r1)).not.toBe(c.shared_secret);
    expect(hex(r2)).not.toBe(c.shared_secret);
  });

  it.each([...(v2.acvp_encapsulation as Row[]), ...(v2.accepted as Row[])])(
    "$name: the halves are the expected ciphertext",
    c => {
      halves(c);
    },
  );

  it.each(v2.refusals as Row[])("refuses $name, by name", r => {
    const errors: Record<string, new (...a: any[]) => Error> = {
      PqEkMismatch: core.PqEkMismatchError,
      PqEkInvalid: core.PqEkInvalidError,
      PqC1Mismatch: core.PqC1MismatchError,
      InvalidInput: core.CryptoCoreError,
    };
    // MUTATION: a check dropped or two folded — c2 and K for a key nobody announced,
    // a key no keygen makes, an exchange other than the c1 sent, or an m that makes K
    // computable from H(ek); and the braid could not tell which.
    expect(() =>
      core.mlkem768Encapsulate2(unhex(r.header), unhex(r.vector), unhex(r.m), unhex(r.c1)),
    ).toThrow(errors[r.error]);
  });

  it("draws m in the core, behind the gate, and gives K only with c2", () => {
    const c = (v2.cases as Row[])[0];
    const first = core.mlkem768Encapsulate1(unhex(c.header));
    // MUTATION: K returned by the first half — a secret out before the whole key is checked.
    expect(Object.keys(first).sort()).toEqual(["c1", "m"]);
    expect(first.m).toHaveLength(32);
    expect(hex(core.mlkem768Encapsulate1Derand(unhex(c.header), first.m))).toBe(hex(first.c1));
    const again = core.mlkem768Encapsulate1(unhex(c.header));
    expect(hex(again.m)).not.toBe(hex(first.m));
    const second = core.mlkem768Encapsulate2(unhex(c.header), unhex(c.vector), first.m, first.c1);
    expect(hex(core.mlkem768DecapsulateParts(first.c1, second.c2, unhex(c.seed)))).toBe(
      hex(second.sharedSecret),
    );
    expect(() => core.mlkem768Encapsulate1Derand(unhex(c.header), new Uint8Array(32))).toThrow(
      core.CryptoCoreError,
    );
  });

  it("equals @noble/post-quantum LIVE for fresh seeds and fresh m (until part B)", () => {
    for (let i = 0; i < 8; i++) {
      const seed = core.randomBytes(64);
      const kp = ml_kem768.keygen(seed);
      const key = core.mlkem768SplitKeyFromSeed(seed);
      // ek = t̂ ∥ ρ; the header is ρ ∥ SHA3-256(ek).
      expect(hex(cat(key.vector, key.header.subarray(0, 32)))).toBe(hex(kp.publicKey));
      expect(hex(key.header.subarray(32))).toBe(
        createHash("sha3-256").update(kp.publicKey).digest("hex"),
      );
      const first = core.mlkem768Encapsulate1(key.header);
      const whole = ml_kem768.encapsulate(kp.publicKey, first.m);
      const second = core.mlkem768Encapsulate2(key.header, key.vector, first.m, first.c1);
      expect(hex(cat(first.c1, second.c2))).toBe(hex(whole.cipherText));
      expect(hex(second.sharedSecret)).toBe(hex(whole.sharedSecret));
    }
  });
});

describe("V3 and V4 name the design's labels", () => {
  it("a regenerated file cannot move a label unseen", () => {
    // V3 and V4 below call the production derivations; the labels are held here
    // literally too, so a regenerated file cannot move one unseen.
    expect(file("suite2-epoch.json").labels).toEqual({
      transcript: "anchat-pq-epoch-transcript-v1",
      secret: "anchat-pq-epoch-v1",
      mac: "anchat-pq-epoch-mac-v1",
    });
    expect(file("suite2-root.json").labels).toEqual({
      suite2: "anchat-root-ratchet-s2-v1",
      suite1: "anchat-root-ratchet-v2",
    });
  });
});

describe("V3: the epoch secret, bound and confirmed, through pqBraid.deriveEpoch", () => {
  const v3 = file("suite2-epoch.json");

  /** The production derivation, not a copy rebuilt here. */
  function epochOf(v: Row) {
    const d = deriveEpoch(
      {
        sessionId: unhex(v.session_id),
        epoch: v.epoch,
        rho: unhex(v.rho),
        ekHash: unhex(v.ek_hash),
        c1: unhex(v.c1),
        c2: unhex(v.c2),
      },
      unhex(v.k),
    );
    return { h: hex(d.transcriptHash), s: hex(d.secret), mac: hex(d.mac) };
  }

  it("derives H_e, s_e and mac_e from K and the exchange", () => {
    // MUTATION: a label, an input or its order changed in pqBraid.ts — every value moves.
    expect(epochOf(v3.base)).toEqual({
      h: v3.base.transcript_hash,
      s: v3.base.epoch_secret,
      mac: v3.base.mac,
    });
  });

  it.each(v3.variants as Row[])("$name: a different secret and a different confirmation", v => {
    const got = epochOf(v);
    expect(got).toEqual({ h: v.transcript_hash, s: v.epoch_secret, mac: v.mac });
    // MUTATION: an input left out of H_e (the session, the epoch, c1, c2 …) — an
    // exchange replayed into another session or epoch is the same secret.
    expect(got.s).not.toBe(v3.base.epoch_secret);
    expect(got.mac).not.toBe(v3.base.mac);
    // H_e is a function of the exchange, never of K.
    expect(got.h === v3.base.transcript_hash).toBe(v.changed === "K");
  });
});

describe("V4: the suite-2 root turn, through ratchetRoot.deriveRootSuite2", () => {
  const v4 = file("suite2-root.json");

  it.each(v4.cases as Row[])("$name", c => {
    const out = deriveRootSuite2(unhex(c.root_key_in), unhex(c.dh_out), c.mix_epoch, unhex(c.x));
    // MUTATION: the layout, the label or the epoch in info changed in ratchetRoot.ts.
    expect({
      root_key: hex(out.rootKey),
      chain_key: hex(out.chainKey),
      next_header_key: hex(out.nextHeaderKey),
    }).toEqual(c.out);
    if (c.mix_epoch === 0) expect(c.x).toBe("00".repeat(32));
    // Suite 1's root turn (the production one) over the same bytes is another derivation.
    // MUTATION: suite 2 under suite 1's label — two meanings for one derivation.
    const s1 = deriveRoot(unhex(c.root_key_in), unhex(c.dh_out), unhex(c.x));
    expect(hex(s1.rootKey)).toBe(c.suite1_out.root_key);
    expect(hex(s1.rootKey)).not.toBe(hex(out.rootKey));
  });

  it("names the epoch in info: the same secret as two epochs is two roots", () => {
    const [, three, four] = v4.cases as Row[];
    expect(three.x).toBe(four.x);
    // MUTATION: the epoch left out of info — "epoch 3" and "epoch 4" read alike.
    expect(three.out.root_key).not.toBe(four.out.root_key);
  });
});
