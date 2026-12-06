/**
 * What an Android key attestation chain says, read on the phone.
 *
 * The gateway answers a refused chain with ATTESTATION_INVALID and keeps the
 * check that refused it to its own log, so the app reads the chain itself and
 * logs the facts the verifier reads (Orama core/pkg/attest/android). The
 * vectors are real devices' chains from Google's reference verifier
 * (github.com/android/keyattestation, testdata/, Apache-2.0), copied from
 * Orama's own testdata: a Pixel TEE chain to Key Attestation CA1, a Pixel
 * StrongBox chain, a non-Google OEM's factory chain to the RSA root, and
 * Google's chain with its tags out of order.
 *
 * Every expectation is read a second time here with node:crypto's X.509 (the
 * certificates) or taken from the vector's own decoded JSON in Orama's testdata
 * (the key description), never from the module under test.
 */
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { attestationChainFacts } from "@/infrastructure/auth/androidChainFacts";

const vectors = JSON.parse(
  readFileSync(join(__dirname, "../vectors/android-attestation-chains.json"), "utf8"),
) as Record<string, { chain: string[] }>;

const chainOf = (name: string) => vectors[name].chain;
const b64 = (s: string) => Buffer.from(s).toString("base64");
// The challenges of the vectors' JSON (attestationChallenge, standard base64).
const CHALLENGE = {
  frankel: "ZTg2NTJlYzItYzMyMS00YTNjLWIxMTUtOTViNTljZmY2ODM1",
  tegu: "OTA1NzhlMWQtZjViZi00Y2NmLWEyN2YtYTRmNGQ4OWVlMjFm",
  sony: "Pq/k1d0AkN5aQrQytCSBr1zimWNlayWExZpJLeFtAMk=",
};

describe("the certificates of a chain", () => {
  it.each(Object.keys(vectors))("%s: each certificate as node reads it", name => {
    const facts = attestationChainFacts(chainOf(name), "");
    expect(facts.length).toBe(chainOf(name).length);
    chainOf(name).forEach((der, i) => {
      const node = new X509Certificate(Buffer.from(der, "base64"));
      const got = facts.certs[i];
      // MUTATION: the serial printed with its sign byte, or in the wrong case —
      // Google's revocation list is keyed on lowercase hex without leading zeros.
      expect(got.serial).toBe(node.serialNumber.toLowerCase().replace(/^0+(?=.)/, ""));
      expect(got.not_before).toBe(new Date(node.validFrom).toISOString().replace(".000Z", "Z"));
      expect(got.not_after).toBe(new Date(node.validTo).toISOString().replace(".000Z", "Z"));
      // MUTATION: the hash over the key's bit string, not the whole SPKI — the
      // value the verifier pins its roots by would never match.
      expect(got.spki_sha256).toBe(
        createHash("sha256")
          .update(node.publicKey.export({ type: "spki", format: "der" }))
          .digest("hex"),
      );
      // Only the leaf may carry the key attestation extension.
      expect(got.key_description).toBe(i === 0);
    });
  });

  it("names a certificate's subject and issuer, down to the chain's root", () => {
    const facts = attestationChainFacts(chainOf("frankel_sdk37_TEE_EC_2026"), "");
    expect(facts.certs.map(c => c.subject)).toEqual([
      "CN=Android Keystore Key",
      "O=TEE,CN=2b3eba002ab308157af014549df1c83b",
      "O=Google LLC,CN=Droid CA3",
      "O=Google LLC,CN=Droid CA2",
      "CN=Key Attestation CA1,OU=Android,O=Google LLC,C=US",
    ]);
    // A root is its own issuer: the fact "this chain ends at a root Google
    // does not sign" reads off the last certificate.
    const root = facts.certs[4];
    expect(root.issuer).toBe(root.subject);
    expect(root.spki_sha256).toBe(
      "3ee44512a1af2beb39c889490c60ea3f82e43f5d5a5532f5ab9419f676cd07ec",
    );
    // The old RSA root of the OEM factory chain, named by its serial number attribute.
    const sony = attestationChainFacts(chainOf("sony-xperia10-iii_sdk33_TEE_EC"), "");
    expect(sony.certs[3].subject).toBe("serialNumber=f92009e853b6b045");
  });
});

