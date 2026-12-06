/**
 * `civilHourAtOrBefore` — where a lapse warning lands on the phone's clock.
 */

import { civilHourAtOrBefore } from "@/shared/civilHour";

const HOUR = 60 * 60 * 1000;

describe("civilHourAtOrBefore", () => {
  it("lands on the hour, at or before the moment, within a day of it", () => {
    // Midnight UTC across a year, through both daylight-saving changes.
    for (let day = 0; day < 366; day++) {
      const t = Date.UTC(2026, 0, 1) + day * 24 * HOUR;
      const at = civilHourAtOrBefore(t, 10);
      const d = new Date(at);
      expect([d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]).toEqual([
        10, 0, 0, 0,
      ]);
      expect(at).toBeLessThanOrEqual(t);
      expect(t - at).toBeLessThan(25 * HOUR);
    }
  });

  it("keeps a moment that is already the hour", () => {
    const t = new Date(2026, 4, 3, 10, 0, 0, 0).getTime();
    expect(civilHourAtOrBefore(t, 10)).toBe(t);
  });

  it("goes back to the day before when the hour is still ahead today", () => {
    const t = new Date(2026, 4, 3, 9, 59, 0, 0).getTime();
    expect(civilHourAtOrBefore(t, 10)).toBe(new Date(2026, 4, 2, 10, 0, 0, 0).getTime());
  });

  it("refuses what is not an hour of the day", () => {
    expect(() => civilHourAtOrBefore(0, 24)).toThrow(/not an hour/);
    expect(() => civilHourAtOrBefore(0, 9.5)).toThrow(/not an hour/);
  });
});
