/**
 * The wallet SDK (`@rootwallet-io/root`) derives the standard addresses.
 *
 * The SDK holds every key the app sends from; a derivation that drifted (another
 * path, another curve step, another encoding) would put a user's money on an
 * address no other wallet restores from the same twelve words. This spec does
 * not compare the SDK with itself: each address is computed a second time, here,
 * from the published standards with libraries the SDK does not hand us
 * (@scure/bip39 for the seed, @scure/bip32 for BIP-32, SLIP-10 written out over
 * @noble's HMAC for Solana, @noble's keccak / ripemd160 and @scure's bech32 and
 * base58 for the encodings), and for the BIP-39 test mnemonic also against the
 * values the standards themselves publish:
 *
 *   - EVM, BIP-44 m/44'/60'/0'/0/0, EIP-55 checksummed;
 *   - Solana, SLIP-10 ed25519 m/44'/501'/0'/0' (the path Phantom and Solflare use);
 *   - Bitcoin, BIP-84 P2WPKH m/84'/0'/0'/0/0, mainnet `bc1…` — the address the
 *     app shows as the account's Bitcoin address (`activeAccount.addresses.bitcoin`);
 *   - the identity hash the app takes its rootId from: HKDF-SHA256 of the BIP-39
 *     seed, salt "rootwallet-identity-v1", no info, 32 bytes (SeedStorage.ts).
 */
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { base58, bech32 } from "@scure/base";
import { secp256k1 } from "@noble/curves/secp256k1";
import { ed25519 } from "@noble/curves/ed25519";
import { hmac } from "@noble/hashes/hmac";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import { ripemd160 } from "@noble/hashes/ripemd160";
import { keccak_256 } from "@noble/hashes/sha3";

import "@/data/crypto/core/sdkSeams";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdk = require("@rootwallet-io/root") as typeof import("@rootwallet-io/root");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sdkNode = require("@rootwallet-io/root/node") as typeof import("@rootwallet-io/root/node");

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);

/** The BIP-39 test mnemonic (all-zero entropy), the one the BIP-84 and wallet vectors use. */
const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
/** A second mnemonic from the BIP-39 vectors (0x7f… entropy), so no single vector carries the proof. */
const SECOND_MNEMONIC =
  "legal winner thank year wave sausage worth useful legal winner thank yellow";

