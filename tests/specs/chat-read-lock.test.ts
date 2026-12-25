/**
 * No read receipt while App Lock covers an open chat.
 *
 * The chat stays mounted under the lock overlay, so a message that landed while
 * the lock stood (or a chat open when the app re-locked) was marked read and the
 * sender saw "read" although nobody had looked. The read is
 * withheld while the lock stands, and sent once when it comes down with the chat
 * still in front.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { onScreenReadVerdict, OnScreenReader } from "@/features/chats/onScreenRead";
import { LockStandingStore, type LockStanding } from "@/shared/presenceGate";

/** An app in front the whole time: these specs are about other reasons. */
const ALWAYS_ACTIVE = { isActive: () => true, subscribe: () => () => undefined };

function harness(initial: LockStanding) {
  const standing = new LockStandingStore();
  standing.set(initial);
  const reads: number[] = [];
  const failures: unknown[] = [];
  let fail = false;
  // The position of the newest incoming message; `land` brings a further one.
  let newest = 1;
  const reader = new OnScreenReader({
    onScreen: () => ({
      key: "conv-1",
      readTarget: async () => ({ message_id: `m-${newest}`, created_seq: newest }),
      markAsRead: async () => {
        reads.push(reads.length + 1);
        if (fail) throw new Error("db closed");
      },
    }),
    standing,
    activity: ALWAYS_ACTIVE,
    onFailed: err => failures.push(err),
  });
  return {
    standing,
    reader,
    reads,
    failures,
    failNext: () => {
      fail = true;
    },
    land: () => {
      newest += 1;
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("the decision", () => {
  it("locked is withheld, as locked", () => {
    expect(onScreenReadVerdict({ focused: true, active: true, standing: "locked" })).toEqual({
      allowed: false,
      reason: "locked",
    });
  });

  it("resolving is withheld, as resolving (not knowing is not permission, nor a lock)", () => {
    expect(onScreenReadVerdict({ focused: true, active: true, standing: "resolving" })).toEqual({
      allowed: false,
      reason: "resolving",
    });
  });

  it("unlocked and no_lock are allowed while focused", () => {
    expect(onScreenReadVerdict({ focused: true, active: true, standing: "unlocked" })).toEqual({
      allowed: true,
    });
    expect(onScreenReadVerdict({ focused: true, active: true, standing: "no_lock" })).toEqual({
      allowed: true,
    });
  });

  it("not focused is withheld whatever the lock says", () => {
    for (const standing of ["no_lock", "unlocked", "locked", "resolving"] as const) {
      expect(onScreenReadVerdict({ focused: false, active: true, standing })).toEqual({
        allowed: false,
        reason: "not_focused",
      });
    }
  });
});

describe("the reader", () => {
  it("without a lock a read goes out at once, every time it is asked for with something further to read", async () => {
    const h = harness("no_lock");
    h.reader.focus();
    h.reader.request();
    h.land();
    h.reader.request();
    await flush();
    expect(h.reads).toHaveLength(2);
  });

  it("a message arriving while locked sends no read; after unlock exactly one goes", async () => {
    const h = harness("unlocked");
    h.reader.focus();
    h.reader.request(); // the open
    await flush();
    expect(h.reads).toHaveLength(1);

    h.standing.lock();
    h.reader.request(); // a message lands under the lock
    h.reader.request(); // and another
    await flush();
    expect(h.reads).toHaveLength(1);

    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(2);

    // The release is spent: a later unrelated change of standing owes nothing.
    h.standing.lock();
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(2);
  });

  it("a chat open when the app re-locked, with nothing new, sends no read on unlock", async () => {
    const h = harness("unlocked");
    h.reader.focus();
    h.reader.request();
    await flush();
    h.standing.lock();
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(1);
  });

  it("a read asked for while resolving is held until the lock is known and passed", async () => {
    const h = harness("resolving");
    h.reader.focus();
    h.reader.request();
    await flush();
    expect(h.reads).toHaveLength(0);

    h.standing.set("locked"); // known now, and standing
    await flush();
    expect(h.reads).toHaveLength(0);

    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(1);
  });

  it("a read held while locked is released by the lock turning out to be off", async () => {
    const h = harness("resolving");
    h.reader.focus();
    h.reader.request();
    h.standing.applied({ held: false, lockNow: false });
    await flush();
    expect(h.reads).toHaveLength(1);
  });

  it("a chat that left the front owes nothing when the lock comes down", async () => {
    const h = harness("locked");
    h.reader.focus();
    h.reader.request();
    h.reader.blur();
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(0);
  });

  it("a read asked for while not in front is not owed on the next focus or unlock", async () => {
    const h = harness("locked");
    h.reader.request(); // never focused
    h.reader.focus();
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(0);
  });

  it("after blur the reader no longer listens to the store", async () => {
    const h = harness("locked");
    h.reader.focus();
    h.reader.request();
    h.reader.blur();
    h.reader.focus(); // back in front, still locked, nothing asked yet
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(0);
  });

  it("focusing twice does not double the release", async () => {
    const h = harness("locked");
    h.reader.focus();
    h.reader.focus();
    h.reader.request();
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toHaveLength(1);
  });

  it("a released read that fails is reported, not swallowed", async () => {
    const h = harness("locked");
    h.reader.focus();
    h.reader.request();
    h.failNext();
    h.standing.set("unlocked");
    await flush();
    expect(h.failures).toHaveLength(1);
  });

  it("the withheld read is logged once per lock period, the release once", async () => {
    const { logger } = jest.requireActual("@/infrastructure/logger") as {
      logger: { debug: (...a: unknown[]) => void };
    };
    const spy = jest.spyOn(logger, "debug").mockImplementation(() => undefined);
    try {
      const h = harness("locked");
      h.reader.focus();
      h.reader.request();
      h.reader.request();
      h.reader.request();
      h.standing.set("unlocked");
      h.standing.lock();
      h.reader.request();
      const events = spy.mock.calls.map(c => c[0]);
      expect(events.filter(e => e === "chat.read_withheld")).toHaveLength(2);
      expect(events.filter(e => e === "chat.read_released")).toHaveLength(1);
      expect(spy.mock.calls[0][1]).toEqual({ reason: "locked" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the screen has no read of its own", () => {
  const screen = readFileSync(
    resolve(__dirname, "../../src/features/chats/screens/ChatScreen.tsx"),
    "utf8",
  );

  it("ChatScreen marks nothing read except through the reader", () => {
    // Both inferred reads (the open, a message landing while focused) go through
    // OnScreenReader.request(); a direct call would bypass the lock.
    // The reader takes the conversation from the hook in one place, and the screen
    // starts no read of its own.
    expect(screen.match(/onScreenReadRef\.current\?\.\(\)/g)).toHaveLength(1);
    expect(screen).not.toMatch(/\.markAsRead\(/);
    expect(screen.match(/onScreenReader\.request\(\)/g)).toHaveLength(2);
    expect(screen).toMatch(/onScreenReader\.focus\(\)/);
    expect(screen).toMatch(/onScreenReader\.blur\(\)/);
    expect(screen).toMatch(/standing: lockStanding/);
  });
});
