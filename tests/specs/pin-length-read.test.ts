/**
 * "no PIN is stored" and "the store would not read" are two facts.
 *
 * `getPinLength` swallowed every error and answered null, so the lock screen drew
 * a four-digit pad (`pinLength ?? 4`) for a six-digit PIN whose record merely
 * could not be read right after boot. Null now means only "no PIN"; a store that
 * cannot be read throws, and the resolver turns that into a covered, retryable
 * state (app-lock-resolver.test.ts).
 */
import { randomBytes as nodeRandomBytes } from "crypto";

interface SecureStub {
  __store: Map<string, string>;
  __failReads: (message: string | null) => void;
}

/** The PIN module and the secure-store stub it talks to, from one module registry. */
function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let secure!: SecureStub;
  jest.isolateModules(() => {
    pin = require("@/features/auth/appLock/pinLock");
    secure = require("expo-secure-store");
  });
  return { pin, secure };
}

const ROOT = "root-pin-length";
const PIN_KEY = `applock.pin.${ROOT}`;
// A v2 unlock record as setPin writes it (pinLock.ts); its tag is never checked here.
const record = (length: 4 | 6) =>
  JSON.stringify({
    v: 2,
    kdf: "argon2id",
    m: 65536,
    t: 3,
    p: 1,
    salt: "00".repeat(16),
    tag: "ab".repeat(32),
    kind: "unlock",
    key: "0123456789abcdef",
    length,
  });

afterEach(() => jest.resetModules());

describe("getPinLength", () => {
  it("is null when no PIN is stored", async () => {
    expect(await setup().pin.getPinLength(ROOT)).toBeNull();
  });

  it("answers the stored length", async () => {
    const { pin, secure } = setup();
    secure.__store.set(PIN_KEY, record(6));
    expect(await pin.getPinLength(ROOT)).toBe(6);
  });

  it("a damaged record is the corrupt error, not the transient one", async () => {
    const { pin, secure } = setup();
    const v2 = JSON.parse(record(4)) as Record<string, unknown>;
    for (const raw of [
      "{not json",
      "42",
      "null",
      "[]",
      // A v2 record with a field that is not what setPin writes.
      JSON.stringify({ ...v2, v: 3 }),
      JSON.stringify({ ...v2, kdf: "pbkdf2" }),
      JSON.stringify({ ...v2, salt: "00" }),
      JSON.stringify({ ...v2, tag: "zz".repeat(32) }),
      JSON.stringify({ ...v2, kind: "duress" }),
      JSON.stringify({ ...v2, key: "nothex" }),
      JSON.stringify({ ...v2, length: 5 }),
      JSON.stringify({ ...v2, m: 0 }),
    ]) {
      secure.__store.set(PIN_KEY, raw);
      const err = await pin.getPinLength(ROOT).catch((e: unknown) => e);
      expect((err as Error).name).toBe("AppLockStoreCorruptError");
    }
  });

  it("throws, instead of answering null, when the store cannot be read", async () => {
    const { pin, secure } = setup();
    secure.__store.set(PIN_KEY, record(6));
    secure.__failReads("errSecInteractionNotAllowed");
    await expect(pin.getPinLength(ROOT)).rejects.toThrow("errSecInteractionNotAllowed");
    secure.__failReads(null);
    expect(await pin.getPinLength(ROOT)).toBe(6);
  });
});
