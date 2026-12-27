/**
 * A "Missed call" notice names no call, and no notice the app posted outlives an account's erase.
 *
 * The operating system keeps a notification's identifier and data while it shows, so both carry
 * this phone's log tag of the call, never its id; with no tag the identifier is random and the
 * data carries nothing of the call. A sibling's "seen" takes a notice down by its call's tag, or
 * by the call id a notice of an earlier build still carries. An account's erase (Forget, Vanish,
 * the duress wipe) takes down every notice JavaScript posted: on Android a "Missed call" with the
 * caller's name sits on a channel the message notifications' clear does not reach.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const CALL = "3f2b8c1e-7d4a-4c1b-9e2f-0a1b2c3d4e5f";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const HEX10 = /^missed-call:[0-9a-f]{10}$/;

interface Presented {
  request: { identifier: string; content: { data: Record<string, unknown> } };
}

const presented: Presented[] = [];
const dismissed: string[] = [];
const info = jest.fn();
let presentFails = false;

function load(): typeof import("@/calling/missedCallNotice") {
  jest.resetModules();
  jest.doMock("expo-notifications", () => ({
    scheduleNotificationAsync: async (req: {
      identifier: string;
      content: { data: Record<string, unknown> };
    }) => {
      // The OS replaces a notice posted again under the same identifier.
      const at = presented.findIndex(p => p.request.identifier === req.identifier);
      const entry = { request: { identifier: req.identifier, content: req.content } };
      if (at >= 0) presented[at] = entry;
      else presented.push(entry);
      return req.identifier;
    },
    getPresentedNotificationsAsync: async () => {
      if (presentFails) throw new Error("the OS refused");
      return [...presented];
    },
    dismissNotificationAsync: async (id: string) => {
      dismissed.push(id);
      const at = presented.findIndex(p => p.request.identifier === id);
      if (at >= 0) presented.splice(at, 1);
    },
  }));
  jest.doMock("@/infrastructure/logger", () => ({
    logger: { error: jest.fn(), warn: jest.fn(), info },
  }));
  jest.doMock("react-native", () => ({ Platform: { OS: "android" } }));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("@/calling/missedCallNotice") as typeof import("@/calling/missedCallNotice");
}

/** The phone's log tag key: present (an account signed in) or not. */
function setKey(present: boolean): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const notify = require("anchat-notify") as { __setLogTagKey: (k: Buffer | null) => void };
  notify.__setLogTagKey(present ? Buffer.alloc(32, 7) : null);
}

const notice = (identifier: string, data: Record<string, unknown>): Presented => ({
  request: { identifier, content: { data } },
});

beforeEach(() => {
  presented.length = 0;
  dismissed.length = 0;
  info.mockClear();
  presentFails = false;
});

describe("the notice names no call", () => {
  it("with a tag: the identifier and the data carry the tag, never the id", async () => {
    const m = load();
    setKey(true);
    const id = await m.noticeMissedCall({ callId: CALL, callerName: "Alice" });
    expect(presented).toHaveLength(1);
    const posted = presented[0].request;
    // MUTATION: the call id in the identifier — named here.
    expect(posted.identifier).toMatch(HEX10);
    expect(posted.identifier).toBe(id);
    expect(posted.content.data).toEqual({
      type: "call.missed",
      callTag: `#${posted.identifier.slice("missed-call:".length)}`,
    });
    expect(JSON.stringify(posted)).not.toContain(CALL);
  });

  it("one call, one notice: posting again replaces it", async () => {
    const m = load();
    setKey(true);
    await m.noticeMissedCall({ callId: CALL });
    await m.noticeMissedCall({ callId: CALL });
    expect(presented).toHaveLength(1);
    await m.noticeMissedCall({ callId: OTHER });
    expect(presented).toHaveLength(2);
  });

  it("with no tag: a random identifier, nothing of the call in the data, said by name", async () => {
    const m = load();
    setKey(false);
    await m.noticeMissedCall({ callId: CALL });
    await m.noticeMissedCall({ callId: CALL });
    expect(presented).toHaveLength(2);
    for (const p of presented) {
      expect(p.request.identifier).toMatch(HEX10);
      expect(p.request.content.data).toEqual({ type: "call.missed" });
    }
    expect(presented[0].request.identifier).not.toBe(presented[1].request.identifier);
    expect(info).toHaveBeenCalledWith("call.missed_notice_untagged", { why: "#nokey" });
  });

  it("a notice with no tag that the second look finds seen is taken down by its identifier", async () => {
    const m = load();
    setKey(false);
    await m.noticeMissedCallUnlessSeen({ callId: CALL }, async () => false);
    expect(dismissed).toHaveLength(1);
    expect(dismissed[0]).toMatch(HEX10);
    expect(presented).toHaveLength(0);
  });
});

