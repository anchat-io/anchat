/**
 * The group log's primitives through the bindings the app calls, against the
 * vectors the Rust core writes (`native/crypto-core/tests/glog_vectors.rs`):
 *
 *   tests/vectors/glog-seal.json    sealToKey / openWithKey
 *   tests/vectors/glog-blind.json   Ed25519 blinding on Tor rend-spec-v3 A.2, the token
 *   tests/vectors/glog-derive.json  the member, owner, index and rejoin keys
 *
 * Each vector is checked twice here: through `@/data/crypto/core` (the Rust crate,
 * built as the Node addon), and by an implementation OUTSIDE the crate (@noble's
 * curves, hashes and ML-KEM, tweetnacl's secretbox), which recomputes the seal, the
 * blinded key and the A.2 signature from their definitions. Tor's ten are copied
 * from little-t-tor `src/test/ed25519_vectors.inc`.
 *
 * The files are regenerated only on purpose:
 *   cd native/crypto-core && GLOG_WRITE_VECTORS=1 cargo test --test glog_vectors
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import nacl from "tweetnacl";

import * as core from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  MissingSuiteError,
  SuiteScopeError,
  UnsupportedSuiteError,
} from "@/data/crypto/v2/cipherSuite";

type Row = Record<string, any>;
const load = (name: string): Row =>
  JSON.parse(readFileSync(resolve(__dirname, "../vectors", name), "utf8")) as Row;

const seal = load("glog-seal.json");
const blind = load("glog-blind.json");
const derive = load("glog-derive.json");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const utf8 = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
/** `canonicalBytes`, written again so the check does not lean on the app's copy. */
const canon = (...fields: Uint8Array[]) =>
  concat(
    ...fields.flatMap(f => {
      const head = new Uint8Array(4);
      new DataView(head.buffer).setUint32(0, f.length);
      return [head, f];
    }),
  );
const n = ed25519.CURVE.n;
const leInt = (b: Uint8Array) => BigInt("0x" + hex(Uint8Array.from(b).reverse()) || "0");
const leBytes = (x: bigint) => unhex(x.toString(16).padStart(64, "0")).slice().reverse();
const mod = (x: bigint) => ((x % n) + n) % n;
const clamp = (h: Uint8Array) => {
  const c = Uint8Array.from(h);
  c[0] &= 248;
  c[31] &= 63;
  c[31] |= 64;
  return c;
};

beforeAll(() => {
  runRngHealthCheck();
});

