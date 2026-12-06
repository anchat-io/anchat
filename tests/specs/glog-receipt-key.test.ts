/**
 * The group log's receipt key pin: scripts/glog-receipt-key
 * writes the public half of GLOG_RECEIPT_KEY into the config overlay's keys/glogReceiptKeys.json
 * in the shape glogReceiptPin.ts reads, and never the seed.
 */
import { ed25519PublicKey, ed25519Sign, ed25519VerifyStrict } from "@/data/crypto/core";
import { readGlogReceiptPins } from "@/data/crypto/v2/glogReceiptPin";

interface Lib {
  TEST_ONLY_PUBLIC_KEYS: string[];
  parseSeedHex(raw: unknown): Uint8Array;
  receiptPublicKey(seed: Uint8Array): string;
  mergePin(
    file: object,
    ns: string,
    key: string,
    rotate?: boolean,
  ): Record<string, { public_keys: string[] }>;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/glog-receipt-key-lib.cjs");

const seed = new Uint8Array(32).fill(0x42);
const hex = Buffer.from(seed).toString("hex");

describe("glog-receipt-key", () => {
  it("pins the public half the functions sign under, in the shape the app reads", () => {
    const pub = lib.receiptPublicKey(lib.parseSeedHex(hex));
    expect(pub).toBe(Buffer.from(ed25519PublicKey(seed)).toString("base64"));
    const msg = new TextEncoder().encode("anchat-glog-receipt-v1");
    expect(ed25519VerifyStrict(ed25519Sign(seed, msg), msg, Buffer.from(pub, "base64"))).toBe(true);
    const file = lib.mergePin({}, "devnet/example-ns", pub);
    expect(readGlogReceiptPins(file).get("devnet/example-ns")?.length).toBe(1);
    // MUTATION: the seed written instead of the key.
    expect(JSON.stringify(file)).not.toContain(hex);
  });

  it("refuses a malformed seed without echoing it", () => {
    for (const bad of [undefined, "", "AB".repeat(32), "ab".repeat(31)]) {
      expect(() => lib.parseSeedHex(bad)).toThrow(/GLOG_RECEIPT_KEY/);
      try {
        lib.parseSeedHex(bad);
      } catch (e) {
        if (typeof bad === "string" && bad) expect((e as Error).message).not.toContain(bad);
      }
    }
  });

  it("is a rotation to change the pin: beside the old key, never a third, never a test key", () => {
    const a = lib.receiptPublicKey(lib.parseSeedHex(hex));
    const b = lib.receiptPublicKey(lib.parseSeedHex("43".repeat(32)));
    const c = lib.receiptPublicKey(lib.parseSeedHex("44".repeat(32)));
    const one = lib.mergePin({}, "devnet/ns", a);
    expect(lib.mergePin(one, "devnet/ns", a)).toEqual(one);
    expect(() => lib.mergePin(one, "devnet/ns", b)).toThrow(/rotation/);
    const two = lib.mergePin(one, "devnet/ns", b, true);
    expect(two["devnet/ns"].public_keys).toEqual([a, b]);
    expect(readGlogReceiptPins(two).get("devnet/ns")?.length).toBe(2);
    expect(() => lib.mergePin(two, "devnet/ns", c, true)).toThrow(/two keys/);
    for (const t of lib.TEST_ONLY_PUBLIC_KEYS)
      expect(() => lib.mergePin({}, "devnet/ns", t)).toThrow(/TEST_ONLY/);
  });
});
