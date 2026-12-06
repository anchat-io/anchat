/**
 * Every SecureStore write goes through `secureStoreSetItem`, and a development
 * build logs each one as `secure_store.write { key, bytes }`: the item's name and the value's
 * UTF-8 length, never the value. A release build logs nothing.
 */
import * as fs from "fs";
import * as path from "path";
import * as SecureStore from "expo-secure-store";
import { logger } from "@/infrastructure/logger";
import {
  secureStoreByteLength,
  secureStoreSetItem,
} from "@/infrastructure/keychain/secureStoreWrite";

const SRC = path.join(__dirname, "../../src");
const WRAPPER = path.join(SRC, "infrastructure/keychain/secureStoreWrite.ts");

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(e.name) ? [p] : [];
  });
}

describe("one writer of SecureStore", () => {
  it("no file but the wrapper calls setItemAsync", () => {
    // MUTATION: a writer left on `SecureStore.setItemAsync(` — its writes are never logged.
    const direct = sources(SRC)
      .filter(f => f !== WRAPPER)
      // A call, or the function taken by name from the module (a comment naming it is neither).
      .filter(f =>
        /\bsetItemAsync\s*\(|\{[^}]*\bsetItemAsync\b[^}]*\}\s*from\s*["']expo-secure-store["']/.test(
          fs.readFileSync(f, "utf8"),
        ),
      )
      .map(f => path.relative(SRC, f));
    expect(direct).toEqual([]);
  });
});

describe("secureStoreSetItem", () => {
  const dev = (global as { __DEV__?: boolean }).__DEV__;
  let info: jest.SpyInstance;
  beforeEach(() => {
    info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  });
  afterEach(() => {
    (global as { __DEV__?: boolean }).__DEV__ = dev;
    info.mockRestore();
  });

  it("stores the value and logs its name and byte length, never the value", async () => {
    (global as { __DEV__?: boolean }).__DEV__ = true;
    const value = "secret-é"; // 8 characters, 9 UTF-8 bytes
    await secureStoreSetItem("anchat.test.item", value);
    expect(await SecureStore.getItemAsync("anchat.test.item")).toBe(value);
    const writes = info.mock.calls.filter(c => c[0] === "secure_store.write");
    // MUTATION: the log line removed, or the bytes counted as UTF-16 units (8).
    expect(writes).toEqual([["secure_store.write", { key: "anchat.test.item", bytes: 9 }]]);
    // MUTATION: the value logged.
    expect(JSON.stringify(info.mock.calls)).not.toContain("secret");
  });

  it("logs nothing in a release build", async () => {
    (global as { __DEV__?: boolean }).__DEV__ = false;
    await secureStoreSetItem("anchat.test.release", "v");
    // MUTATION: the `__DEV__` guard dropped.
    expect(info.mock.calls.filter(c => c[0] === "secure_store.write")).toEqual([]);
    expect(await SecureStore.getItemAsync("anchat.test.release")).toBe("v");
  });

  it("counts UTF-8 bytes", () => {
    expect(secureStoreByteLength("")).toBe(0);
    expect(secureStoreByteLength("abc")).toBe(3);
    expect(secureStoreByteLength("€")).toBe(3);
  });
});
