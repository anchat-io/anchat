/**
 * When the lapse warnings are shown.
 *
 * A credential on the day grid lapses at midnight UTC, and its warnings would
 * too — the middle of the night in most of the world. They move to 10:00 on
 * the phone's clock, never later than the nominal time: a warning moved later
 * says less than it promised. A test build's short lifetime keeps exact times.
 */
const scheduled: Array<{ identifier: string; date: Date }> = [];
jest.mock("expo-notifications", () => ({
  SchedulableTriggerInputTypes: { DATE: "date" },
  scheduleNotificationAsync: async (req: { identifier: string; trigger: { date: Date } }) => {
    scheduled.push({ identifier: req.identifier, date: req.trigger.date });
    return req.identifier;
  },
  cancelScheduledNotificationAsync: async () => undefined,
}));

import { lapseWarningTimes, PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import { scheduleLapseWarnings } from "@/features/settings/services/lapseWarnings";

const HOUR = 60 * 60 * 1000;
const EXPIRES = "2027-03-01T00:00:00.000Z";

beforeEach(() => {
  scheduled.length = 0;
});

it("shows a production warning at 10:00 on the phone's clock, within a day before its time", async () => {
  const nominal = lapseWarningTimes(PRODUCTION_POLICY, Date.parse(EXPIRES));
  expect(
    await scheduleLapseWarnings(EXPIRES, PRODUCTION_POLICY, Date.parse("2027-01-01T00:00:00.000Z")),
  ).toBe(2);
  expect(scheduled).toHaveLength(2);
  scheduled.forEach(({ date }, i) => {
    // MUTATION: without the move, a warning lands at midnight UTC.
    expect([date.getHours(), date.getMinutes()]).toEqual([10, 0]);
    expect(date.getTime()).toBeLessThanOrEqual(nominal[i]);
    expect(nominal[i] - date.getTime()).toBeLessThan(25 * HOUR);
  });
});

it("keeps a test build's exact times", async () => {
  const lifetime = 3_600_000;
  const policy = {
    ...PRODUCTION_POLICY,
    credentialLifetimeMs: lifetime,
    signedTimeQuantumMs: lifetime / 90,
  };
  const expires = "2027-03-01T13:37:00.000Z";
  await scheduleLapseWarnings(expires, policy, Date.parse(expires) - lifetime);
  // MUTATION: moving these too would put a 9-minute warning a day early.
  expect(scheduled.map(s => s.date.getTime())).toEqual(
    lapseWarningTimes(policy, Date.parse(expires)),
  );
});

it("schedules nothing already past", async () => {
  const nominal = lapseWarningTimes(PRODUCTION_POLICY, Date.parse(EXPIRES));
  expect(await scheduleLapseWarnings(EXPIRES, PRODUCTION_POLICY, nominal[0] + 1)).toBe(1);
  expect(scheduled.map(s => s.identifier)).toEqual(["device-lapse-warning-late"]);
});
