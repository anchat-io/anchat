/**
 * The App Lock PIN check is bound to a key in this phone's secure hardware
 * (pinLock.ts, pinHardware.ts, crypto-core pin.rs).
 *
 *  - The iOS scalar derivation is the core's, and it agrees byte for byte with
 *    an independent implementation (@noble/curves' RFC 9380 hash_to_field) and
 *    with `tests/vectors/crypto-core-pin.json`, which `cargo test` runs too; a
 *    zero scalar is refused by name.
 *  - The whole tag, on both platforms, from the vector file through the seam.
 *  - The record `setPin` writes, exactly; the old (PBKDF2) shape refused by name.
 *  - The compare is constant-time (every byte read, whatever differs).
 *  - A copied record is no use under another phone's key.
 *  - A wrong PIN still counts toward the lockout, and so does one whose
 *    hardware step fails.
 *  - `pin.hardware_unavailable` is refused by name: nothing is stored, nothing
 *    in software.
 *  - A set that fails half-way keeps the old PIN; a set that lands removes the
 *    keys it superseded; a clear removes every key of the account and no other.
 *
 * The native module is the in-memory fake (tests/stubs/anchat-device-key.js):
 * a real P-256 ECDH for the Secure Enclave, a real HMAC for the Keystore.
 */
import { createHmac, hkdfSync, randomBytes as nodeRandomBytes } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";

import { hash_to_field } from "@noble/curves/abstract/hash-to-curve";
import { p256 } from "@noble/curves/p256";
import { sha256 as nobleSha256 } from "@noble/hashes/sha256";

import * as core from "@/data/crypto/core";

interface Vectors {
  dst: string;
  tag_info_label: string;
  scalar: Array<{ name: string; pin_key: string; scalar: string; point: string }>;
  chain: Array<{
    name: string;
    pin: string;
    kind: "unlock" | "duress";
    root_id: string;
    salt: string;
    m: number;
    t: number;
    p: number;
    pin_key: string;
    scalar: string;
    point: string;
    enclave_private_key: string;
    ecdh_shared: string;
    tag_info: string;
    ios_tag: string;
    keystore_hmac_key: string;
    android_tag: string;
  }>;
}
const V = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "crypto-core-pin.json"), "utf8"),
) as Vectors;

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

/** The scalar as @noble/curves computes it: RFC 9380 hash_to_field over n. */
function nobleScalar(k: Uint8Array): Uint8Array {
  const [[s]] = hash_to_field(k, 1, {
    DST: V.dst,
    p: p256.CURVE.n,
    m: 1,
    k: 128,
    expand: "xmd",
    hash: nobleSha256,
  });
  return unhex(s.toString(16).padStart(64, "0"));
}

interface DeviceKeyStub {
  __pinKeys: Map<string, { ec: Uint8Array; mac: Uint8Array }>;
  __pinCalls: Array<{ op: string; alias: string }>;
  __pinHolder: (holder: string) => void;
  __failPinCreate: (code: string | null) => void;
  __failPinDeletes: (message: string | null) => void;
  __failPinList: (message: string | null) => void;
}
interface SecureStub {
  __store: Map<string, string>;
  __failWrites: (message: string | null, onlyKeysWith?: string | null) => void;
}

/**
 * `kdf: "real"` runs the core's 64 MiB Argon2id: for the cases where the KDF's
 * output is what is checked (the record's tag, the vectors). `"cheap"` swaps in a
 * deterministic stand-in (tests/helpers/cheapPinKdf.ts) for the cases that hold
 * the attempt logic and the key lifecycle, which make many entries each and would
 * otherwise spend seconds of a parallel suite on a KDF they do not test.
 */