describe("glog-derive.json: the key derivations", () => {
  const hybridOf = (root: Uint8Array, info: Uint8Array) => {
    const okm = hkdf(sha256, root, undefined, info, 96);
    return {
      x25519Secret: hex(okm.slice(0, 32)),
      x25519Public: hex(x25519.getPublicKey(okm.slice(0, 32))),
      mlkemSeed: hex(okm.slice(32)),
      mlkemPublic: hex(ml_kem768.keygen(okm.slice(32)).publicKey),
    };
  };
  const hybridRow = (k: core.GlogHybridKey) => ({
    x25519Secret: hex(k.x25519Secret),
    x25519Public: hex(k.x25519Public),
    mlkemSeed: hex(k.mlkemSeed),
    mlkemPublic: hex(k.mlkemPublic),
  });
  const fileHybrid = (r: Row) => ({
    x25519Secret: r.x25519_secret,
    x25519Public: r.x25519_public,
    mlkemSeed: r.mlkem_seed,
    mlkemPublic: r.mlkem_public,
  });
  const signingOf = (root: Uint8Array, info: Uint8Array) => {
    const seed = hkdf(sha256, root, undefined, info, 32);
    return { seed: hex(seed), public: hex(ed25519.getPublicKey(seed)) };
  };
  const signingRow = (k: core.GlogSigningKey) => ({ seed: hex(k.seed), public: hex(k.public) });

  it.each(derive.member as Row[])("member keys of $member_secret", row => {
    const ms = unhex(row.member_secret);
    const k = core.glogMemberKeys(ms);
    expect(hybridRow(k.wrapKem)).toEqual(fileHybrid(row.wrap_kem));
    expect(hybridOf(ms, utf8(derive.labels.ms_wrap))).toEqual(fileHybrid(row.wrap_kem));
    expect({ secret: hex(k.boxX.secret), public: hex(k.boxX.public) }).toEqual(row.box_x);
    const box = hkdf(sha256, ms, undefined, utf8(derive.labels.ms_box), 32);
    expect(hex(x25519.getPublicKey(box))).toBe(row.box_x.public);
    expect(signingRow(k.tokenBase)).toEqual(row.token_base);
    expect(signingOf(ms, utf8(derive.labels.ms_token))).toEqual(row.token_base);
  });

  it.each(derive.owner as Row[])("owner keys of log $log_id", row => {
    const r = unhex(row.recovery_seed);
    const logId = unhex(row.log_id);
    const k = core.glogOwnerKeys(r, logId);
    expect(signingRow(k.ownerSign)).toEqual(row.owner_sign);
    expect(hybridRow(k.ownerKem)).toEqual(fileHybrid(row.owner_kem));
    expect(signingOf(r, concat(utf8(derive.labels.owner_sign), logId))).toEqual(row.owner_sign);
    expect(hybridOf(r, concat(utf8(derive.labels.owner_kem), logId))).toEqual(
      fileHybrid(row.owner_kem),
    );
  });

  it.each(derive.recovery as Row[])("index and rejoin keys of $recovery_seed", row => {
    const r = unhex(row.recovery_seed);
    const k = core.glogRecoveryKeys(r);
    expect(hybridRow(k.indexKem)).toEqual(fileHybrid(row.index_kem));
    expect(signingRow(k.indexSign)).toEqual(row.index_sign);
    expect(hybridRow(k.rejoinKem)).toEqual(fileHybrid(row.rejoin_kem));
    expect(hybridOf(r, utf8(derive.labels.index_kem))).toEqual(fileHybrid(row.index_kem));
    expect(signingOf(r, utf8(derive.labels.index_sign))).toEqual(row.index_sign);
    expect(hybridOf(r, utf8(derive.labels.rejoin_kem))).toEqual(fileHybrid(row.rejoin_kem));
  });

  it("refuses a root of the wrong length by name", () => {
    expect(() => core.glogMemberKeys(new Uint8Array(31))).toThrow(core.CryptoCoreError);
    expect(() => core.glogOwnerKeys(new Uint8Array(32), new Uint8Array(16))).toThrow(
      /log_id must be 32 bytes, got 16/,
    );
  });
});