describe("a sibling's seen calls take their notices down", () => {
  it("by tag, and an earlier build's notice by its call id; another call's stays", async () => {
    const m = load();
    setKey(true);
    await m.noticeMissedCall({ callId: CALL });
    const tagged = presented[0].request.identifier;
    await m.noticeMissedCall({ callId: OTHER });
    const other = presented[1].request.identifier;
    presented.push(notice(`missed-call:${CALL}`, { type: "call.missed", callId: CALL }));
    presented.push(notice("missed-call:0123456789", { type: "call.missed" }));
    presented.push(notice("m1", { type: "message", conversationId: CALL }));

    // MUTATION: the earlier build's match dropped — its notice stays after the call is seen.
    // MUTATION: the filter dropped — the other call's notice and the untagged one go too.
    expect(await m.dismissMissedCallNotices(new Set([CALL]))).toBe(2);
    expect(dismissed.sort()).toEqual([tagged, `missed-call:${CALL}`].sort());
    expect(presented.map(p => p.request.identifier).sort()).toEqual(
      [other, "missed-call:0123456789", "m1"].sort(),
    );
  });

  it("the Calls tab takes every missed-call notice, tagged or not", async () => {
    const m = load();
    setKey(false);
    await m.noticeMissedCall({ callId: CALL });
    setKey(true);
    await m.noticeMissedCall({ callId: OTHER });
    presented.push(notice("m1", { type: "message" }));
    expect(await m.dismissMissedCallNotices()).toBe(2);
    expect(presented.map(p => p.request.identifier)).toEqual(["m1"]);
  });
});

describe("an account's erase takes down every notice the app posted", () => {
  function loadLocal(): typeof import("@/services/localNotification") {
    load();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("@/services/localNotification") as typeof import("@/services/localNotification");
  }

  it("missed calls and lapse warnings go; a notification of another kind stays", async () => {
    const local = loadLocal();
    presented.push(notice("missed-call:0123456789", { type: "call.missed" }));
    presented.push(notice(`missed-call:${CALL}`, { type: "call.missed", callId: CALL }));
    presented.push(notice("device-lapse-warning-early", { type: "device_lapse_warning" }));
    presented.push(notice("m1", { type: "message", conversationId: "x" }));
    presented.push(notice("service", {}));
    expect(await local.dismissLocalNotices()).toBe(3);
    expect(presented.map(p => p.request.identifier)).toEqual(["m1", "service"]);
  });

  it("a refusal of the OS never throws", async () => {
    const local = loadLocal();
    presentFails = true;
    await expect(local.dismissLocalNotices()).resolves.toBe(0);
  });

  it("the erase calls it at both of its places, on both platforms", () => {
    const teardown = readFileSync(
      join(ROOT, "src/features/settings/services/accountTeardown.ts"),
      "utf8",
    );
    const start = teardown.indexOf("async function dismissErasedAccountNotificationsHere(");
    const here = teardown.slice(start, teardown.indexOf("\n}\n", start));
    // MUTATION: the call removed — the notice naming the caller outlives the wipe.
    expect(here).toMatch(/\n {2}await dismissLocalNotices\(\);$/);
    // Outside the platform's own clear, so a refusal there does not skip it.
    expect(here.lastIndexOf("} catch")).toBeLessThan(here.indexOf("await dismissLocalNotices()"));
    expect(teardown.match(/await dismissErasedAccountNotificationsHere\(\);/g)).toHaveLength(2);
    expect(teardown).toMatch(
      /logout\.wipe_failed", error\);\s*\}[\s\S]{0,200}await dismissErasedAccountNotificationsHere\(\);/,
    );
    expect(teardown).toMatch(
      /await vanishUserAccount\([^)]*\);\s*await dismissErasedAccountNotificationsHere\(\);/,
    );
  });
});