function setup(kdf: "real" | "cheap" = "real") {
  if (kdf === "cheap") {
    jest.doMock("@/data/crypto/core", () =>
      require("../helpers/cheapPinKdf").coreWithCheapArgon2(),
    );
  }
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let hw!: typeof import("@/features/auth/appLock/pinHardware");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let device!: DeviceKeyStub;
  let secure!: SecureStub;
  let lockState!: typeof import("@/features/auth/appLock/clearAppLockState");
  const sink = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  jest.doMock("@/infrastructure/logger/Logger", () => ({ logger: sink }));
  jest.doMock("@/infrastructure/logger", () => ({ logger: sink }));
  jest.isolateModules(() => {
    lockState = require("@/features/auth/appLock/clearAppLockState");
    pin = require("@/features/auth/appLock/pinLock");
    hw = require("@/features/auth/appLock/pinHardware");
    settings = require("@/features/auth/appLock/appLockSettings");
    device = require("anchat-device-key");
    secure = require("expo-secure-store");
  });
  // A doMock outlives the registry it was made for: the next setup decides again.
  jest.dontMock("@/data/crypto/core");
  return { pin, hw, settings, device, secure, lockState, sink };
}
type Fixture = ReturnType<typeof setup>;

afterEach(() => jest.resetModules());

const ROOT = "root-pin-hw";
const PIN_KEY = `applock.pin.${ROOT}`;
const DURESS_KEY = `applock.duress.${ROOT}`;
const FAIL_KEY = `applock.pinfail.${ROOT}`;
const PENDING = "applock.pending_clear";
const stored = (t: Fixture, key: string) =>
  JSON.parse(t.secure.__store.get(key) ?? "null") as Record<string, unknown> | null;
const keysOf = (t: Fixture) => [...t.device.__pinKeys.keys()].sort();

// ── The core's scalar, against an independent implementation ────────────────

