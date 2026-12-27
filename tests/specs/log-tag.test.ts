/**
 * A call id is logged as this phone's tag of it, never as itself.
 *
 *   1. The tag: "#" and the first 5 bytes of HMAC-SHA-256 of the id (A-Z lowered) under the
 *      phone's key, lower-case hex. Held against tests/vectors/log-tag.json, computed with Node's
 *      own HMAC apart from every implementation (the stub here, Kotlin and Swift on a phone).
 *   2. JavaScript's side (modules/anchat-notify/src/index.ts): it asks native once per id, keeps
 *      only real tags, and forgets them at every erase.
 *   3. `callTag`: a native side that does not answer gives `#nonative`, never the id.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHmac } from "node:crypto";

const ROOT = path.join(__dirname, "..", "..");
const VECTORS = JSON.parse(
  fs.readFileSync(path.join(ROOT, "tests", "vectors", "log-tag.json"), "utf8"),
) as { key_hex: string; cases: Array<{ name: string; id: string; tag: string }> };

type NotifyStub = {
  logTagOf(id: string): string;
  writeNotificationDirectory(accountId: string, json: string): Promise<void>;
  eraseNotificationDirectory(accountId: string): Promise<void>;
  __setLogTagKey(key: Buffer | null): void;
  __reset(): void;
};

/** The tag as the vectors define it, with nothing of any implementation. */
function nodeTag(keyHex: string, id: string): string {
  const bytes = Buffer.from(id, "utf8").map(b => (b >= 0x41 && b <= 0x5a ? b + 0x20 : b));
  return (
    "#" +
    createHmac("sha256", Buffer.from(keyHex, "hex"))
      .update(bytes)
      .digest()
      .subarray(0, 5)
      .toString("hex")
  );
}

describe("the tag", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const stub = require("anchat-notify") as NotifyStub;
  beforeEach(() => stub.__reset());

  it.each(VECTORS.cases)("$name", ({ id, tag }) => {
    // MUTATION: 4 bytes instead of 5 — every vector fails here.
    expect(nodeTag(VECTORS.key_hex, id)).toBe(tag);
    stub.__setLogTagKey(Buffer.from(VECTORS.key_hex, "hex"));
    expect(stub.logTagOf(id)).toBe(tag);
    expect(tag).toMatch(/^#[0-9a-f]{10}$/);
  });

  it("an id in capitals is the same id", () => {
    // MUTATION: the id not lowered — CallKit's capital UUID is another call in the log.
    stub.__setLogTagKey(Buffer.from(VECTORS.key_hex, "hex"));
    const lower = "53179d38-91f7-4714-8242-b02ceb97b3e6";
    expect(stub.logTagOf(lower.toUpperCase())).toBe(stub.logTagOf(lower));
  });

  it("the key lives with the directories: made with one, gone with the last", async () => {
    const id = VECTORS.cases[0].id;
    expect(stub.logTagOf(id)).toBe("#nokey");
    await stub.writeNotificationDirectory("acct-a", "{}");
    await stub.writeNotificationDirectory("acct-b", "{}");
    const first = stub.logTagOf(id);
    expect(first).toMatch(/^#[0-9a-f]{10}$/);
    await stub.eraseNotificationDirectory("acct-a");
    expect(stub.logTagOf(id)).toBe(first);
    await stub.eraseNotificationDirectory("acct-b");
    expect(stub.logTagOf(id)).toBe("#nokey");
    await stub.writeNotificationDirectory("acct-a", "{}");
    // A new key: the old tag says nothing of the new one.
    expect(stub.logTagOf(id)).not.toBe(first);
  });
});

describe("JavaScript's side of the tag", () => {
  const asked: string[] = [];
  let answer: (id: string) => string;
  const erased: string[] = [];

  function load(): typeof import("../../modules/anchat-notify/src/index") {
    jest.resetModules();
    jest.doMock("expo", () => ({
      requireNativeModule: () => ({
        logTag: (id: string) => {
          asked.push(id);
          return answer(id);
        },
        erase: async (accountId: string) => {
          erased.push(accountId);
        },
        eraseAll: async () => {
          erased.push("*");
        },
        eraseExcept: async (keep: string | null) => {
          erased.push(`all but ${keep}`);
        },
      }),
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("../../modules/anchat-notify/src/index");
  }

  beforeEach(() => {
    asked.length = 0;
    erased.length = 0;
    answer = id => nodeTag(VECTORS.key_hex, id);
  });

  it("asks native once per id, and again after an erase", async () => {
    const notify = load();
    const id = VECTORS.cases[0].id;
    expect(notify.logTagOf(id)).toBe(VECTORS.cases[0].tag);
    expect(notify.logTagOf(id)).toBe(VECTORS.cases[0].tag);
    expect(asked).toEqual([id]);
    await notify.eraseNotificationDirectory("acct-a");
    notify.logTagOf(id);
    // MUTATION: the erase wrappers not clearing the map — a tag of a destroyed key is reused.
    expect(asked).toEqual([id, id]);
    await notify.eraseAllNotificationDirectories();
    notify.logTagOf(id);
    expect(asked).toEqual([id, id, id]);
    // The launch sweep may take the key with the last directory: the tags held here go.
    await notify.eraseNotificationDirectoriesExcept("acct-a");
    notify.logTagOf(id);
    expect(asked).toEqual([id, id, id, id]);
  });

  it("keeps at most 64 ids, the oldest out first", () => {
    const notify = load();
    for (let i = 0; i < 65; i++) notify.logTagOf(`id-${i}`);
    asked.length = 0;
    notify.logTagOf("id-64");
    expect(asked).toEqual([]);
    notify.logTagOf("id-0");
    expect(asked).toEqual(["id-0"]);
  });

  it.each(["#nokey", "#locked", "#keyfail"])("passes the word %s on and keeps nothing", word => {
    const notify = load();
    answer = () => word;
    expect(notify.logTagOf("a")).toBe(word);
    expect(notify.logTagOf("a")).toBe(word);
    // MUTATION: a word cached — the line after a sign-in still says #nokey.
    expect(asked).toEqual(["a", "a"]);
  });
});

describe("callTag", () => {
  afterEach(() => {
    jest.dontMock("anchat-notify");
  });

  it("answers #nonative when native throws, and never the id", () => {
    jest.resetModules();
    jest.doMock("anchat-notify", () => ({
      logTagOf: () => {
        throw new Error("Cannot find native module 'AnchatNotify'");
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { callTag, CALL_TAG_NO_NATIVE } = require("@/infrastructure/logger/callTag");
    const id = VECTORS.cases[0].id;
    // MUTATION: the id returned when native throws — the id is in the log.
    expect(callTag(id)).toBe(CALL_TAG_NO_NATIVE);
    expect(callTag(id)).not.toContain(id);
  });

  it("is the native answer when there is one", () => {
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const stub = require("anchat-notify") as NotifyStub;
    stub.__reset();
    stub.__setLogTagKey(Buffer.from(VECTORS.key_hex, "hex"));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { callTag, CALL_TAG_PATTERN } = require("@/infrastructure/logger/callTag");
    expect(callTag(VECTORS.cases[0].id)).toBe(VECTORS.cases[0].tag);
    expect(CALL_TAG_PATTERN.test(VECTORS.cases[0].tag)).toBe(true);
    for (const word of ["#nokey", "#locked", "#keyfail", "#nonative"]) {
      expect(CALL_TAG_PATTERN.test(word)).toBe(false);
    }
  });
});
