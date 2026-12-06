/**
 * The seam between the app and the native crypto core: a build
 * without the core, or with a stale one, FAILS where it is loaded and says what
 * to do; the core's failures reach the app as distinct classes; and the version
 * the code expects is the crate's.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as core from "@/data/crypto/core";
import { mapCoreError } from "@/data/crypto/core/errors";
import { EXPECTED_CORE_VERSION } from "@/data/crypto/core/native";

describe("the build has the core it expects", () => {
  it("expects the version native/crypto-core declares", () => {
    const manifest = readFileSync(
      resolve(__dirname, "../../native/crypto-core/Cargo.toml"),
      "utf8",
    );
    const declared = /^version = "([^"]+)"/m.exec(manifest)?.[1];
    expect(EXPECTED_CORE_VERSION).toBe(declared);
  });

  it("and the module the app links is the same version", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(__dirname, "../../modules/anchat-crypto-core/package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe(EXPECTED_CORE_VERSION);
  });

  it("stops at load, with the instructions, when the module is not in the build", () => {
    jest.isolateModules(() => {
      jest.doMock("anchat-crypto-core", () => {
        throw new Error("TurboModuleRegistry: 'AnchatCryptoCore' could not be found");
      });
      let thrown: unknown;
      try {
        require("@/data/crypto/core/native");
      } catch (e) {
        thrown = e;
      }
      const { CryptoCoreUnavailableError } = require("@/data/crypto/core/errors");
      expect(thrown).toBeInstanceOf(CryptoCoreUnavailableError);
      expect((thrown as Error).message).toMatch(/pnpm crypto-core:build/);
      // The underlying reason is kept, not replaced.
      expect(((thrown as Error).cause as Error).message).toMatch(/could not be found/);
    });
  });

  it("stops at load on a stale binary, naming both versions", () => {
    jest.isolateModules(() => {
      jest.doMock("anchat-crypto-core", () => ({
        coreInfo: () => ({ version: "0.0.1", crates: [] }),
      }));
      let thrown: unknown;
      try {
        require("@/data/crypto/core/native");
      } catch (e) {
        thrown = e;
      }
      expect((thrown as Error).message).toMatch(/version 0\.0\.1/);
      expect((thrown as Error).message).toContain(EXPECTED_CORE_VERSION);
    });
  });
});

describe("the token exports (POPRF, version 0.10.0)", () => {
  it("are on the surface the app calls", () => {
    for (const name of [
      "introTokenInput",
      "lookupTokenInput",
      "voprfBlind",
      "voprfBlindDerand",
      "voprfFinalizeBatch",
      "poprfBlind",
      "poprfBlindDerand",
      "poprfTweakedKey",
      "poprfFinalize",
      "poprfFinalizeBatch",
    ] as const) {
      expect(typeof core[name]).toBe("function");
    }
    // MUTATION: the POPRF exports added without the version moving — a phone with the
    // 0.9.0 binary would boot and fail at its first issuance instead of at load.
    expect(versionAtLeast(EXPECTED_CORE_VERSION, [0, 10, 0])).toBe(true);
  });

  it("no longer derive per-epoch keys: the token keys are one root per label (POPRF)", () => {
    // MUTATION: keep the VOPRF per-month derivation beside the POPRF root — two paths.
    for (const name of ["voprfDerivePublicKey", "voprfDerivePublicKeyFor"]) {
      expect((core as Record<string, unknown>)[name]).toBeUndefined();
    }
  });
});

/** `version` (major.minor.patch) is at least `floor`. */
function versionAtLeast(version: string, floor: [number, number, number]): boolean {
  const parts = version.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== floor[i]) return parts[i] > floor[i];
  }
  return true;
}

describe("the group log exports (version 0.10.0)", () => {
  it("are on the surface the app calls", () => {
    for (const name of [
      "sealToKey",
      "openWithKey",
      "sealToKeyCapacity",
      "ed25519BlindPublicKey",
      "ed25519BlindSign",
      "glogTokenBlindParam",
      "glogTokenPublic",
      "glogTokenSign",
      "glogMemberKeys",
      "glogOwnerKeys",
      "glogRecoveryKeys",
    ] as const) {
      expect(typeof core[name]).toBe("function");
    }
    // MUTATION: the group log exports added without the version moving — a phone with
    // the 0.9.0 binary would boot and fail at its first seal instead of at load.
    expect(versionAtLeast(EXPECTED_CORE_VERSION, [0, 10, 0])).toBe(true);
  });
});