describe("the iOS scalar derivation (core pin.rs)", () => {
  it.each(V.scalar.map(v => [v.name, v] as const))("vector %s: core = file = @noble", (_n, v) => {
    const k = unhex(v.pin_key);
    const scalar = core.pinScalar(k);
    expect(hex(scalar)).toBe(v.scalar);
    expect(hex(nobleScalar(k))).toBe(v.scalar);
    const point = core.p256PublicPoint(scalar);
    expect(hex(point)).toBe(v.point);
    expect(hex(p256.getPublicKey(scalar, false))).toBe(v.point);
  });

  it("agrees with @noble for fresh keys too", () => {
    for (let i = 0; i < 16; i++) {
      const k = new Uint8Array(nodeRandomBytes(32));
      expect(hex(core.pinScalar(k))).toBe(hex(nobleScalar(k)));
    }
  });

  it("refuses a zero scalar by name, and one not below the group order", () => {
    const zero = (() => {
      try {
        core.p256PublicPoint(new Uint8Array(32));
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(zero).toBeInstanceOf(core.CryptoCoreError);
    expect(zero).toMatchObject({ kind: "InvalidInput", message: expect.stringMatching(/zero/) });
    const n = unhex(p256.CURVE.n.toString(16).padStart(64, "0"));
    expect(() => core.p256PublicPoint(n)).toThrow(/group order/);
    expect(() => core.pinScalar(new Uint8Array(31))).toThrow(core.CryptoCoreError);
  });
});

// ── The whole tag through the seam, on both platforms ───────────────────────

describe("the hardware-bound tag (pinHardware.ts)", () => {
  it.each(V.chain.map(v => [v.name, v] as const))(
    "vector %s: Argon2id, then the enclave's ECDH through HKDF, or the Keystore's HMAC",
    async (_n, v) => {
      const t = setup();
      const k = await core.argon2id(new TextEncoder().encode(v.pin), unhex(v.salt), {
        memoryKib: v.m,
        passes: v.t,
        lanes: v.p,
        version: 0x13,
        tagLength: 32,
      });
      expect(hex(k)).toBe(v.pin_key);
      expect(hex(t.hw.iosTagInfo(v.root_id, v.kind))).toBe(v.tag_info);

      const alias = "pin.vector";
      t.device.__pinKeys.set(alias, {
        ec: unhex(v.enclave_private_key),
        mac: unhex(v.keystore_hmac_key),
      });
      const ios = await t.hw.secureEnclaveBinding.tag(alias, k, v.root_id, v.kind);
      expect(hex(ios)).toBe(v.ios_tag);
      const android = await t.hw.keystoreBinding.tag(alias, k, v.root_id, v.kind);
      expect(hex(android)).toBe(v.android_tag);
    },
  );

  it("is this platform's binding, and no platform without one", () => {
    const t = setup();
    expect(t.hw.pinHardware()).toBe(t.hw.secureEnclaveBinding); // the stub's Platform.OS is ios
    jest.isolateModules(() => {
      jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
      const { pinHardware, keystoreBinding } = require("@/features/auth/appLock/pinHardware");
      expect(pinHardware()).toBe(keystoreBinding);
    });
    jest.isolateModules(() => {
      jest.doMock("react-native", () => ({ Platform: { OS: "web" } }));
      const { pinHardware } = require("@/features/auth/appLock/pinHardware");
      expect(() => pinHardware()).toThrow(
        expect.objectContaining({ code: "pin.hardware_unavailable" }),
      );
    });
    // A doMock outlives the isolated registry: back to the suite's stub.
    jest.dontMock("react-native");
  });

  it("matches a key's generations whole: another account whose rootId extends this one is not this one", () => {
    const t = setup();
    const aliases = [
      "pin.unlock.r1.0123456789abcdef",
      "pin.unlock.r1.x.fedcba9876543210",
      "pin.duress.r1.1111111111111111",
      "pin.unlock.r1.notanid",
      "pin.unlock.r10.2222222222222222",
      "com.example.anchat.devicekey.r1",
    ];
    expect(t.hw.heldKeyIds(aliases, "unlock", "r1")).toEqual(["0123456789abcdef"]);
    expect(t.hw.heldKeyIds(aliases, "unlock", "r1.x")).toEqual(["fedcba9876543210"]);
    expect(t.hw.heldKeyIds(aliases, "duress", "r1")).toEqual(["1111111111111111"]);
  });
});

// ── The record ──────────────────────────────────────────────────────────────

describe("the stored record", () => {
  it("is { v: 2, kdf: argon2id, m, t, p, salt, tag, kind, key, length } and nothing else", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "123456", 6);
    const rec = stored(t, PIN_KEY)!;
    expect(Object.keys(rec).sort()).toEqual(
      ["v", "kdf", "m", "t", "p", "salt", "tag", "kind", "key", "length"].sort(),
    );
    expect(rec).toMatchObject({ v: 2, kdf: "argon2id", m: 65536, t: 3, p: 1, kind: "unlock" });
    expect(rec.length).toBe(6);
    expect(rec.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(rec.tag).toMatch(/^[0-9a-f]{64}$/);
    expect(rec.key).toMatch(/^[0-9a-f]{16}$/);

    await t.pin.setDuressPin(ROOT, "999999");
    const d = stored(t, DURESS_KEY)!;
    expect(Object.keys(d).sort()).toEqual(
      ["v", "kdf", "m", "t", "p", "salt", "tag", "kind", "key"].sort(),
    );
    expect(d).toMatchObject({ v: 2, kdf: "argon2id", kind: "duress" });
    expect(d.salt).not.toBe(rec.salt);
    expect(d.key).not.toBe(rec.key);
  });

  it("holds the hardware-bound tag: recomputed independently from the PIN and the enclave key", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "4711", 4);
    const rec = stored(t, PIN_KEY)!;
    const alias = `pin.unlock.${ROOT}.${String(rec.key)}`;
    const k = await core.argon2id(new TextEncoder().encode("4711"), unhex(String(rec.salt)), {
      memoryKib: 65536,
      passes: 3,
      lanes: 1,
      version: 0x13,
      tagLength: 32,
    });
    // Neither k nor anything computable from the record alone.
    expect(rec.tag).not.toBe(hex(k));
    const point = p256.getPublicKey(nobleScalar(k), false);
    const shared = p256.getSharedSecret(t.device.__pinKeys.get(alias)!.ec, point, true).subarray(1);
    const info = Buffer.concat([
      Buffer.from("anchat-pin-tag-v1"),
      Buffer.from(ROOT),
      Buffer.from("unlock"),
    ]);
    expect(rec.tag).toBe(
      Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), info, 32)).toString("hex"),
    );
  });

  it("on Android is the Keystore key's HMAC of k", async () => {
    const t = setup();
    t.pin.__setPinHardwareForTests(t.hw.keystoreBinding);
    t.device.__pinHolder("strongbox");
    await t.pin.setPin(ROOT, "4711", 4);
    const rec = stored(t, PIN_KEY)!;
    const alias = `pin.unlock.${ROOT}.${String(rec.key)}`;
    const k = await core.argon2id(new TextEncoder().encode("4711"), unhex(String(rec.salt)), {
      memoryKib: 65536,
      passes: 3,
      lanes: 1,
      version: 0x13,
      tagLength: 32,
    });
    const mac = createHmac("sha256", t.device.__pinKeys.get(alias)!.mac).update(k).digest("hex");
    expect(rec.tag).toBe(mac);
    expect(t.device.__pinCalls.map(c => c.op)).toEqual(["create", "mac"]);
    expect(await t.pin.verifyPin(ROOT, "4711", 1)).toEqual({ kind: "ok" });
  });

  // A Keystore that says its key is in secure hardware
  // without naming which (SECURITY_LEVEL_UNKNOWN_SECURE) is hardware; software
  // stays refused. MUTATION: `ANDROID_PIN_HOLDERS` without "unknown_secure"
  // fails the first expectation; with "software" the second.
  it("on Android accepts secure hardware of unnamed kind, and still refuses software", async () => {
    const t = setup();
    t.pin.__setPinHardwareForTests(t.hw.keystoreBinding);
    t.device.__pinHolder("unknown_secure");
    await t.pin.setPin(ROOT, "4711", 4);
    expect(await t.pin.verifyPin(ROOT, "4711", 1)).toEqual({ kind: "ok" });

    t.device.__pinHolder("software");
    await expect(t.pin.setPin(ROOT, "1234", 4)).rejects.toMatchObject({
      code: "pin.hardware_unavailable",
    });
    // The refused set left the earlier PIN in place.
    expect(await t.pin.verifyPin(ROOT, "4711", 1)).toEqual({ kind: "ok" });
  });

  it("is useless under another phone's key: the same record and the right PIN do not unlock", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "1234", 4);
    const rec = stored(t, PIN_KEY)!;
    const alias = `pin.unlock.${ROOT}.${String(rec.key)}`;
    // The record copied onto a phone whose enclave holds a different key under the name.
    t.device.__pinKeys.set(alias, {
      ec: p256.utils.randomPrivateKey(),
      mac: new Uint8Array(nodeRandomBytes(32)),
    });
    expect(await t.pin.verifyPin(ROOT, "1234", 1)).toMatchObject({ kind: "fail", attempts: 1 });
  });

  it("of the old shape (PBKDF2) is refused by name, for the check and the change alike", async () => {
    const t = setup();
    t.secure.__store.set(
      PIN_KEY,
      `{"saltHex":"00112233445566778899aabbccddeeff","hashHex":"${"ab".repeat(32)}","length":4,"iterations":5000}`,
    );
    const outdated = { name: "PinRecordOutdatedError", code: "pin.record_outdated" };
    await expect(t.pin.getPinLength(ROOT)).rejects.toMatchObject(outdated);
    await expect(t.pin.verifyPin(ROOT, "1234", 1)).rejects.toMatchObject(outdated);
    await expect(t.pin.matchesMainPin(ROOT, "1234")).rejects.toMatchObject(outdated);
    expect(t.secure.__store.has(FAIL_KEY)).toBe(false);
    // The way back: the PIN is set again.
    await t.pin.setPin(ROOT, "1234", 4);
    expect(await t.pin.verifyPin(ROOT, "1234", 1)).toEqual({ kind: "ok" });
  });
});

