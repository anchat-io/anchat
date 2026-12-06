/**
 * The send high-water anchors spread over Keychain shards.
 *
 * One item holding every session's mark passed the ~2048 bytes a Keychain item
 * holds on real phones (2255 B on an iPhone 13). The marks now live in shards
 * named by a header, doubled before any item would pass the bound, folded in
 * from the legacy item once, and tied to the database by a generation. Each
 * case here reverts one of those guarantees by a mutation named beside it.
 */
import * as SecureStore from "expo-secure-store";

import {
  __resetSendHighwaterCache,
  destroySendHighwaters,
  raiseSendHighwater,
  readSendHighwater,
  SEND_HIGHWATER_INITIAL_SHARDS,
  SEND_HIGHWATER_ITEM_BOUND,
  sendHighwaterItems,
  SendHighwaterError,
  verifySendHighwaterGeneration,
} from "@/data/crypto/v2/sendHighwater";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

beforeAll(() => runRngHealthCheck());

const ROOT = "root-sharded";
const keychain = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const stub = SecureStore as unknown as {
  __failWrites: (message: string | null, onlyKeysWith?: string | null) => void;
  __failDeletes: (message: string | null, onlyKeysWith?: string | null) => void;
};

beforeEach(() => {
  keychain.clear();
  __resetSendHighwaterCache();
});

afterEach(() => {
  stub.__failWrites(null);
  stub.__failDeletes(null);
  jest.restoreAllMocks();
});

/** A process restart: nothing held in memory. */
const reload = () => __resetSendHighwaterCache();

const anchorItems = () => [...keychain.keys()].filter(k => k.includes("send-highwater"));

function headerShards(): number {
  return (JSON.parse(keychain.get(sendHighwaterItems.header(ROOT))!) as { shards: number }).shards;
}

async function raiseMany(count: number, value: (i: number) => number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await raiseSendHighwater(ROOT, `peer-${i}`, `device-${i}`, `session-${i}`, value(i));
  }
}

async function expectMarks(count: number, value: (i: number) => number): Promise<void> {
  for (let i = 0; i < count; i++) {
    expect(await readSendHighwater(ROOT, `peer-${i}`, `device-${i}`, `session-${i}`)).toBe(
      value(i),
    );
  }
}

/**
 * Throw on every Keychain write after the first one that matches `after`
 * (and the writes it lets through before) — a process that died mid-way.
 */
function crashAfter(after: (key: string) => boolean): void {
  const real = SecureStore.setItemAsync;
  let crashed = false;
  jest.spyOn(SecureStore, "setItemAsync").mockImplementation(async (key, value, opts) => {
    if (crashed) throw new Error("the process died");
    await real(key, value, opts);
    if (after(key)) crashed = true;
  });
}

describe("many sessions", () => {
  it("never writes an item past the bound: the shard count doubles", async () => {
    // MUTATION: the doubling loop removed from writeLayout — the raise that fills a
    // shard is refused (or, without the bound check, written past it).
    await raiseMany(1200, i => 1000 + i);

    expect(headerShards()).toBeGreaterThan(SEND_HIGHWATER_INITIAL_SHARDS);
    for (const key of anchorItems()) {
      expect(new TextEncoder().encode(keychain.get(key)!).length).toBeLessThanOrEqual(
        SEND_HIGHWATER_ITEM_BOUND,
      );
    }
    reload();
    await expectMarks(1200, i => 1000 + i);
  });

  it("stores no id in clear", async () => {
    await raiseSendHighwater(ROOT, "alice-user", "alice-phone", "session-xyz", 4);
    const all = anchorItems()
      .map(k => keychain.get(k)!)
      .join("\n");
    expect(all).not.toMatch(/alice|session-xyz/);
  });

  it("reads one shard lazily, not all of them", async () => {
    await raiseMany(200, () => 3);
    reload();
    const read = jest.spyOn(SecureStore, "getItemAsync");
    await readSendHighwater(ROOT, "peer-7", "device-7", "session-7");
    // MUTATION: loadAll in readSendHighwater — every shard is read at boot.
    const shardReads = read.mock.calls
      .map(c => c[0])
      .filter(k => k !== sendHighwaterItems.header(ROOT) && k !== sendHighwaterItems.legacy(ROOT));
    expect(shardReads).toHaveLength(1);
  });
});