describe("the leaf's key description", () => {
  it("a Pixel's TEE chain: security levels, boot state, patch levels, the app", () => {
    const leaf = attestationChainFacts(
      chainOf("frankel_sdk37_TEE_EC_2026"),
      CHALLENGE.frankel,
    ).leaf!;
    expect(leaf).toMatchObject({
      attestation_version: 500,
      attestation_security_level: "tee",
      key_mint_version: 500,
      key_mint_security_level: "tee",
      challenge_matches: true,
      tags_ascending: true,
      packages: ["com.google.android.attestation"],
      signing_digests: ["103938ee4537e59e8ee792f654504fb8346fc6b346d0bbc4415fc339fcfc8ec1"],
      device_locked: true,
      boot_state: "verified",
      os_version: 170000,
      os_patch_level: 202609,
      vendor_patch_level: 20260905,
      boot_patch_level: 20260905,
    });
    // The boot key is reported as its hash, never itself: SHA-256 of the
    // vector's verifiedBootKey (dXxiaiqR/oUlNlRgSNfKP1DfbHRcAm25/4nMRwPFlIE=).
    expect(leaf.boot_key_sha256).toBe(
      createHash("sha256")
        .update(Buffer.from("dXxiaiqR/oUlNlRgSNfKP1DfbHRcAm25/4nMRwPFlIE=", "base64"))
        .digest("hex"),
    );
    // The tags in the order the device wrote them (the vector's JSON names each).
    expect(leaf.software_tags).toEqual([701, 709, 724]);
    expect(leaf.hardware_tags).toEqual([1, 2, 3, 5, 10, 503, 702, 704, 705, 706, 718, 719]);
  });

  it("a StrongBox chain says strongbox, in both levels", () => {
    const leaf = attestationChainFacts(chainOf("tegu_sdk36_SB_EC_2026_ROOT"), CHALLENGE.tegu).leaf!;
    expect(leaf).toMatchObject({
      attestation_version: 300,
      attestation_security_level: "strongbox",
      key_mint_security_level: "strongbox",
      challenge_matches: true,
      boot_state: "verified",
      device_locked: true,
      os_patch_level: 202602,
      vendor_patch_level: 20260205,
      boot_patch_level: 20260205,
      os_version: 160000,
      // EDk47kU35Z6O55L2VFBPuDRvxrNG0LvEQV/DOfz8jsE= from the vector's JSON.
      signing_digests: [
        Buffer.from("EDk47kU35Z6O55L2VFBPuDRvxrNG0LvEQV/DOfz8jsE=", "base64").toString("hex"),
      ],
    });
  });

  it("a non-Google OEM's factory chain reads like any other", () => {
    const leaf = attestationChainFacts(
      chainOf("sony-xperia10-iii_sdk33_TEE_EC"),
      CHALLENGE.sony,
    ).leaf!;
    expect(leaf).toMatchObject({
      attestation_security_level: "tee",
      key_mint_security_level: "tee",
      challenge_matches: true,
      boot_state: "verified",
      device_locked: true,
      tags_ascending: true,
    });
  });

  it("a challenge other than the one asked for is a fact of its own", () => {
    // MUTATION: challenge_matches always true — the one check a replayed
    // chain fails would read as passed.
    const leaf = attestationChainFacts(chainOf("frankel_sdk37_TEE_EC_2026"), b64("another")).leaf!;
    expect(leaf.challenge_matches).toBe(false);
  });

  it("tags out of order are said, and the tags listed as the device wrote them", () => {
    const leaf = attestationChainFacts(chainOf("invalid_tags_not_in_ascending_order"), "").leaf!;
    // The verifier refuses this key description as malformed (Orama
    // TestVerify_refusesGooglesMalformedKeyDescriptions); the facts say why.
    // MUTATION: the order not tracked — "ascending" for every device, and the
    // one thing a vendor's key description can get wrong is invisible.
    expect(leaf.tags_ascending).toBe(false);
    const outOfOrder = (tags: number[]) => tags.some((t, i) => i > 0 && t <= tags[i - 1]);
    expect(outOfOrder(leaf.software_tags) || outOfOrder(leaf.hardware_tags)).toBe(true);
  });

  it("a software attestation over hardware is two different levels, and what it does not attest is null, never 0", () => {
    const leaf = attestationChainFacts(chainOf("marlin_sdk29_TEE_EC_NONE"), "Y2hhbGxlbmdl").leaf!;
    // The two levels the verifier requires equal are two facts.
    expect(leaf.attestation_security_level).toBe("software");
    expect(leaf.key_mint_security_level).toBe("tee");
    // No root of trust, no patch levels in this key description. MUTATION: an
    // absent value read as 0 — "unlocked, state verified, patch level 0".
    expect(leaf).toMatchObject({
      device_locked: null,
      boot_state: null,
      boot_key_sha256: null,
      os_version: null,
      os_patch_level: null,
      vendor_patch_level: null,
      boot_patch_level: null,
      challenge_matches: true,
    });
  });
});

describe("a chain that is not one", () => {
  it("is thrown, never read as an empty chain", () => {
    expect(() => attestationChainFacts([b64("not DER at all")], "")).toThrow(/attestation chain:/);
    expect(() => attestationChainFacts(["leaf-over-x", "intermediate", "root"], "")).toThrow(
      /attestation chain:/,
    );
  });

  it("a truncated certificate is thrown", () => {
    const der = Buffer.from(chainOf("frankel_sdk37_TEE_EC_2026")[0], "base64");
    expect(() =>
      attestationChainFacts([der.subarray(0, der.length - 20).toString("base64")], ""),
    ).toThrow(/attestation chain:/);
  });
});