describe("glog-seal.json: sealToKey / openWithKey", () => {
  const C = seal.constants;
  const recipients = seal.recipients as Record<string, Row>;
  const recipientOf = (name: string): core.SealRecipient => {
    const r = recipients[name];
    return r.mlkem_public
      ? {
          form: "hybrid",
          x25519Public: unhex(r.x25519_public),
          mlkemPublic: unhex(r.mlkem_public),
        }
      : { form: "x25519", x25519Public: unhex(r.x25519_public) };
  };
  const keyOf = (name: string): core.SealOpenKey => {
    const r = recipients[name];
    return r.mlkem_seed
      ? { form: "hybrid", x25519Secret: unhex(r.x25519_secret), mlkemSeed: unhex(r.mlkem_seed) }
      : { form: "x25519", x25519Secret: unhex(r.x25519_secret) };
  };
  const caseOf = (name: string): Row => (seal.cases as Row[]).find(c => c.name === name)!;

  it("states the layout the app's constants state", () => {
    expect(C.suite).toBe(1);
    expect(C.header_bytes_hybrid).toBe(core.SEAL_HEADER_BYTES_HYBRID);
    expect(C.header_bytes_x25519).toBe(core.SEAL_HEADER_BYTES_X25519);
    expect(core.sealToKeyCapacity("hybrid", 1344)).toBe(
      1344 - C.header_bytes_hybrid - C.tag_bytes - C.length_prefix_bytes,
    );
    expect(core.sealToKeyCapacity("x25519", 512)).toBe(
      512 - C.header_bytes_x25519 - C.tag_bytes - C.length_prefix_bytes,
    );
  });

  it.each(seal.cases as Row[])("$name: the core seals the vector and opens it", c => {
    const sealed = core.sealToKey({
      label: unhex(c.label),
      context: unhex(c.context),
      recipient: recipientOf(c.recipient),
      plaintext: unhex(c.plaintext),
      classBytes: c.class_bytes,
      seed: unhex(c.seed),
    });
    expect(hex(sealed)).toBe(c.sealed);
    expect(sealed.length).toBe(c.class_bytes);
    const opened = core.openWithKey({
      label: unhex(c.label),
      context: unhex(c.context),
      key: keyOf(c.recipient),
      sealed,
    });
    expect(opened).toEqual({ mine: true, plaintext: unhex(c.plaintext) });
  });

  it.each(seal.cases as Row[])("$name: @noble and tweetnacl make the same seal", c => {
    const r = recipients[c.recipient];
    const label = unhex(c.label);
    const context = unhex(c.context);
    const plaintext = unhex(c.plaintext);
    const derand = (outLabel: string) =>
      hkdf(
        sha256,
        unhex(c.seed),
        undefined,
        canon(utf8(outLabel), label, context, utf8(String(c.class_bytes)), sha256(plaintext)),
        32,
      );
    const eph = derand(C.derand_label_x25519);
    expect(hex(eph)).toBe(c.eph_x25519_secret);
    const ephPub = x25519.getPublicKey(eph);
    const xSs = x25519.getSharedSecret(eph, unhex(r.x25519_public));
    expect(hex(xSs)).toBe(c.x25519_shared);
    let info: Uint8Array;
    let ikm: Uint8Array;
    let header: Uint8Array;
    if (c.form === "hybrid") {
      const m = derand(C.derand_label_mlkem);
      expect(hex(m)).toBe(c.mlkem_m);
      const enc = ml_kem768.encapsulate(unhex(r.mlkem_public), m);
      expect(hex(enc.cipherText)).toBe(c.mlkem_ciphertext);
      expect(hex(enc.sharedSecret)).toBe(c.mlkem_shared);
      // The recipient's side: decapsulation from the seed gives the same secret.
      const sk = ml_kem768.keygen(unhex(r.mlkem_seed)).secretKey;
      expect(hex(ml_kem768.decapsulate(enc.cipherText, sk))).toBe(c.mlkem_shared);
      info = canon(
        label,
        context,
        utf8("1"),
        ephPub,
        enc.cipherText,
        unhex(r.x25519_public),
        unhex(r.mlkem_public),
      );
      ikm = canon(xSs, enc.sharedSecret);
      header = concat(Uint8Array.of(1), ephPub, enc.cipherText);
    } else {
      info = canon(label, context, utf8("1"), ephPub, unhex(r.x25519_public));
      ikm = canon(xSs);
      header = concat(Uint8Array.of(1), ephPub);
    }
    expect(hex(info)).toBe(c.kdf_info);
    const key = hkdf(sha256, ikm, undefined, info, 32);
    expect(hex(key)).toBe(c.key);
    const capacity = c.class_bytes - header.length - 16 - 4;
    const padded = new Uint8Array(4 + capacity);
    new DataView(padded.buffer).setUint32(0, plaintext.length);
    padded.set(plaintext, 4);
    // tweetnacl's secretbox is `tag ‖ ciphertext`, the core's layout.
    const box = nacl.secretbox(padded, new Uint8Array(24), key);
    expect(hex(concat(header, box))).toBe(c.sealed);
  });

  it("a seed reused with another plaintext gives another ephemeral, ciphertext and key", () => {
    const a = caseOf("hybrid_wrap");
    const b = caseOf("hybrid_wrap_same_seed_other_plaintext");
    expect(a.seed).toBe(b.seed);
    expect(a.eph_x25519_public).not.toBe(b.eph_x25519_public);
    expect(a.mlkem_ciphertext).not.toBe(b.mlkem_ciphertext);
    expect(a.key).not.toBe(b.key);
  });

  /** An open's answer, spelt as the vectors spell it. */
  const answer = (fn: () => core.SealOpening): string => {
    try {
      return fn().mine ? "opened" : "not_mine";
    } catch (e) {
      if (e instanceof MissingSuiteError) return "missing_suite";
      if (e instanceof UnsupportedSuiteError) return "suite_unsupported";
      // The vectors spell the core's answer ("not a suite I seal"); for suite 2 the
      // registry names the fact the scope, never an unknown suite.
      if (e instanceof SuiteScopeError) return "suite_unsupported";
      if (e instanceof core.CryptoSealMalformedError) return `malformed:${e.reason.split(":")[0]}`;
      throw e;
    }
  };

  it.each(seal.opens as Row[])("$name answers $expect", o => {
    const base = unhex(caseOf(o.from).sealed);
    const bytes = new Uint8Array(o.length);
    bytes.set(base.subarray(0, Math.min(base.length, o.length)));
    for (const e of o.edits as Row[]) bytes.set(unhex(e.hex), e.at);
    const got = answer(() =>
      core.openWithKey({
        label: unhex(o.label),
        context: unhex(o.context),
        key: keyOf(o.key),
        sealed: bytes,
      }),
    );
    expect(got).toBe(o.expect);
  });

  it.each(seal.pads as Row[])("$name: an authenticated box with a bad pad is named", p => {
    const got = answer(() =>
      core.openWithKey({
        label: unhex(p.label),
        context: unhex(p.context),
        key: keyOf(p.key),
        sealed: unhex(p.sealed),
      }),
    );
    expect(got).toBe(p.expect);
    expect(got.startsWith("malformed:pad-")).toBe(true);
  });

  it("refuses a plaintext over the class by name, with both numbers", () => {
    const r = seal.seal_refusals[0] as Row;
    const c = caseOf(r.from);
    let thrown: unknown;
    try {
      core.sealToKey({
        label: unhex(c.label),
        context: unhex(c.context),
        recipient: recipientOf(c.recipient),
        plaintext: new Uint8Array(r.plaintext_bytes),
        classBytes: c.class_bytes,
        seed: unhex(c.seed),
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(core.CryptoPlaintextTooLargeError);
    expect(thrown).toMatchObject({ length: r.plaintext_bytes, capacity: r.capacity });
  });

  it("the randomised form opens, and two seals of one plaintext differ", () => {
    for (const name of ["hybrid_a", "x25519_a"]) {
      const input = {
        label: "anchat-glog-wrap-v1",
        context: utf8("ctx"),
        recipient: recipientOf(name),
        plaintext: utf8("state"),
        classBytes: 1400,
      };
      const a = core.sealToKey(input);
      const b = core.sealToKey(input);
      expect(hex(a)).not.toBe(hex(b));
      expect(a.length).toBe(1400);
      for (const s of [a, b]) {
        expect(
          core.openWithKey({
            label: input.label,
            context: input.context,
            key: keyOf(name),
            sealed: s,
          }),
        ).toEqual({ mine: true, plaintext: utf8("state") });
      }
      const other = name === "hybrid_a" ? "hybrid_b" : "x25519_b";
      expect(
        core.openWithKey({
          label: input.label,
          context: input.context,
          key: keyOf(other),
          sealed: a,
        }),
      ).toEqual({ mine: false });
    }
  });

  it("refuses a recipient key of low order", () => {
    expect(() =>
      core.sealToKey({
        label: "l",
        context: new Uint8Array(0),
        recipient: { form: "x25519", x25519Public: new Uint8Array(32) },
        plaintext: new Uint8Array(0),
        classBytes: 64,
      }),
    ).toThrow(/low order/);
  });
});

describe("glog-blind.json: Ed25519 blinding (Tor rend-spec-v3 A.2) and the token", () => {
  const P = ed25519.Point;
  const message = unhex(blind.tor.message);

  /** A.2 signing from an expanded key (a, RH), in @noble's arithmetic. */
  const a2Sign = (a: bigint, rh: Uint8Array, pub: Uint8Array, msg: Uint8Array) => {
    const r = mod(leInt(sha512(concat(rh, msg))));
    const R = P.BASE.multiply(r).toBytes();
    const k = mod(leInt(sha512(concat(R, pub, msg))));
    return concat(R, leBytes(mod(r + k * a)));
  };

  it.each(blind.tor.cases as Row[])("Tor's vector $public_key", c => {
    const seed = unhex(c.secret_key);
    const param = unhex(c.blinding_param);
    const expanded = sha512(seed);
    // Tor's expansion (the clamped integer, unreduced, ‖ prefix) is RFC 8032's.
    expect(hex(clamp(expanded.slice(0, 32)))).toBe(c.expanded_secret_key.slice(0, 64));
    expect(hex(expanded.slice(32))).toBe(c.expanded_secret_key.slice(64));
    // a' = h·a mod ℓ and RH' = SHA-512(RH_BLIND_STRING ‖ RH)[..32], from the definition.
    const a = leInt(clamp(expanded.slice(0, 32)));
    const h = leInt(clamp(param));
    const aBlind = mod(a * h);
    const rhBlind = sha512(
      concat(utf8("Derive temporary signing key hash input"), expanded.slice(32)),
    ).slice(0, 32);
    expect(hex(concat(leBytes(aBlind), rhBlind))).toBe(c.blinded_secret_key);
    // A' = h·A (A in the prime-order subgroup, so h mod ℓ is the same multiplier).
    const blindedPub = P.fromHex(c.public_key).multiply(mod(h)).toBytes();
    expect(hex(blindedPub)).toBe(c.blinded_public_key);
    expect(hex(core.ed25519BlindPublicKey(unhex(c.public_key), param))).toBe(c.blinded_public_key);
    // The core's blinded signature is A.2's, made here from Tor's blinded secret.
    const sig = core.ed25519BlindSign(seed, param, message);
    expect(hex(sig)).toBe(c.blinded_signature);
    expect(hex(a2Sign(aBlind, rhBlind, blindedPub, message))).toBe(c.blinded_signature);
    expect(core.ed25519VerifyStrict(sig, message, blindedPub)).toBe(true);
    expect(ed25519.verify(sig, message, blindedPub, { zip215: false })).toBe(true);
    expect(core.ed25519VerifyStrict(sig, message, unhex(c.public_key))).toBe(false);
  });

  it.each(blind.token as Row[])("token of set $set_gen", t => {
    const logId = unhex(t.log_id);
    const rM = unhex(t.r_m);
    const setGen = BigInt(t.set_gen);
    const base = core.glogMemberKeys(unhex(t.member_secret)).tokenBase;
    expect(hex(base.seed)).toBe(t.token_base_seed);
    expect(hex(base.public)).toBe(t.token_base_public);

    const gen = new Uint8Array(8);
    new DataView(gen.buffer).setBigUint64(0, setGen);
    const param = sha512(
      concat(utf8("anchat-glog-token-blind-v1"), logId, gen, base.public, rM),
    ).slice(0, 32);
    expect(hex(param)).toBe(t.blind_param);
    expect(hex(clamp(param))).toBe(t.blind_param_clamped);
    expect(hex(core.glogTokenBlindParam(logId, setGen, base.public, rM))).toBe(t.blind_param);

    const token = core.glogTokenPublic(base.public, logId, setGen, rM);
    expect(hex(token)).toBe(t.token_public);
    expect(
      hex(
        P.fromHex(t.token_base_public)
          .multiply(mod(leInt(clamp(param))))
          .toBytes(),
      ),
    ).toBe(t.token_public);

    const msg = unhex(t.message);
    const sig = core.glogTokenSign(base.seed, logId, setGen, rM, msg);
    expect(hex(sig)).toBe(t.signature);
    const expanded = sha512(base.seed);
    const aBlind = mod(leInt(clamp(expanded.slice(0, 32))) * leInt(clamp(param)));
    const rhBlind = sha512(
      concat(utf8("Derive temporary signing key hash input"), expanded.slice(32)),
    ).slice(0, 32);
    expect(hex(a2Sign(aBlind, rhBlind, token, msg))).toBe(t.signature);
    expect(ed25519.verify(sig, msg, token, { zip215: false })).toBe(true);
    // Not under the base key T.
    expect(core.ed25519VerifyStrict(sig, msg, base.public)).toBe(false);
  });

  it("a set_gen that is not a u64 is refused before the core", () => {
    const t = blind.token[0] as Row;
    expect(() =>
      core.glogTokenPublic(unhex(t.token_base_public), unhex(t.log_id), -1, unhex(t.r_m)),
    ).toThrow(/set_gen is not a u64/);
    expect(() =>
      core.glogTokenPublic(unhex(t.token_base_public), unhex(t.log_id), 2 ** 53, unhex(t.r_m)),
    ).toThrow(/set_gen is not a u64/);
  });

  it.each(blind.bad_base_keys as Row[])("a base key $name is refused ($expect)", b => {
    let thrown: unknown;
    try {
      core.ed25519BlindPublicKey(unhex(b.public_key), new Uint8Array(32).fill(7));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(core.CryptoCoreError);
    expect((thrown as core.CryptoCoreError).kind).toBe(
      b.expect === "invalid_input" ? "InvalidInput" : "InvalidLength",
    );
  });
});
