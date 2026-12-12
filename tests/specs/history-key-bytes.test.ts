/**
 * The history key crosses the bridge as bytes, both ways: the module hands it over as a
 * Uint8Array and takes it as one, and no string of the key is made on the source path. A JS
 * string cannot be zeroed: one made of the key stayed in the Hermes heap after every lock, when
 * the vault had zeroed all its own copies.
 *
 * MUTATION caught: the base64 string path restored (the module answering a string, the source
 * encoding or decoding one) fails the stub's refusal of a string and the source reads below.
 *
 * The native module is the stub (it refuses anything but bytes, as the module's signatures do);
 * the last section reads the Kotlin and the Swift themselves.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as deviceKey from "anchat-device-key";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";

const stub = deviceKey as unknown as {
  __historyKeys: () => Map<string, Uint8Array>;
  __resetHistory: () => void;
};

const root = join(__dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

afterEach(() => stub.__resetHistory());

describe("the history key as bytes", () => {
  it("is stored and read back as bytes, each read a copy of its own", async () => {
    const key = new Uint8Array(randomBytes(32));
    await nativeHistoryKeySource.store("root-bytes", key);
    const first = await nativeHistoryKeySource.read("root-bytes");
    expect(first).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(first!).equals(Buffer.from(key))).toBe(true);
    // The caller zeroes what it was given; the next read is whole again.
    first!.fill(0);
    const second = await nativeHistoryKeySource.read("root-bytes");
    expect(Buffer.from(second!).equals(Buffer.from(key))).toBe(true);
  });

  it("is refused as a string", async () => {
    await expect(
      deviceKey.historyKeyStore(
        "root-bytes",
        Buffer.from(randomBytes(32)).toString("base64") as unknown as Uint8Array,
      ),
    ).rejects.toMatchObject({ code: "HISTORY_KEY_INVALID" });
    expect(stub.__historyKeys().has("root-bytes")).toBe(false);
  });

  it("makes no string of the key on the source path", () => {
    const src = read("src/infrastructure/keychain/historyKeyNative.ts");
    expect(src).not.toMatch(/toBase64|fromBase64|base64/i);
    const index = read("modules/anchat-device-key/src/index.ts");
    expect(index).toMatch(/historyKeyRead\(id: string\): Promise<Uint8Array \| null>;/);
    expect(index).toMatch(/historyKeyStore\(id: string, key: Uint8Array\): Promise<void>;/);
  });

  it("Android: the module takes and returns a ByteArray, the screen asked after the read", () => {
    const kt = read(
      "modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
    );
    const store = kt.slice(kt.indexOf('AsyncFunction("historyKeyStore")'));
    expect(store.slice(0, store.indexOf("\n"))).toMatch(/\{ id: String, key: ByteArray ->/);
    const readFn = kt.slice(kt.indexOf('AsyncFunction("historyKeyRead")'));
    const body = readFn.slice(0, readFn.indexOf("\n    }\n"));
    expect(body).not.toMatch(/Base64/);
    // A screen gone off during the read: the bytes zeroed, nothing handed over.
    expect(body).toMatch(
      /requireScreenOn\(\)\s*\n\s*\} catch \(e: DeviceKeyException\) \{\s*opened\.fill\(0\)\s*throw e\s*\}\s*opened$/,
    );
  });

  it("iOS: the module takes and returns Data", () => {
    const swift = read("modules/anchat-device-key/ios/AnchatDeviceKeyModule.swift");
    expect(swift).toMatch(/AsyncFunction\("historyKeyStore"\) \{ \(id: String, data: Data\) in/);
    const readFn = swift.slice(swift.indexOf('AsyncFunction("historyKeyRead")'));
    const body = readFn.slice(0, readFn.indexOf("AsyncFunction(", 10));
    expect(body).toMatch(/-> Data\? in/);
    expect(body).not.toMatch(/base64EncodedString/);
  });

  it("Android: a refusal says the Keystore's own answer, and each read its time", () => {
    const kt = read(
      "modules/anchat-device-key/android/src/main/java/expo/modules/anchatdevicekey/AnchatDeviceKeyModule.kt",
    );
    const failure = kt.slice(kt.indexOf("private fun historyFailure("));
    expect(failure.slice(0, failure.indexOf("\n  }\n"))).toMatch(
      /"history key refused \(lock screen: \$locked, before: \$lockedBefore, device locked: \$deviceLocked\): " \+\s*keystoreRefusal\(e\)/,
    );
    const refusal = kt.slice(kt.indexOf("private fun keystoreRefusal("));
    expect(refusal.slice(0, refusal.indexOf("\n  }\n"))).toMatch(/numericErrorCode/);
    const open = kt.slice(kt.indexOf("private fun openHistoryKey("));
    expect(open.slice(0, open.indexOf("\n  }\n"))).toMatch(/SystemClock\.elapsedRealtime\(\)/);
  });
});
