/**
 * The last time at or before `ms` that the phone's clock reads `hour`:00 —
 * a moment to say something to a person, in their own time zone.
 *
 * Moving EARLIER, never later: what is said there is a warning ahead of a
 * deadline, and a warning moved later says less than it promised.
 */
export function civilHourAtOrBefore(ms: number, hour: number): number {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`civilHour: ${hour} is not an hour of the day`);
  }
  const at = new Date(ms);
  at.setHours(hour, 0, 0, 0);
  // `setDate` keeps the local time of day across a daylight-saving change.
  if (at.getTime() > ms) at.setDate(at.getDate() - 1);
  return at.getTime();
}