describe("a crash in the middle of a doubling", () => {
  /** Fill the first shards to one raise short of a doubling; returns how many marks are held. */
  async function nearlyFull(): Promise<number> {
    let doubledAt = -1;
    do {
      doubledAt++;
      await raiseSendHighwater(
        ROOT,
        `peer-${doubledAt}`,
        `device-${doubledAt}`,
        `session-${doubledAt}`,
        10 + doubledAt,
      );
    } while (headerShards() === SEND_HIGHWATER_INITIAL_SHARDS);
    // Raise `doubledAt` was the one that doubled: start again and stop before it.
    keychain.clear();
    reload();
    await raiseMany(doubledAt, n => 10 + n);
    expect(headerShards()).toBe(SEND_HIGHWATER_INITIAL_SHARDS);
    return doubledAt;
  }

  it("between the new shards and the header: readable, every mark kept", async () => {
    // MUTATION: the old shards rewritten before the new ones — the marks that moved are
    // gone from the shards the old header still names.
    const held = await nearlyFull();
    // The new shards are written; the header never is.
    crashAfter(
      key => key === sendHighwaterItems.shard(ROOT, 2 * SEND_HIGHWATER_INITIAL_SHARDS - 1),
    );
    await expect(
      raiseSendHighwater(ROOT, `peer-${held}`, `device-${held}`, `session-${held}`, 10 + held),
    ).rejects.toThrow(SendHighwaterError);
    jest.restoreAllMocks();

    reload();
    expect(headerShards()).toBe(SEND_HIGHWATER_INITIAL_SHARDS);
    await expectMarks(held, n => 10 + n);
    // And the next raise completes the doubling.
    await raiseSendHighwater(ROOT, `peer-${held}`, `device-${held}`, `session-${held}`, 10 + held);
    reload();
    await expectMarks(held + 1, n => 10 + n);
  });

  it("between the header and the old shards: readable, no mark lower", async () => {
    // MUTATION: the header written before the new shards — the marks that moved read zero.
    const held = await nearlyFull();
    crashAfter(key => key === sendHighwaterItems.header(ROOT));
    await expect(
      raiseSendHighwater(ROOT, `peer-${held}`, `device-${held}`, `session-${held}`, 10 + held),
    ).rejects.toThrow(SendHighwaterError);
    jest.restoreAllMocks();

    reload();
    expect(headerShards()).toBe(2 * SEND_HIGHWATER_INITIAL_SHARDS);
    await expectMarks(held, n => 10 + n);

    // A mark raised since, in a shard that still holds strays, is the one read.
    await raiseMany(held, n => 500 + n);
    reload();
    await expectMarks(held, n => 500 + n);
  });
});

describe("the legacy single item", () => {
  it("is folded in by maximum, then deleted", async () => {
    await raiseSendHighwater(ROOT, "a", "d", "s1", 7);
    reload();
    keychain.set(sendHighwaterItems.legacy(ROOT), JSON.stringify({ "a|d|s1": 5, "b|d|s2": 9 }));

    // MUTATION: the legacy value taken over the shard's (no Math.max) — a reads 5.
    expect(await readSendHighwater(ROOT, "a", "d", "s1")).toBe(7);
    expect(await readSendHighwater(ROOT, "b", "d", "s2")).toBe(9);
    // MUTATION: the delete dropped — the old item stays, past the bound for good.
    expect(keychain.has(sendHighwaterItems.legacy(ROOT))).toBe(false);
    reload();
    expect(await readSendHighwater(ROOT, "b", "d", "s2")).toBe(9);
  });

  it("migrates an account that has no header yet", async () => {
    keychain.set(sendHighwaterItems.legacy(ROOT), JSON.stringify({ "a|d|s1": 3 }));
    expect(await readSendHighwater(ROOT, "a", "d", "s1")).toBe(3);
    expect(keychain.has(sendHighwaterItems.header(ROOT))).toBe(true);
    expect(keychain.has(sendHighwaterItems.legacy(ROOT))).toBe(false);
  });

  it("is idempotent when the delete is interrupted", async () => {
    keychain.set(sendHighwaterItems.legacy(ROOT), JSON.stringify({ "a|d|s1": 3 }));
    stub.__failDeletes("device is locked", sendHighwaterItems.legacy(ROOT));
    await expect(readSendHighwater(ROOT, "a", "d", "s1")).rejects.toThrow(/legacy/);
    stub.__failDeletes(null);
    const generation = JSON.parse(keychain.get(sendHighwaterItems.header(ROOT))!).gen;

    reload();
    expect(await readSendHighwater(ROOT, "a", "d", "s1")).toBe(3);
    expect(keychain.has(sendHighwaterItems.legacy(ROOT))).toBe(false);
    // The header written by the first attempt is the one kept.
    expect(JSON.parse(keychain.get(sendHighwaterItems.header(ROOT))!).gen).toBe(generation);
  });

  it("refuses a legacy item that does not parse", async () => {
    keychain.set(sendHighwaterItems.legacy(ROOT), "{not json");
    await expect(readSendHighwater(ROOT, "a", "d", "s1")).rejects.toThrow(/not valid JSON/);
  });
});

