/**
 * The wallet SDK's scrypt is the native core's.
 *
 * Signup hung at `[Auth] Creating wallet...` on the Pixel: `@rootwallet-io/root-core`
 * seals the wallet vault with scrypt at N = 2^18, r = 8, p = 1 (256 MiB), and ran
 * @noble's scrypt in JavaScript (minutes on Hermes) the moment the global `crypto`
 * stopped being react-native-quick-crypto's, whose `scryptSync` it probed for. The
 * SDK has one seam, `setNativeScrypt`; `sdkSeams.ts` fills it with the core's
 * asynchronous scrypt. This spec holds the three things that make that true:
 *
 *   1. it is the SAME module instance `@rootwallet-io/root` runs on, not a second copy of
 *      the SDK that the wallet never calls;
 *   2. the SDK's own async path (`deriveKeyScryptAsync`, and `createKeystore` /
 *      `decryptKeystore` over it: create and every unlock) calls the core, with the
 *      SDK's parameters, and gets the right bytes;
 *   3. nothing pretends to be Node's synchronous scrypt on the global.
 */
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { scrypt as nobleScrypt } from "@noble/hashes/scrypt";

import * as core from "@/data/crypto/core";
import "@/data/crypto/core/sdkSeams";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdk = require("@rootwallet-io/root-core") as typeof import("@rootwallet-io/root-core");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdkCrypto =
  require("@rootwallet-io/root-core/crypto") as typeof import("@rootwallet-io/root-core/crypto");

/** The repo's node_modules, found from where the SDK's own package.json resolves. */
function appNodeModules(): string {
  const manifest = require.resolve("@rootwallet-io/root/package.json");
  const marker = `${join("node_modules", ".pnpm")}`;
  return manifest.slice(0, manifest.indexOf(marker) + "node_modules".length);
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

afterEach(() => jest.restoreAllMocks());

describe("the seam is on the module the wallet runs on", () => {
  it("resolves @rootwallet-io/root-core to the very directory @rootwallet-io/root resolves it to", () => {
    // pnpm links a package's dependencies beside it in the virtual store, so the copy
    // @rootwallet-io/root loads is the sibling of its real directory; the app's own copy is
    // the one its direct dependency links to. Both must end in the same directory.
    const rootDir = realpathSync(dirname(require.resolve("@rootwallet-io/root/package.json")));
    const fromWallet = realpathSync(join(dirname(rootDir), "root-core"));
    const fromApp = realpathSync(join(appNodeModules(), "@rootwallet-io", "root-core"));
    // MUTATION: a second root-core (a different version or peer set) would be a seam
    // set on a module the wallet never calls.
    expect(fromApp).toBe(fromWallet);
  });

  it("is one instance behind both of its entry points", () => {
    expect(sdk.setNativeScrypt).toBe(sdkCrypto.setNativeScrypt);
    expect(sdk.deriveKeyScryptAsync).toBe(sdkCrypto.deriveKeyScryptAsync);
  });
});

describe("the SDK's own async path calls the core", () => {
  it("deriveKeyScryptAsync: the core's scrypt, the SDK's parameters, @noble's bytes", async () => {
    const spy = jest.spyOn(core, "scrypt");
    const salt = new Uint8Array(32).fill(7);
    const out = await sdk.deriveKeyScryptAsync("hunter2", salt, { N: 4096, r: 8, p: 1 });
    // MUTATION: no setNativeScrypt (or a seam on another instance) leaves this at 0
    // calls and the derivation in JavaScript.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2]).toEqual({ n: 4096, r: 8, p: 1, length: 32 });
    const reference = nobleScrypt(new TextEncoder().encode("hunter2"), salt, {
      N: 4096,
      r: 8,
      p: 1,
      dkLen: 32,
      maxmem: 1 << 30,
    });
    expect(hex(out.key)).toBe(hex(reference));
  });

  it("create and unlock of a vault at the SDK's default parameters (N=2^18, r=8, p=1)", async () => {
    const spy = jest.spyOn(core, "scrypt");
    const t0 = performance.now();
    const keystore = await sdk.createKeystore({ mnemonic: MNEMONIC, password: "correct horse" });
    const createMs = performance.now() - t0;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][2]).toEqual({ n: 262144, r: 8, p: 1, length: 32 });
    expect(keystore.crypto.kdfparams).toMatchObject({ N: 262144, r: 8, p: 1 });

    const t1 = performance.now();
    const opened = await sdk.decryptKeystore(keystore, "correct horse");
    const unlockMs = performance.now() - t1;
    expect(opened).toBe(MNEMONIC);
    // Every sign-in derives the key again, through the core.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][2]).toEqual({ n: 262144, r: 8, p: 1, length: 32 });
    await expect(sdk.decryptKeystore(keystore, "wrong password")).rejects.toThrow();
    // The native derivation takes under a second on a Mac; pure JS would be tens of seconds.
    expect(createMs).toBeLessThan(15_000);
    expect(unlockMs).toBeLessThan(15_000);
  }, 120_000);

  it("the core refuses parameters past its bound, by name, and says the bound", async () => {
    await expect(
      core.scrypt(new Uint8Array(1), new Uint8Array(16), { n: 2 ** 21, r: 8, p: 1, length: 32 }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("power of two in 2..=2^20"),
    });
  });
});

describe("nothing pretends to be Node's scrypt", () => {
  it("the global crypto has no scryptSync (it would run on the JS thread)", () => {
    expect((globalThis.crypto as unknown as Record<string, unknown>).scryptSync).toBeUndefined();
  });
});
