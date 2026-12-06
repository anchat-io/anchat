/**
 * Who is still owed the sender key in use.
 *
 * A hand-over is a deposit now, so the session no longer decides: a device is
 * owed when it has no record, or its last hand-over was refused and the backoff
 * has passed.
 */
import { owedSenderKeyDevices } from "@/core/use-cases/groups/owedSenderKeyDevices";

const PHONE = "bob:android-1";
const NEW_PHONE = "bob:android-2";
const MY_TABLET = "me:ios-tablet";
const NOW = Date.parse("2026-09-24T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

describe("owedSenderKeyDevices", () => {
  it("owes nobody whose hand-over was queued and not refused", () => {
    expect([
      ...owedSenderKeyDevices([PHONE], new Map([[PHONE, { refusedAt: null }]]), NOW),
    ]).toEqual([]);
  });

  it("owes a device that was never handed it — a contact's new phone, or our own", () => {
    const owed = owedSenderKeyDevices(
      [PHONE, NEW_PHONE, MY_TABLET],
      new Map([[PHONE, { refusedAt: null }]]),
      NOW,
    );
    expect([...owed].sort()).toEqual([MY_TABLET, NEW_PHONE].sort());
  });

  it("owes a refused device only after the backoff", () => {
    const refusedAt = new Date(NOW - 10 * 60 * 1000).toISOString();
    expect(owedSenderKeyDevices([PHONE], new Map([[PHONE, { refusedAt }]]), NOW).size).toBe(0);
    // MUTATION: a refusal never expires — the device is never handed the key again.
    expect(
      owedSenderKeyDevices([PHONE], new Map([[PHONE, { refusedAt }]]), NOW + 2 * HOUR).size,
    ).toBe(1);
  });

  it("owes nothing to a device that is no longer a recipient", () => {
    expect(owedSenderKeyDevices([], new Map([[PHONE, { refusedAt: null }]]), NOW).size).toBe(0);
  });
});