// ── Constant time ───────────────────────────────────────────────────────────

describe("the compare", () => {
  /** A byte array that records which indices were read. */
  function watched(bytes: Uint8Array, reads: Set<number>): Uint8Array {
    return new Proxy(bytes, {
      get(target, prop) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reads.add(Number(prop));
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      },
    });
  }

  it("reads every byte whatever byte differs (no early return)", () => {
    const { pin } = setup();
    for (const at of [0, 7, 31]) {
      const a = new Uint8Array(32).fill(5);
      const b = new Uint8Array(32).fill(5);
      b[at] = 6;
      const reads = new Set<number>();
      expect(pin.timingSafeEqual(watched(a, reads), watched(b, new Set()))).toBe(false);
      expect(reads.size).toBe(32);
    }
    expect(pin.timingSafeEqual(new Uint8Array(32).fill(9), new Uint8Array(32).fill(9))).toBe(true);
    expect(pin.timingSafeEqual(new Uint8Array(32), new Uint8Array(31))).toBe(false);
  });

  it("is the only compare of a tag in the PIN module", () => {
    const src = readFileSync(
      join(
        process.env.PIN_HW_ROOT ?? join(__dirname, "..", ".."),
        "src/features/auth/appLock/pinLock.ts",
      ),
      "utf8",
    );
    expect(src).toContain("return timingSafeEqual(tag, fromHex(rec.tag));");
    expect(src).not.toMatch(/rec\.tag\s*===|===\s*rec\.tag|hex\(tag\)\s*===/);
  });
});