/** EIP-55: the address's hex, upper-cased where keccak of the lower-case hex has a nibble ≥ 8. */
function eip55(addressHex: string): string {
  const lower = addressHex.toLowerCase();
  const hash = hex(keccak_256(utf8(lower)));
  let out = "0x";
  for (let i = 0; i < lower.length; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

function evmAddress(seed: Uint8Array): string {
  const key = HDKey.fromMasterSeed(seed).derive("m/44'/60'/0'/0/0");
  const uncompressed = secp256k1.getPublicKey(key.privateKey!, false);
  return eip55(hex(keccak_256(uncompressed.slice(1)).slice(-20)));
}

function bitcoinP2wpkh(seed: Uint8Array): string {
  const key = HDKey.fromMasterSeed(seed).derive("m/84'/0'/0'/0/0");
  const program = ripemd160(sha256(key.publicKey!));
  return bech32.encode("bc", [0, ...bech32.toWords(program)]);
}

/** SLIP-10 for ed25519: hardened steps only, from the "ed25519 seed" master. */
function solanaAddress(seed: Uint8Array): string {
  let node = hmac(sha512, utf8("ed25519 seed"), seed);
  for (const index of [44, 501, 0, 0]) {
    const data = new Uint8Array(37);
    data.set(node.slice(0, 32), 1);
    new DataView(data.buffer).setUint32(33, (index | 0x80000000) >>> 0, false);
    node = hmac(sha512, node.slice(32), data);
  }
  return base58.encode(ed25519.getPublicKey(node.slice(0, 32)));
}

function identityHash(seed: Uint8Array): Uint8Array {
  return hkdf(sha256, seed, utf8("rootwallet-identity-v1"), new Uint8Array(0), 32);
}

/** The addresses the SDK gives an imported wallet, the way the app's wallet gets them. */
async function sdkAddresses(mnemonic: string) {
  const wallet = new sdk.Wallet({
    chains: ["solana", "ethereum", "bitcoin"],
    // Nothing may leave: importing derives keys and opens no connection.
    rpc: {
      solana: "https://solana.invalid",
      ethereum: "https://ethereum.invalid",
      bitcoin: "https://bitcoin.invalid",
    },
    fetch: (async (input: unknown) => {
      throw new Error(`the derivation spec made a request: ${String(input)}`);
    }) as typeof fetch,
    storage: new sdkNode.MemoryStorageAdapter(),
    autoLockTimeout: 0,
  });
  const account = await wallet.import({ mnemonic, password: "vector-spec-Kq7#wLz2" });
  return account.addresses;
}

describe("the wallet SDK derives the standard addresses", () => {
  it("the BIP-39 test mnemonic: the values the standards publish, computed independently too", async () => {
    const seed = mnemonicToSeedSync(TEST_MNEMONIC);
    // Published: BIP-84's own test vector; the BIP-44 ETH and SLIP-10 SOL account 0
    // of this mnemonic in every standard wallet.
    expect(bitcoinP2wpkh(seed)).toBe("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
    expect(evmAddress(seed)).toBe("0x9858EfFD232B4033E47d90003D41EC34EcaEda94");
    expect(solanaAddress(seed)).toBe("HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk");

    const addresses = await sdkAddresses(TEST_MNEMONIC);
    // MUTATION: another path, coin type or encoding in the SDK moves these.
    expect(addresses.bitcoin).toBe("bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
    expect(addresses.evm).toBe("0x9858EfFD232B4033E47d90003D41EC34EcaEda94");
    expect(addresses.solana).toBe("HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk");
  }, 120_000);

  it("a second mnemonic: the SDK equals the independent derivation", async () => {
    const seed = mnemonicToSeedSync(SECOND_MNEMONIC);
    const addresses = await sdkAddresses(SECOND_MNEMONIC);
    expect(addresses.bitcoin).toBe(bitcoinP2wpkh(seed));
    expect(addresses.evm).toBe(evmAddress(seed));
    expect(addresses.solana).toBe(solanaAddress(seed));
  }, 120_000);

  it("the identity hash the rootId is cut from is HKDF-SHA256 of the BIP-39 seed", () => {
    for (const mnemonic of [TEST_MNEMONIC, SECOND_MNEMONIC]) {
      const seed = mnemonicToSeedSync(mnemonic);
      expect(hex(sdk.computeIdentityHash(seed))).toBe(hex(identityHash(seed)));
    }
    // Pinned, so a change of salt or length on both sides at once is still seen:
    // every rootId on every phone is cut from this value.
    expect(hex(sdk.computeIdentityHash(mnemonicToSeedSync(TEST_MNEMONIC)))).toBe(
      "3d8f5bd06ee54a13178c9f435455165ac5676908f86a4898913d49a99f3e9814",
    );
  });
});

describe("the wallet SDK the app is built with", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require("node:path") as typeof import("node:path");
  const ROOT = join(__dirname, "..", "..");

  it("is @rootwallet-io 0.9.4, both packages at one exact version, from npmjs.org", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    // Exact and equal: the scrypt seam is set on the one root-core the SDK runs on.
    expect(pkg.dependencies["@rootwallet-io/root"]).toBe("0.9.4");
    expect(pkg.dependencies["@rootwallet-io/root-core"]).toBe("0.9.4");
    const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
    // The integrity npmjs.org serves for 0.9.4 (the public registry; MIT). No private
    // registry is involved: a different tarball under the same version fails here.
    expect(lock).toContain(
      "'@rootwallet-io/root@0.9.4':\n    resolution: {integrity: sha512-VwFngZ7aOeqvgocniIPiaYl75flp5NuS6TqnK/feFUMYEgzGd0HKsg/2YCOVuSBsdXv05iLsETG1/ntwPU4yfQ==}",
    );
    expect(lock).toContain(
      "'@rootwallet-io/root-core@0.9.4':\n    resolution: {integrity: sha512-ZNAtFJhbdgOBSL5WKBhUtfXnhpg3ZGERKrvgTOk18djyD6cbs+ExzlyPjMFITj/Ujany5+jFsXs5VoxscRTEEQ==}",
    );
  });
});
