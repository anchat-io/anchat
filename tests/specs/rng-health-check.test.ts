/**
 * The fail-closed entropy gate (threat T11), the one source it
 * guards, and the recovery phrase behind it.
 *
 * ONE SOURCE. The app's randomness is the native core's CSPRNG, and
 * the check runs inside it. What Rust can prove — a constant, all-zero or tiny-
 * alphabet source is refused, and every keygen is closed until the check has
 * passed — is proved there (`native/crypto-core/src/rng.rs` unit tests,
 * `tests/gate.rs`, which runs in a process of its own because the core's flag is
 * process-wide). This file holds what only the app can show: that the global
 * `crypto.getRandomValues` libraries use IS the core's, that it keeps the Web
 * Crypto contract, and that the recovery phrase draws through the gate.
 */
import * as core from "@/data/crypto/core";
import { installCoreGlobalCrypto } from "@/data/crypto/core/globalCrypto";
import {
  runRngHealthCheck,
  requireHealthyRng,
  RngHealthCheckError,
} from "@/data/crypto/rng/healthCheck";
import { MnemonicManager } from "@/data/crypto/mnemonic/MnemonicManager";

afterEach(() => {
  jest.restoreAllMocks();
});

describe("the gate", () => {
  it("passes on the platform source and stays passed", () => {
    expect(() => runRngHealthCheck()).not.toThrow();
    expect(() => runRngHealthCheck()).not.toThrow();
    expect(() => requireHealthyRng()).not.toThrow();
  });

  it("is the core's answer, not a flag of the app's", () => {
    // MUTATION: a requireHealthyRng that kept its own `passed` boolean would not
    // see the core refuse.
    jest.spyOn(core, "rngRequireHealthy").mockImplementation(() => {
      throw new RngHealthCheckError("keygen attempted before the boot-time check passed");
    });
    expect(() => requireHealthyRng()).toThrow(/before the boot-time check passed/);
  });

  it("runs the check in the core", () => {
    const spy = jest.spyOn(core, "rngHealthCheck");
    runRngHealthCheck();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("the global crypto.getRandomValues", () => {
  it("draws from the core", () => {
    const spy = jest.spyOn(core, "randomBytes");
    const out = crypto.getRandomValues(new Uint8Array(40));
    expect(spy).toHaveBeenCalledWith(40);
    expect(out.some(b => b !== 0)).toBe(true);
  });

  it("fills exactly the window of a view and nothing around it", () => {
    const backing = new Uint8Array(32);
    const view = backing.subarray(8, 24);
    crypto.getRandomValues(view);
    expect(backing.subarray(0, 8).every(b => b === 0)).toBe(true);
    expect(backing.subarray(24).every(b => b === 0)).toBe(true);
    expect(view.some(b => b !== 0)).toBe(true);
  });

  it("fills wider integers and refuses floats, as Web Crypto does", () => {
    expect(crypto.getRandomValues(new Uint32Array(8)).some(w => w !== 0)).toBe(true);
    expect(() => crypto.getRandomValues(new Float64Array(2) as never)).toThrow(TypeError);
    expect(() => crypto.getRandomValues(null as never)).toThrow(TypeError);
  });

  it("refuses more than 65536 bytes in one call, by the name Web Crypto gives", () => {
    expect(() => crypto.getRandomValues(new Uint8Array(65537))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
    expect(() => crypto.getRandomValues(new Uint8Array(65536))).not.toThrow();
  });

  it("makes version-4 UUIDs", () => {
    const a = crypto.randomUUID();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(crypto.randomUUID()).not.toBe(a);
  });

  it("holds crypto.subtle.digest for the SDK, answered by the core's SHA-2", async () => {
    // The Orama SDK hashes a device's key and an attestation binding through it.
    const data = new TextEncoder().encode("anchat");
    const { createHash } = await import("node:crypto");
    for (const [name, algo] of [
      ["SHA-256", "sha256"],
      ["SHA-512", "sha512"],
    ] as const) {
      const got = Buffer.from(await crypto.subtle.digest(name, data)).toString("hex");
      expect(got).toBe(createHash(algo).update(data).digest("hex"));
    }
    // A view with an offset digests its window only.
    const wide = new Uint8Array([9, 9, ...data, 9]);
    const view = wide.subarray(2, 2 + data.length);
    expect(Buffer.from(await crypto.subtle.digest({ name: "SHA-256" }, view)).toString("hex")).toBe(
      createHash("sha256").update(data).digest("hex"),
    );
    await expect(crypto.subtle.digest("SHA-1", data)).rejects.toMatchObject({
      name: "NotSupportedError",
    });
    // Nothing else of `subtle` is pretended.
    expect((crypto.subtle as unknown as Record<string, unknown>).importKey).toBeUndefined();
  });

  it("is installed over whatever was there, and again after a second install", () => {
    Object.defineProperty(globalThis, "crypto", {
      value: { marker: 1 },
      configurable: true,
      writable: true,
    });
    installCoreGlobalCrypto();
    expect((globalThis.crypto as { marker?: number }).marker).toBeUndefined();
    expect(typeof globalThis.crypto.getRandomValues).toBe("function");
  });

  it("is the same object every time, for the libraries that captured it when they loaded", () => {
    const first = globalThis.crypto;
    installCoreGlobalCrypto();
    installCoreGlobalCrypto();
    expect(globalThis.crypto).toBe(first);
  });

  it("brings the library's draw through the gate: a core that refuses stops it", () => {
    jest.spyOn(core, "randomBytes").mockImplementation(() => {
      throw new RngHealthCheckError("keygen attempted before the boot-time check passed");
    });
    expect(() => crypto.getRandomValues(new Uint8Array(8))).toThrow(RngHealthCheckError);
  });
});

describe("recovery phrase", () => {
  it("is not generated from a source the core refuses", () => {
    // The phrase is the master secret every other key derives from, and it was
    // the one secret generated outside the gate. From a refused source, no phrase.
    jest.spyOn(core, "rngHealthCheck").mockImplementation(() => {
      throw new RngHealthCheckError("repeated sample - source is not random");
    });
    expect(() => MnemonicManager.generateMnemonic(12)).toThrow(RngHealthCheckError);
  });

  it("is generated from a healthy source", () => {
    const phrase = MnemonicManager.generateMnemonic(12);
    expect(phrase.split(" ")).toHaveLength(12);
    expect(MnemonicManager.validateMnemonic(phrase)).toBe(true);
  });

  it("draws its entropy through the core", () => {
    const spy = jest.spyOn(core, "randomBytes");
    MnemonicManager.generateMnemonic(12);
    expect(spy).toHaveBeenCalled();
  });
});