// ── The lockout still counts ────────────────────────────────────────────────

describe("a wrong PIN still counts toward the lockout", () => {
  it("five wrong PINs start the first lockout, and the right PIN is not checked inside it", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    const now = 5_000_000;
    for (let i = 1; i <= 4; i++) {
      expect(await t.pin.verifyPin(ROOT, "0000", now)).toMatchObject({ kind: "fail", attempts: i });
    }
    expect(await t.pin.verifyPin(ROOT, "0000", now)).toMatchObject({
      kind: "fail",
      attempts: 5,
      retryAt: now + 30_000,
    });
    const calls = t.device.__pinCalls.length;
    expect(await t.pin.verifyPin(ROOT, "1234", now + 1)).toEqual({
      kind: "lockedOut",
      retryAt: now + 30_000,
    });
    // Inside the lockout, the hardware key is not even asked.
    expect(t.device.__pinCalls.length).toBe(calls);
  });

  it("an entry whose hardware step fails is counted, and is not a wrong PIN or an unlock", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    t.device.__pinKeys.clear(); // the key went: PIN_KEY_MISSING
    await expect(t.pin.verifyPin(ROOT, "1234", 1)).rejects.toMatchObject({
      code: "PIN_KEY_MISSING",
    });
    expect(stored(t, FAIL_KEY)).toMatchObject({ attempts: 1 });
    // The settings check of the same PIN says it could not check, never "no match".
    await expect(t.pin.matchesMainPin(ROOT, "1234")).rejects.toMatchObject({
      code: "PIN_KEY_MISSING",
    });
  });
});

// ── pin.hardware_unavailable ────────────────────────────────────────────────

describe("pin.hardware_unavailable is refused by name, never fallen back from", () => {
  it("the native refusal: no record, no key, no counter reset", async () => {
    const t = setup("cheap");
    t.secure.__store.set(FAIL_KEY, '{"attempts":3,"lockedUntil":0}');
    t.device.__failPinCreate("PIN_HARDWARE_UNAVAILABLE");
    const err = await t.pin.setPin(ROOT, "1234", 4).catch((e: unknown) => e);
    expect(err).toMatchObject({
      name: "PinHardwareUnavailableError",
      code: "pin.hardware_unavailable",
    });
    expect(t.secure.__store.has(PIN_KEY)).toBe(false);
    expect(t.device.__pinKeys.size).toBe(0);
    expect(stored(t, FAIL_KEY)).toMatchObject({ attempts: 3 });
    await expect(t.pin.setDuressPin(ROOT, "9999")).rejects.toMatchObject({
      code: "pin.hardware_unavailable",
    });
    expect(t.secure.__store.has(DURESS_KEY)).toBe(false);
  });

  it("a key held anywhere but the platform's hardware is refused the same way", async () => {
    const t = setup("cheap");
    t.device.__pinHolder("software");
    await expect(t.pin.setPin(ROOT, "1234", 4)).rejects.toMatchObject({
      code: "pin.hardware_unavailable",
    });
    expect(t.secure.__store.has(PIN_KEY)).toBe(false);
    t.pin.__setPinHardwareForTests(t.hw.keystoreBinding);
    t.device.__pinHolder("secure_enclave");
    await expect(t.pin.setPin(ROOT, "1234", 4)).rejects.toMatchObject({
      code: "pin.hardware_unavailable",
    });
    expect(t.secure.__store.has(PIN_KEY)).toBe(false);
  });

  it("another native failure keeps its own code (it is not 'no hardware')", async () => {
    const t = setup("cheap");
    t.device.__failPinCreate("PIN_KEY_CREATE_FAILED");
    const err = await t.pin.setPin(ROOT, "1234", 4).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "PIN_KEY_CREATE_FAILED" });
    expect((err as Error).name).not.toBe("PinHardwareUnavailableError");
  });
});

