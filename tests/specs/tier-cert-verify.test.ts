/**
 * The tier certificate's verifier ("The bytes, pinned"): the exact
 * bytes, the window `valid_from ≤ at < valid_until`, the pinned key. The
 * issuer is S2's; these certificates are signed with a TEST key from
 * `helpers/groupFixtures.ts`; the last block reads S2's `tests/vectors/tier-cert.json`
 * (written by the Go issuer under a TEST_ONLY seed) and holds this verifier to the
 * issuer's bytes.
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  TIER_CERT_LIFETIME_MS,
  decodeTierCert,
  decodeTierCertB64,
  encodeTierCert,
  encodeTierCertB64,
  isPaidTier,
  tierCertBody,
  verifyTierCert,
} from "@/data/crypto/v2/tierCert";
import { TIER_CERT_LIFETIME_MS as LIFE } from "@/data/crypto/v2/tierCert";
import { OTHER_TIER_KEY, T0, TIER_KEY, cert, iso } from "../helpers/groupFixtures";

const c = cert("alice", "PREMIUM", { fromMs: T0 });
const from = T0;
const until = T0 + TIER_CERT_LIFETIME_MS;

describe("the bytes", () => {
  it("the signed body is canonicalBytes of label, suite, user, tier, from, until", () => {
    // MUTATION: any change of label, order or framing changes these bytes.
    expect(Array.from(tierCertBody(c))).toEqual(
      Array.from(
        canonicalBytes([
          "anchat-tier-cert-v1",
          CURRENT_SUITE.id,
          "alice",
          "PREMIUM",
          iso(from),
          iso(until),
        ]),
      ),
    );
  });

  it("the certificate is M then the 64-byte signature, and base64url carries the same bytes", () => {
    const bytes = encodeTierCert(c);
    expect(bytes.length).toBe(tierCertBody(c).length + 64);
    expect(decodeTierCert(bytes)).toEqual(c);
    const text = encodeTierCertB64(c);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeTierCertB64(text)).toEqual(c);
  });

  it("refuses a certificate that is not in its one canonical form", () => {
    const bytes = encodeTierCert(c);
    const body = tierCertBody({ ...c, tier: "VIP" });
    expect(() => decodeTierCert(bytes.slice(0, 20))).toThrow();
    const wrongLabel = canonicalBytes([
      "anchat-tier-cert-v2",
      1,
      "alice",
      "VIP",
      iso(from),
      iso(until),
    ]);
    expect(() => decodeTierCert(new Uint8Array([...wrongLabel, ...c.sig]))).toThrow("label");
    expect(() => decodeTierCert(new Uint8Array([...body, ...c.sig, 0]))).toThrow();
    const noTier = canonicalBytes([
      "anchat-tier-cert-v1",
      1,
      "alice",
      "GOLD",
      iso(from),
      iso(until),
    ]);
    expect(() => decodeTierCert(new Uint8Array([...noTier, ...c.sig]))).toThrow("tier");
  });
});

describe("judged against the link's time", () => {
  const ok = (at: number, key = TIER_KEY.publicKey) => verifyTierCert(c, key, at);

  it("valid from the first millisecond up to, not including, valid_until", () => {
    // MUTATION: `<=` on valid_until, or `<` on valid_from, flips an edge below.
    expect(ok(from).ok).toBe(true);
    expect(ok(until - 1).ok).toBe(true);
    expect(ok(from - 1)).toEqual({ ok: false, reason: "not-yet-valid" });
    expect(ok(until)).toEqual({ ok: false, reason: "expired" });
  });

  it("a certificate whose lifetime is not exactly seven days is refused", () => {
    const long = { ...c, validUntil: iso(until + 1) };
    // MUTATION: allowing "at most" seven days accepts the shorter one too.
    expect(verifyTierCert(long, TIER_KEY.publicKey, T0)).toEqual({
      ok: false,
      reason: "bad-lifetime",
    });
    const short = { ...c, validUntil: iso(until - 1) };
    expect(verifyTierCert(short, TIER_KEY.publicKey, T0)).toEqual({
      ok: false,
      reason: "bad-lifetime",
    });
  });

  it("the signature must be the pinned key's, over these exact fields", () => {
    expect(ok(T0, OTHER_TIER_KEY.publicKey)).toEqual({ ok: false, reason: "bad-signature" });
    expect(verifyTierCert({ ...c, tier: "VIP" }, TIER_KEY.publicKey, T0)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    expect(verifyTierCert({ ...c, userId: "mallory" }, TIER_KEY.publicKey, T0)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    // MUTATION: skipping the signature check makes all three ok.
  });

  it("with no pinned key nothing verifies", () => {
    expect(verifyTierCert(c, null, T0)).toEqual({ ok: false, reason: "no-key" });
  });

  it("paid means Premium or VIP", () => {
    expect(isPaidTier("FREE")).toBe(false);
    expect(isPaidTier("PREMIUM")).toBe(true);
    expect(isPaidTier("VIP")).toBe(true);
  });
});

describe("the issuer's vectors (tests/vectors/tier-cert.json, written by the Go issuer)", () => {
  interface Vec {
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
  ) as { TEST_ONLY_public_key_base64: string; suite: number; vectors: Vec[] };
  const key = new Uint8Array(Buffer.from(file.TEST_ONLY_public_key_base64, "base64"));

  it.each(file.vectors.map(v => [v.name, v] as const))("%s", (_name, v) => {
    const decoded = decodeTierCertB64(v.cert);
    expect(decoded).toMatchObject({
      suite: file.suite,
      userId: v.user_id,
      tier: v.tier,
      validFrom: v.valid_from,
      validUntil: v.valid_until,
    });
    // MUTATION: any difference in label, field order or framing from the issuer's bytes fails here.
    expect(Buffer.from(tierCertBody(decoded)).toString("hex")).toBe(v.signed_bytes_hex);
    // And the other way: this build writes the issuer's text byte for byte.
    expect(encodeTierCertB64(decoded)).toBe(v.cert);
    const from = Date.parse(v.valid_from);
    expect(Date.parse(v.valid_until) - from).toBe(LIFE);
    // The issuer's signature verifies under its key, inside the window only.
    expect(verifyTierCert(decoded, key, from).ok).toBe(true);
    expect(verifyTierCert(decoded, key, from + LIFE - 1).ok).toBe(true);
    expect(verifyTierCert(decoded, key, from + LIFE)).toEqual({ ok: false, reason: "expired" });
    expect(verifyTierCert(decoded, TIER_KEY.publicKey, from)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
  });
});