describe("the generation", () => {
  it("is adopted by a database that recorded none, and accepted again", async () => {
    const generation = await verifySendHighwaterGeneration(ROOT, null);
    reload();
    expect(await verifySendHighwaterGeneration(ROOT, generation)).toBe(generation);
  });

  it("refuses by name a database from before the anchors were reset", async () => {
    const before = await verifySendHighwaterGeneration(ROOT, null);
    await raiseSendHighwater(ROOT, "a", "d", "s1", 4);
    await destroySendHighwaters(ROOT);
    await raiseSendHighwater(ROOT, "b", "d", "s2", 1); // the next life's header
    reload();

    // MUTATION: the generation compare removed — the restored database opens.
    const refusal = await verifySendHighwaterGeneration(ROOT, before).catch(e => e);
    expect(refusal).toBeInstanceOf(SendHighwaterError);
    expect((refusal as SendHighwaterError).reason).toBe("database_rolled_back");
  });

  it("refuses by another name a database that recorded anchors the Keychain lacks", async () => {
    const before = await verifySendHighwaterGeneration(ROOT, null);
    await destroySendHighwaters(ROOT);
    reload();
    const refusal = await verifySendHighwaterGeneration(ROOT, before).catch(e => e);
    expect((refusal as SendHighwaterError).reason).toBe("anchors_missing");
    // The refusal writes nothing.
    expect(anchorItems()).toEqual([]);
  });
});

describe("destroy", () => {
  it("removes the header, every shard, and the legacy item", async () => {
    await raiseMany(2500, () => 2);
    keychain.set(sendHighwaterItems.legacy(ROOT), JSON.stringify({ "x|y|z": 1 }));
    // Past twice the first count, so a destroy that trusted the first count misses some.
    expect(headerShards()).toBeGreaterThan(2 * SEND_HIGHWATER_INITIAL_SHARDS);

    // MUTATION: shards deleted up to INITIAL_SHARDS only — the doubled ones survive a Forget.
    await destroySendHighwaters(ROOT);
    expect(anchorItems()).toEqual([]);
  });

  it("removes the shards of a doubling interrupted before its header", async () => {
    await raiseMany(300, () => 1);
    const before = headerShards();
    crashAfter(key => key === sendHighwaterItems.shard(ROOT, 2 * before - 1));
    // Raise until a doubling starts (and dies before its header).
    for (let j = 0; j < 2000; j++) {
      const failed = await raiseSendHighwater(ROOT, `more-${j}`, "d", "s", 1).then(
        () => false,
        () => true,
      );
      if (failed) break;
    }
    jest.restoreAllMocks();
    expect(keychain.has(sendHighwaterItems.shard(ROOT, 2 * before - 1))).toBe(true);
    expect(headerShards()).toBe(before);

    // MUTATION: shards deleted up to the recorded count only — the orphans stay.
    await destroySendHighwaters(ROOT);
    expect(anchorItems()).toEqual([]);
  });

  it("leaves another account untouched", async () => {
    await raiseSendHighwater("other-root", "a", "d", "s", 6);
    await raiseSendHighwater(ROOT, "a", "d", "s", 6);
    await destroySendHighwaters(ROOT);
    reload();
    expect(await readSendHighwater("other-root", "a", "d", "s")).toBe(6);
    expect(await readSendHighwater(ROOT, "a", "d", "s")).toBe(0);
  });
});

describe("a mark", () => {
  it("never goes backwards, across a reload", async () => {
    await raiseSendHighwater(ROOT, "a", "d", "s", 5);
    reload();
    // MUTATION: the `>= value` early return removed — the lower raise is written.
    await raiseSendHighwater(ROOT, "a", "d", "s", 3);
    expect(await readSendHighwater(ROOT, "a", "d", "s")).toBe(5);
    reload();
    expect(await readSendHighwater(ROOT, "a", "d", "s")).toBe(5);
  });

  it("is not held in memory when its write failed", async () => {
    await raiseSendHighwater(ROOT, "a", "d", "s", 2);
    stub.__failWrites("device is locked", "send-highwater");
    await expect(raiseSendHighwater(ROOT, "a", "d", "s", 9)).rejects.toThrow(SendHighwaterError);
    stub.__failWrites(null);
    expect(await readSendHighwater(ROOT, "a", "d", "s")).toBe(2);
  });

  it("refuses a shard that does not parse instead of reading zero", async () => {
    await raiseSendHighwater(ROOT, "a", "d", "s", 2);
    for (const key of anchorItems()) {
      if (key !== sendHighwaterItems.header(ROOT)) keychain.set(key, "{oops");
    }
    reload();
    await expect(readSendHighwater(ROOT, "a", "d", "s")).rejects.toThrow(/not JSON/);
  });
});
