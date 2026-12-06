/**
 * The tier certificate's shared vectors: the server signs, every
 * member verifies, so the Go signer (serverless/tier-cert-issue) and a TypeScript
 * reader must hold the SAME bytes. `tests/vectors/tier-cert.json` is written by
 * the Go function's test from a TEST_ONLY seed and read here, by an
 * implementation that shares nothing with it but `canonicalBytes`.
 *
 * RULE FOR THIS FILE: every assertion traces to a byte the certificate format pins.
 */
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";

import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { canonicalBytes } from "@/data/crypto/v2/canonical";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const keys = require("../../scripts/tier-keys-lib.cjs");

interface Vector {
  name: string;
  user_id: string;
  tier: string;
  valid_from: string;
  valid_until: string;
  signed_bytes_hex: string;
  cert: string;
}
const file = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "vectors", "tier-cert.json"), "utf8"),
) as {
  suite: number;
  TEST_ONLY_seed_hex: string;
  TEST_ONLY_public_key_base64: string;
  vectors: Vector[];
};

const b64url = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

describe("tier certificate vectors", () => {
  it("the suite is the client's current suite", () => {
    // MUTATION: a new suite id in the client without a new constant and vector in the signer.
    expect(file.suite).toBe(CURRENT_SUITE.id);
  });

  it("the test seed's public key is the one the vectors name, here and in the pin script", () => {
    const seed = keys.parseSeedHex(file.TEST_ONLY_seed_hex);
    const pk = nacl.sign.keyPair.fromSeed(seed).publicKey;
    expect(Buffer.from(pk).toString("base64")).toBe(file.TEST_ONLY_public_key_base64);
    expect(keys.tierPublicKey(seed)).toBe(file.TEST_ONLY_public_key_base64);
  });

  it.each(file.vectors.map(v => [v.name, v] as const))(
    "%s: M, the signature and the seven days",
    (_n, v) => {
      const raw = b64url(v.cert);
      expect(v.cert).not.toContain("=");
      const m = raw.slice(0, raw.length - 64);
      const sig = raw.slice(raw.length - 64);
      // MUTATION: field order, label, suite framing or time format drifting from the spec.
      const expected = canonicalBytes([
        "anchat-tier-cert-v1",
        CURRENT_SUITE.id,
        v.user_id,
        v.tier,
        v.valid_from,
        v.valid_until,
      ]);
      expect(Buffer.from(m).toString("hex")).toBe(Buffer.from(expected).toString("hex"));
      expect(Buffer.from(m).toString("hex")).toBe(v.signed_bytes_hex);
      const pk = new Uint8Array(Buffer.from(file.TEST_ONLY_public_key_base64, "base64"));
      expect(nacl.sign.detached.verify(m, sig, pk)).toBe(true);
      // MUTATION: a signature over anything but M, or a flipped byte, verifying.
      const bad = m.slice();
      bad[bad.length - 1] ^= 1;
      expect(nacl.sign.detached.verify(bad, sig, pk)).toBe(false);
      expect(new Date(v.valid_from).toISOString()).toBe(v.valid_from);
      expect(new Date(v.valid_until).toISOString()).toBe(v.valid_until);
      expect(Date.parse(v.valid_until) - Date.parse(v.valid_from)).toBe(7 * 24 * 3600 * 1000);
      expect(["FREE", "PREMIUM", "VIP"]).toContain(v.tier);
    },
  );

  it("the pin script refuses the test key, a changed pin and a malformed seed", () => {
    expect(() => keys.mergePin({}, "devnet/ns", keys.TEST_ONLY_PUBLIC_KEY)).toThrow(/TEST_ONLY/);
    const pinned = keys.mergePin({}, "devnet/ns", "AAAA");
    expect(keys.mergePin(pinned, "devnet/ns", "AAAA")).toEqual(pinned);
    expect(() => keys.mergePin(pinned, "devnet/ns", "BBBB")).toThrow(/rotation/);
    expect(() => keys.parseSeedHex("")).toThrow(/not set/);
    expect(() => keys.parseSeedHex("ab")).toThrow(/64/);
    const seed = "7e".repeat(32);
    expect(() => keys.parseSeedHex(seed.toUpperCase())).toThrow();
    try {
      keys.parseSeedHex("zz" + seed);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(seed);
    }
  });
});
