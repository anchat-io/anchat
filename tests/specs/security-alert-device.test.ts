/**
 * The security alert names no device, only its
 * position `p` on the account's own topic. The device it is about is READ there
 * (`readSecurityAlertDevice`), and every answer that is not a device id read there is null: the
 * alert is shown. On Android the alert with a position goes through the position task, owed
 * natively until the task settles it (`SecurityAlertOwed`), so no failure on that route loses it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  readSecurityAlertDevice,
  securityAlertDeviceOf,
} from "@/infrastructure/notify/securityAlertDevice";
import type { OwnTopicEvent, WakePositionReader } from "@/infrastructure/notify/wakePosition";

const at = (events: OwnTopicEvent[], asked: string[] = []): WakePositionReader => ({
  eventAt: async (topic, seq) => {
    asked.push(`${topic}@${seq}`);
    return events.find(e => e.seq === seq) ?? null;
  },
  eventsBetween: async () => [],
  parentOf: async () => null,
  notificationsOff: async () => false,
  isRead: async () => false,
});
const join_ = (seq: number, device: string): OwnTopicEvent => ({
  seq,
  type: "device.join_requested",
  data: { device_id: device },
});
const alert = (p?: unknown) => ({
  type: "security_alert",
  t: "x",
  ...(p === undefined ? {} : { p }),
});

describe("the device a security alert is about", () => {
  it("is the device_id of the event at its position on the account topic", async () => {
    const asked: string[] = [];
    // MUTATION: read on the feed — the alert's position is on `user/<uid>/account`.
    expect(
      await readSecurityAlertDevice("me", alert(7), at([join_(7, "ios-abc")], asked), 1_000),
    ).toEqual({ deviceId: "ios-abc", why: "read" });
    expect(asked).toEqual(["user/me/account@7"]);
  });

  it("is null on every doubt, said by name — never a guess", async () => {
    const reader = at([join_(7, "ios-abc"), { seq: 8, type: "recovery.used", data: {} }]);
    const cases: Array<[string, Record<string, unknown>, WakePositionReader, string]> = [
      // MUTATION: another type read — a message wake's item taken as an alert's device.
      ["not an alert", { type: "message.new", p: 7 }, reader, "not_security_alert"],
      // MUTATION: no position read as the newest event — a recovery alert takes the join's device.
      ["no position", alert(), reader, "no_position"],
      ["a position that is no seq", alert("7"), reader, "no_position"],
      ["nothing there", alert(9), reader, "absent"],
      ["an event naming no device", alert(8), reader, "no_device"],
      [
        "a read that threw",
        alert(7),
        { ...reader, eventAt: async () => Promise.reject(new Error("offline")) },
        "unread",
      ],
    ];
    for (const [why, wake, r, said] of cases) {
      // MUTATION: a throw let out — the caller's handler fails and expo presents nothing.
      expect([why, await readSecurityAlertDevice("me", wake, r, 1_000)]).toEqual([
        why,
        { deviceId: null, why: said },
      ]);
    }
  });

  it("a read that does not settle in the budget is null (the alert shown, not waited on)", async () => {
    jest.useFakeTimers();
    try {
      const pending = readSecurityAlertDevice(
        "me",
        alert(7),
        { ...at([]), eventAt: () => new Promise(() => undefined) },
        1_500,
      );
      await jest.advanceTimersByTimeAsync(1_500);
      // MUTATION: the wait unbounded — on iOS expo's 3 s pass and the alert is never presented.
      expect(await pending).toEqual({ deviceId: null, why: "timeout" });
    } finally {
      jest.useRealTimers();
    }
  });

  it("from an item already read: only a security alert's, only an item's device", () => {
    expect(
      securityAlertDeviceOf(alert(7), {
        kind: "item",
        type: "device.join_requested",
        keys: { deviceId: "d" },
      }),
    ).toBe("d");
    expect(securityAlertDeviceOf(alert(7), { kind: "absent" })).toBeNull();
    expect(securityAlertDeviceOf(alert(7), null)).toBeNull();
    // MUTATION: the wake's own `deviceId` taken when nothing was read.
    expect(securityAlertDeviceOf({ ...alert(7), deviceId: "d" }, null)).toBeNull();
  });
});

describe("Android: a security alert with a position goes through the position task, owed", () => {
  const dir = join(
    __dirname,
    "..",
    "..",
    "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy",
  );
  const kt = (name: string) => readFileSync(join(dir, name), "utf8");
  const positionWake = kt("PositionWake.kt");
  const owed = kt("SecurityAlertOwed.kt");
  const mod = kt("AnchatNtfyModule.kt");

  it("PositionWake's types include the security alert (one with no position is composed natively)", () => {
    const types = positionWake.slice(positionWake.indexOf("val TYPES = setOf("));
    // MUTATION: left out ("composed natively") — JS is never asked and the own link's alert
    // shows over the link screen (Pixel APK approving an iPhone).
    expect(types.slice(0, types.indexOf(")"))).toContain("WakeComposer.TYPE_SECURITY_ALERT");
    // A wake with no position is never the task's: `positionOf` asks for `p >= 1`.
    expect(positionWake).toContain("return if (p >= 1L) p else null");
  });

  it("is owed before the task is started, and posted at once when Android refuses the start", () => {
    const handle = positionWake.slice(positionWake.indexOf("fun handle("));
    const oweAt = handle.indexOf("SecurityAlertOwed.owe(");
    // MUTATION: not owed — a task that throws or times out leaves the alert untold.
    expect(oweAt).toBeGreaterThan(-1);
    expect(oweAt).toBeLessThan(handle.indexOf("ctx.startService(intent)"));
    // The refused start composes it now and settles it (its deadline would post it twice).
    const refused = handle.slice(handle.indexOf("catch (e: Exception)"));
    expect(refused.indexOf("SecurityAlertOwed.settle(")).toBeLessThan(
      refused.indexOf("WakeComposer.handle("),
    );
  });

  it("the deadline composes the native alert unless the task settled it, after the task's timeout", () => {
    // MUTATION: the deadline logs and stops, or runs before the task's own timeout.
    expect(owed).toContain("const val FALLBACK_AFTER_MS = PositionWake.TASK_TIMEOUT_MS + 5_000L");
    expect(owed).toMatch(/if \(owed\.remove\(k, entry\)\) \{[\s\S]*?compose\(entry\)/);
    expect(owed).toMatch(/private fun compose[\s\S]*?WakeComposer\.handle\(/);
  });

  it("the task settles it by posting it (after the post) or by naming it the own link's join", () => {
    const post = mod.slice(mod.indexOf('AsyncFunction("postResolvedWake")'));
    const body = post.slice(0, post.indexOf("AsyncFunction(", 10));
    // MUTATION: settled before the post — a post that throws loses the alert.
    expect(body.indexOf("WakeComposer.handle(")).toBeLessThan(
      body.indexOf("SecurityAlertOwed.settle("),
    );
    const drop = mod.slice(mod.indexOf('AsyncFunction("dropOwnLinkAlert")'));
    expect(drop.slice(0, drop.indexOf("}"))).toContain("SecurityAlertOwed.settle(");
    expect(drop.slice(0, drop.indexOf("}"))).not.toContain("WakeComposer.handle(");
  });
});
