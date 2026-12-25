/**
 * No read receipt while the app is not in front.
 *
 * A chat left open when the app went to the background stays focused, and the app
 * keeps receiving there: a message that landed then was marked read and the sender
 * saw "read" although nobody was looking. The read is withheld while the app is not
 * active, and sent once when it comes back with the chat still in front.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  onScreenReadVerdict,
  OnScreenReader,
  type AppActivity,
} from "@/features/chats/onScreenRead";
import { LockStandingStore, type LockStanding } from "@/shared/presenceGate";

function activity(initial: boolean) {
  let active = initial;
  const listeners = new Set<(active: boolean) => void>();
  const source: AppActivity = {
    isActive: () => active,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    set(next: boolean) {
      active = next;
      for (const l of [...listeners]) l(next);
    },
    listeners: () => listeners.size,
  };
}

function harness(opts: { active: boolean; standing?: LockStanding }) {
  const standing = new LockStandingStore();
  standing.set(opts.standing ?? "no_lock");
  const app = activity(opts.active);
  const reads: number[] = [];
  let newest = 1;
  const reader = new OnScreenReader({
    onScreen: () => ({
      key: "conv-1",
      readTarget: async () => ({ message_id: `m-${newest}`, created_seq: newest }),
      markAsRead: async target => void reads.push(target.created_seq),
    }),
    standing,
    activity: app.source,
    onFailed: () => undefined,
  });
  return { standing, app, reader, reads, land: () => void (newest += 1) };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("the decision", () => {
  it("an app not in front is withheld, as background, whatever the lock says", () => {
    for (const standing of ["no_lock", "unlocked"] as const) {
      expect(onScreenReadVerdict({ focused: true, active: false, standing })).toEqual({
        allowed: false,
        reason: "background",
      });
    }
  });

  it("not focused is still said first", () => {
    expect(onScreenReadVerdict({ focused: false, active: false, standing: "no_lock" })).toEqual({
      allowed: false,
      reason: "not_focused",
    });
  });
});

describe("a chat open while the app is away", () => {
  it("a message that lands while the app is in the background is not read", async () => {
    const h = harness({ active: true });
    h.reader.focus();
    h.reader.request();
    await flush();
    expect(h.reads).toEqual([1]);
    h.app.set(false);
    h.land();
    h.reader.request();
    await flush();
    // MUTATION: the app's state not asked — read at 2 while the phone is in a pocket.
    expect(h.reads).toEqual([1]);
  });

  it("the withheld read is sent once when the app comes back with the chat in front", async () => {
    const h = harness({ active: false });
    h.reader.focus();
    h.reader.request();
    h.land();
    h.reader.request();
    await flush();
    expect(h.reads).toEqual([]);
    h.app.set(true);
    await flush();
    // MUTATION: not released on return — the message stays unread on screen.
    expect(h.reads).toEqual([2]);
    h.app.set(false);
    h.app.set(true);
    await flush();
    expect(h.reads).toEqual([2]);
  });

  it("coming back while App Lock still stands sends nothing; the unlock sends it", async () => {
    const h = harness({ active: false, standing: "locked" });
    h.reader.focus();
    h.reader.request();
    h.app.set(true);
    await flush();
    expect(h.reads).toEqual([]);
    h.standing.set("unlocked");
    await flush();
    expect(h.reads).toEqual([1]);
  });

  it("an unlock while the app is still away sends nothing", async () => {
    const h = harness({ active: false, standing: "locked" });
    h.reader.focus();
    h.reader.request();
    h.standing.set("unlocked");
    await flush();
    // MUTATION: the unlock releases alone — read while the app is away.
    expect(h.reads).toEqual([]);
    h.app.set(true);
    await flush();
    expect(h.reads).toEqual([1]);
  });

  it("a chat that left the front owes nothing when the app comes back", async () => {
    const h = harness({ active: false });
    h.reader.focus();
    h.reader.request();
    h.reader.blur();
    expect(h.app.listeners()).toBe(0);
    h.app.set(true);
    await flush();
    expect(h.reads).toEqual([]);
  });
});

describe("the wiring", () => {
  it("ChatScreen gives its reader the app's activity", () => {
    const screen = readFileSync(
      resolve(__dirname, "../../src/features/chats/screens/ChatScreen.tsx"),
      "utf8",
    );
    // MUTATION: left out — the reader has no way to know the app went away.
    expect(screen).toMatch(/activity: appActivity,/);
  });

  it("is in front by the source App Lock decides by, never React Native's AppState", () => {
    const source = readFileSync(
      resolve(__dirname, "../../src/features/chats/appActivity.ts"),
      "utf8",
    );
    // MUTATION: AppState on Android — a dropped event after a picker withholds every read.
    expect(source).toMatch(/currentLockAppState\(\) === "active"/);
    expect(source).toMatch(/subscribeLockAppState\(/);
    expect(source).not.toMatch(/from "react-native"/);
  });
});