describe("the suite-2 exports (version 0.12.0)", () => {
  it("are on the surface the app calls", () => {
    for (const name of [
      "mlkem768SplitKeyFromSeed",
      "mlkem768Encapsulate1",
      "mlkem768Encapsulate1Derand",
      "mlkem768Encapsulate2",
      "mlkem768DecapsulateParts",
      "rsEncode",
      "rsDecode",
    ] as const) {
      expect(typeof core[name]).toBe("function");
    }
    // MUTATION: the braid's exports added without the version moving — a phone with
    // the 0.11.0 binary would boot and fail at its first epoch instead of at load.
    expect(versionAtLeast(EXPECTED_CORE_VERSION, [0, 12, 0])).toBe(true);
  });

  it("names the two refusals of an encapsulation key apart", () => {
    const tagged = (tag: string) => ({ tag, inner: {} });
    // MUTATION: either folded into CryptoCoreError — pq-ek-mismatch and
    // pq-ek-invalid read alike, and the braid cannot say which.
    expect(mapCoreError(tagged("PqEkMismatch"))).toBeInstanceOf(core.PqEkMismatchError);
    expect(mapCoreError(tagged("PqEkInvalid"))).toBeInstanceOf(core.PqEkInvalidError);
    expect(mapCoreError(tagged("PqC1Mismatch"))).toBeInstanceOf(core.PqC1MismatchError);
  });
});

describe("a failure of the core keeps its identity", () => {
  const tagged = (tag: string, inner?: Record<string, unknown>) => ({ tag, inner });

  it("keeps the facts apart", () => {
    expect(mapCoreError(tagged("RngUnhealthy", { reason: "all-zero sample" }))).toBeInstanceOf(
      core.RngHealthCheckError,
    );
    expect(mapCoreError(tagged("RngUnhealthy", { reason: "all-zero sample" }))).toMatchObject({
      reason: "all-zero sample",
    });
    // "checked and failed" and "nobody checked" are both the gate, with their own words.
    expect((mapCoreError(tagged("RngNotChecked")) as Error).message).toMatch(
      /before the boot-time check passed/,
    );
    expect(mapCoreError(tagged("AuthenticationFailed"))).toBeInstanceOf(
      core.CryptoAuthenticationError,
    );
    expect(
      mapCoreError(tagged("InvalidLength", { what: "k", expected: 32, got: 3 })),
    ).toMatchObject({
      kind: "InvalidLength",
      message: "k must be 32 bytes, got 3",
    });
    for (const kind of ["RngFailed", "InvalidInput", "KdfParams", "Internal"]) {
      expect(mapCoreError(tagged(kind, { reason: "r" }))).toMatchObject({ kind, message: "r" });
    }
  });

  it("keeps a VOPRF proof that fails apart from an answer that does not decode", () => {
    // MUTATION: map ProofInvalid to CryptoCoreError, or AnswerMalformed to
    // InvalidInput, and a server that misbehaved reads as one that misspoke (or as
    // the caller's own mistake).
    expect(mapCoreError(tagged("ProofInvalid"))).toBeInstanceOf(core.CryptoProofError);
    expect(mapCoreError(tagged("AnswerMalformed", { reason: "proof" }))).toMatchObject({
      kind: "AnswerMalformed",
      message: "proof",
    });
  });

  it("keeps the seal's three facts apart", () => {
    // MUTATION: fold any of them into CryptoCoreError, and "too large for its class",
    // "bytes no sealer makes" and "a suite this build cannot read" read alike.
    expect(mapCoreError(tagged("PlaintextTooLarge", { length: 9, capacity: 8 }))).toBeInstanceOf(
      core.CryptoPlaintextTooLargeError,
    );
    expect(mapCoreError(tagged("PlaintextTooLarge", { length: 9, capacity: 8 }))).toMatchObject({
      length: 9,
      capacity: 8,
    });
    expect(mapCoreError(tagged("SealMalformed", { reason: "pad-length: x" }))).toMatchObject({
      name: "CryptoSealMalformedError",
      reason: "pad-length: x",
    });
    expect(mapCoreError(tagged("SuiteUnsupported", { suite: 9 }), "sealed box")).toMatchObject({
      name: "UnsupportedSuiteError",
      suite: 9,
    });
  });

  it("passes anything that is not the core's error through untouched", () => {
    const typeError = new TypeError("could not lower the argument");
    expect(mapCoreError(typeError)).toBe(typeError);
    const other = { tag: "Unrelated" };
    expect(mapCoreError(other)).toBe(other);
  });

  it("reaches the app as the class, from a real call", () => {
    expect(() =>
      core.secretboxOpen(new Uint8Array(32), new Uint8Array(24), new Uint8Array(16)),
    ).toThrow(core.CryptoAuthenticationError);
  });
});