// ── Key lifecycle ───────────────────────────────────────────────────────────

describe("the hardware keys follow the records", () => {
  it("a set makes a fresh key and removes the one it superseded, per kind", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    await t.pin.setDuressPin(ROOT, "9999");
    const before = keysOf(t);
    expect(before).toHaveLength(2);
    await t.pin.setPin(ROOT, "5678", 4);
    const after = keysOf(t);
    expect(after).toHaveLength(2);
    // The duress key is untouched; the unlock key is a new generation.
    expect(after.filter(a => a.startsWith("pin.duress."))).toEqual(
      before.filter(a => a.startsWith("pin.duress.")),
    );
    expect(after.filter(a => a.startsWith("pin.unlock."))).not.toEqual(
      before.filter(a => a.startsWith("pin.unlock.")),
    );
    expect(await t.pin.verifyPin(ROOT, "5678", 1)).toEqual({ kind: "ok" });
    expect(await t.pin.verifyPin(ROOT, "1234", 1)).toMatchObject({ kind: "fail" });
  });

  it("a set whose record cannot be written keeps the old PIN working", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    t.secure.__failWrites("errSecInteractionNotAllowed", "applock.pin.");
    await expect(t.pin.setPin(ROOT, "5678", 4)).rejects.toThrow("errSecInteractionNotAllowed");
    t.secure.__failWrites(null);
    expect(await t.pin.verifyPin(ROOT, "1234", 1)).toEqual({ kind: "ok" });
    // The new key no record names is removed by the next set.
    expect(keysOf(t)).toHaveLength(2);
    await t.pin.setPin(ROOT, "2468", 4);
    expect(keysOf(t)).toHaveLength(1);
  });

  it("a superseded key whose delete fails is owed on the pending list and deleted at the next sweep", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    const [old] = keysOf(t);
    t.device.__failPinDeletes("errSecInteractionNotAllowed");
    // The set itself succeeds: the new record is written and checks the new PIN.
    await t.pin.setPin(ROOT, "5678", 4);
    expect(await t.pin.verifyPin(ROOT, "5678", 1)).toEqual({ kind: "ok" });
    expect(t.sink.error).toHaveBeenCalledWith("appLock.pin_superseded_key_kept", undefined, {
      kind: "unlock",
    });
    expect(JSON.parse(t.secure.__store.get(PENDING) ?? "null")).toEqual([{ pinKey: old }]);

    // A sweep while the delete is still refused keeps it owed.
    await t.lockState.finishPendingLockClears();
    expect(JSON.parse(t.secure.__store.get(PENDING) ?? "null")).toEqual([{ pinKey: old }]);
    expect(keysOf(t)).toContain(old);

    t.device.__failPinDeletes(null);
    await t.lockState.finishPendingLockClears();
    expect(keysOf(t)).not.toContain(old);
    expect(keysOf(t)).toHaveLength(1);
    expect(t.secure.__store.has(PENDING)).toBe(false);
    // The key in use was never touched.
    expect(await t.pin.verifyPin(ROOT, "5678", 1)).toEqual({ kind: "ok" });
  });

  it("the replaced record's key is owed even when the hardware cannot list its keys", async () => {
    const t = setup("cheap");
    await t.pin.setDuressPin(ROOT, "9999");
    const [old] = keysOf(t);
    t.device.__failPinList("errSecInteractionNotAllowed");
    t.device.__failPinDeletes("errSecInteractionNotAllowed");
    await t.pin.setDuressPin(ROOT, "8888");
    expect(JSON.parse(t.secure.__store.get(PENDING) ?? "null")).toEqual([{ pinKey: old }]);
    t.device.__failPinList(null);
    t.device.__failPinDeletes(null);
    await t.lockState.finishPendingLockClears();
    expect(keysOf(t)).toHaveLength(1);
    expect(keysOf(t)).not.toContain(old);
  });

  it("an owed key is deleted while its account is still here, and an owed clear of the account stays", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    const [old] = keysOf(t);
    // The account's own clear is owed (an erase in progress, the account still registered).
    t.secure.__store.set(PENDING, JSON.stringify([ROOT]));
    t.device.__failPinDeletes("refused");
    await t.pin.setPin(ROOT, "5678", 4);
    expect(JSON.parse(t.secure.__store.get(PENDING) ?? "null")).toEqual([ROOT, { pinKey: old }]);
    t.device.__failPinDeletes(null);
    await t.lockState.finishPendingLockClears();
    expect(keysOf(t)).not.toContain(old);
    // The account is still here (no registry says otherwise): its lock is kept.
    expect(JSON.parse(t.secure.__store.get(PENDING) ?? "null")).toEqual([ROOT]);
    expect(await t.pin.verifyPin(ROOT, "5678", 1)).toEqual({ kind: "ok" });
  });

  it("a pending list that is not a list of entries is left as it is, and nothing is deleted", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    const [old] = keysOf(t);
    t.secure.__store.set(PENDING, JSON.stringify([{ pinKey: old, extra: true }]));
    await t.lockState.finishPendingLockClears();
    expect(keysOf(t)).toEqual([old]);
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify([{ pinKey: old, extra: true }]));
  });

  it("clearPin removes every key of the account (both kinds), and no other account's", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    await t.pin.setDuressPin(ROOT, "9999");
    await t.pin.setPin(`${ROOT}.x`, "1234", 4); // a rootId that extends this one
    await t.pin.clearPin(ROOT);
    expect(keysOf(t)).toEqual([
      expect.stringMatching(new RegExp(`^pin\\.unlock\\.${ROOT}\\.x\\.`)),
    ]);
    expect(t.secure.__store.has(PIN_KEY)).toBe(false);
    expect(t.secure.__store.has(DURESS_KEY)).toBe(false);
  });

  it("clearPin throws when a key will not go (so a teardown keeps its clear pending)", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    t.device.__failPinDeletes("errSecInteractionNotAllowed");
    await expect(t.pin.clearPin(ROOT)).rejects.toMatchObject({ code: "PIN_KEY_DELETE_FAILED" });
    t.device.__failPinDeletes(null);
    await t.pin.clearPin(ROOT);
    expect(keysOf(t)).toEqual([]);
  });

  it("clearDuressPin removes the duress key only", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    await t.pin.setDuressPin(ROOT, "9999");
    await t.pin.clearDuressPin(ROOT);
    expect(keysOf(t)).toEqual([expect.stringMatching(/^pin\.unlock\./)]);
  });

  it("a duress PIN is checked under its own key, and counts like a wrong PIN", async () => {
    const t = setup("cheap");
    await t.pin.setPin(ROOT, "1234", 4);
    await t.pin.setDuressPin(ROOT, "9999");
    await t.settings.updateAppLockSettings(ROOT, {
      destruct: {
        onFails: { enabled: false, after: 10, action: "forgetDevice" },
        duress: { enabled: true, action: "forgetDevice" },
      },
    });
    expect(await t.pin.verifyPin(ROOT, "9999", 1)).toMatchObject({
      kind: "duress",
      action: "forgetDevice",
      attempts: 1,
    });
    const agreed = t.device.__pinCalls.filter(c => c.op === "agree").map(c => c.alias);
    expect(agreed.slice(-2).map(a => a.split(".")[1])).toEqual(["unlock", "duress"]);
  });
});
