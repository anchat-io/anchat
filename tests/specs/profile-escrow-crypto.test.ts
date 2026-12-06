/**
 * The profile-root escrow's crypto (protocol P6). The derivation is recomputed here by an INDEPENDENT implementation (@noble) — byte for
 * byte the group log's `hybrid()` under its own label — and the shared vectors
 * (tests/vectors/profile-escrow.json: derivation, certificate bytes, one sealed blob in the
 * derandomised form) pin it. Every reason the escrow itself can produce is reached from its
 * own input.
 *
 *   WRITE_PROFILE_ESCROW_VECTORS=1 ./node_modules/.bin/jest specs/profile-escrow-crypto --maxWorkers=1
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  ESCROW_SEALED_BYTES,
  ESCROW_SUITE,
  LABEL_ESCROW_KEM,
  LABEL_ESCROW_SEAL,
  deriveEscrowKey,
  escrowKeyCertBytes,
  openProfileEscrow,
  sealProfileEscrow,
  signEscrowKey,
  verifyEscrowKey,
} from "@/data/crypto/v2/profileEscrow";
import { sealToKey } from "@/data/crypto/core";
import { validateRecordBody } from "@/data/crypto/v2/accountRecord";
import { toBase64 } from "@/data/crypto/utils/encoding";

const FILE = resolve(__dirname, "../vectors/profile-escrow.json");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);

const R_SEED = fill(32, 0x5a);
const ACCOUNT_SEED = fill(32, 0x11);
const USER = "user-escrow-1";
const ROOT = fill(32, 0x3c);
const EPOCH = 4;
const SEAL_SEED = fill(32, 0x77);

beforeAll(() => runRngHealthCheck());

function build() {
  const key = deriveEscrowKey(R_SEED);
  const pub = { x25519: key.x25519, mlkem: key.mlkem };
  return {
    r_seed: hex(R_SEED),
    user_id: USER,
    epoch: EPOCH,
    root: hex(ROOT),
    x25519_secret: hex(key.x25519Secret),
    mlkem_seed: hex(key.mlkemSeed),
    x25519_pub: hex(key.x25519),
    mlkem_pub_sha256: hex(sha256(key.mlkem)),
    cert_bytes: hex(escrowKeyCertBytes({ suite: ESCROW_SUITE, userId: USER, pub })),
    cert_sig: hex(signEscrowKey(R_SEED, USER, pub)),
    seal_seed: hex(SEAL_SEED),
    sealed: hex(
      sealProfileEscrow({ userId: USER, epoch: EPOCH, root: ROOT, pub, seed: SEAL_SEED }),
    ),
  };
}

if (process.env.WRITE_PROFILE_ESCROW_VECTORS === "1") {
  writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const V = JSON.parse(readFileSync(FILE, "utf8")) as ReturnType<typeof build>;

describe("the escrow key is derived from R_seed", () => {
  it("equals an independent HKDF + X25519 + ML-KEM-768 computation, and the vectors", () => {
    const okm = hkdf(sha256, R_SEED, undefined, new TextEncoder().encode(LABEL_ESCROW_KEM), 96);
    const key = deriveEscrowKey(R_SEED);
    expect(hex(key.x25519Secret)).toBe(hex(okm.slice(0, 32)));
    expect(hex(key.mlkemSeed)).toBe(hex(okm.slice(32)));
    expect(hex(key.x25519)).toBe(hex(x25519.getPublicKey(okm.slice(0, 32))));
    expect(hex(key.mlkem)).toBe(hex(ml_kem768.keygen(okm.slice(32)).publicKey));
    // The derandomised seal is deterministic: the vector pins the sealed bytes too.
    expect(build()).toEqual(V);
    expect(V.x25519_pub).toBe(hex(key.x25519));
  });

  it("is not derived from the account seed", () => {
    // MUTATION: derive from the account seed — a removed device (which keeps the seed for ever)
    // opens the next epoch's escrow.
    expect(hex(deriveEscrowKey(ACCOUNT_SEED).x25519)).not.toBe(V.x25519_pub);
  });
});

describe("R certifies the escrow key, for one account", () => {
  const key = deriveEscrowKey(R_SEED);
  const pub = { x25519: key.x25519, mlkem: key.mlkem };
  const rPub = ed25519.getPublicKey(R_SEED);

  it("binds the label, the suite, the account and both halves", () => {
    // MUTATION: user_id dropped from the certificate bytes — one account's certificate is served
    // as another's.
    expect(hex(escrowKeyCertBytes({ suite: ESCROW_SUITE, userId: USER, pub }))).toBe(
      hex(
        canonicalBytes(["anchat-profile-escrow-key-v1", ESCROW_SUITE, USER, key.x25519, key.mlkem]),
      ),
    );
    expect(V.cert_bytes).toBe(hex(escrowKeyCertBytes({ suite: ESCROW_SUITE, userId: USER, pub })));
  });

  it("verifies under R_pub, and under nothing else", () => {
    const sig = signEscrowKey(R_SEED, USER, pub);
    expect(hex(sig)).toBe(V.cert_sig);
    expect(verifyEscrowKey({ userId: USER, recoveryPub: rPub, pub, sig })).toEqual({ ok: true });
    // Another account's id: the certificate is not this account's.
    expect(verifyEscrowKey({ userId: "user-2", recoveryPub: rPub, pub, sig })).toEqual({
      ok: false,
      reason: "signature",
    });
    // A key swapped in beside a certificate of the real one.
    const forged = deriveEscrowKey(fill(32, 0x01));
    expect(
      verifyEscrowKey({
        userId: USER,
        recoveryPub: rPub,
        pub: { x25519: forged.x25519, mlkem: forged.mlkem },
        sig,
      }),
    ).toEqual({ ok: false, reason: "signature" });
    // Signed by the account seed (I_acct), not by R.
    const bySeed = ed25519.sign(
      escrowKeyCertBytes({ suite: ESCROW_SUITE, userId: USER, pub }),
      ACCOUNT_SEED,
    );
    expect(verifyEscrowKey({ userId: USER, recoveryPub: rPub, pub, sig: bySeed }).ok).toBe(false);
    // Wrong lengths are their own fact.
    expect(verifyEscrowKey({ userId: USER, recoveryPub: rPub, pub, sig: sig.slice(1) })).toEqual({
      ok: false,
      reason: "shape",
    });
  });

  it("the record body holds exactly the publics and the signature", () => {
    const body = {
      x25519: toBase64(key.x25519),
      mlkem: toBase64(key.mlkem),
      sig: toBase64(signEscrowKey(R_SEED, USER, pub)),
    };
    expect(() => validateRecordBody("profile-escrow-key", body)).not.toThrow();
    // A field a later build wrote is kept, unjudged: the validator no longer
    // refuses it, so "only the publics" is the writer's (`ProfileEscrow`, a typed literal of the
    // three) and every known field stays strict.
    expect(() =>
      validateRecordBody("profile-escrow-key", { ...body, later_field: "AA==" }),
    ).not.toThrow();
    expect(() => validateRecordBody("profile-escrow-key", { ...body, mlkem: "AA==" })).toThrow();
  });
});

describe("seal, open, and each reason from its own input", () => {
  const key = deriveEscrowKey(R_SEED);
  const pub = { x25519: key.x25519, mlkem: key.mlkem };
  const sealed = () => sealProfileEscrow({ userId: USER, epoch: EPOCH, root: ROOT, pub });
  const open = (over: Partial<Parameters<typeof openProfileEscrow>[0]> = {}) =>
    openProfileEscrow({
      userId: USER,
      epoch: EPOCH,
      suite: ESCROW_SUITE,
      sealed: sealed(),
      key,
      ...over,
    });

  it("is exactly 1536 bytes, first byte the suite, and opens to the root", () => {
    const s = sealed();
    expect(s.length).toBe(ESCROW_SEALED_BYTES);
    expect(s[0]).toBe(ESCROW_SUITE);
    expect(open()).toEqual({ ok: true, root: ROOT });
    // The vector opens too (the derandomised form is an ordinary seal).
    expect(open({ sealed: unhex(V.sealed) })).toEqual({ ok: true, root: ROOT });
  });

  it("a seal to another key is escrow-not-mine, never malformed", () => {
    const other = deriveEscrowKey(fill(32, 0x02));
    // MUTATION: { mine: false } read as malformed.
    expect(open({ key: other })).toEqual({ ok: false, reason: "escrow-not-mine" });
    // An altered byte is the same fact to a key that does not open it.
    const altered = sealed();
    altered[900] ^= 1;
    expect(open({ sealed: altered })).toEqual({ ok: false, reason: "escrow-not-mine" });
  });

  it("another epoch or account is escrow-not-mine: both are in the KDF's context", () => {
    // MUTATION: epoch dropped from the context — a row of epoch 3 opens as epoch 4.
    expect(open({ epoch: EPOCH + 1 })).toEqual({ ok: false, reason: "escrow-not-mine" });
    expect(open({ userId: "user-2" })).toEqual({ ok: false, reason: "escrow-not-mine" });
  });

  it("a seal that opens but binds other values inside is escrow-bound-mismatch", () => {
    const lying = sealToKey({
      label: LABEL_ESCROW_SEAL,
      context: canonicalBytes([USER, EPOCH]),
      recipient: { form: "hybrid", x25519Public: key.x25519, mlkemPublic: key.mlkem },
      plaintext: canonicalBytes([LABEL_ESCROW_SEAL, ESCROW_SUITE, "user-2", EPOCH, ROOT]),
      classBytes: ESCROW_SEALED_BYTES,
    });
    expect(open({ sealed: lying })).toEqual({ ok: false, reason: "escrow-bound-mismatch" });
  });

  it("not 1536 bytes, or a first byte that is not the suite, is escrow-malformed", () => {
    expect(open({ sealed: sealed().slice(0, 1535) })).toEqual({
      ok: false,
      reason: "escrow-malformed",
    });
    const s = sealed();
    s[0] = 9;
    expect(open({ sealed: s })).toEqual({ ok: false, reason: "escrow-malformed" });
  });

  it("a suite this build cannot read is UnsupportedSuiteError, by name", () => {
    // Not 2: suite 2 is a known SESSION suite, a `SuiteScopeError` here.
    expect(() => open({ suite: 255 })).toThrow(UnsupportedSuiteError);
  });
});
