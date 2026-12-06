/**
 * A device the server refused (DEVICE_EXPIRED) while our own verified roster
 * says it is a member: sync resumes once, after
 * the wait a refused write takes — never at round-trip rate, never not at all.
 */
import { makeRefusedMemberResume } from "@/infrastructure/sync/refusedMemberResume";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it("resumes sync once, after the wait", () => {
  const resume = jest.fn();
  const r = makeRefusedMemberResume(resume, 1000);
  r.stillMember("DEVICE_EXPIRED");
  jest.advanceTimersByTime(999);
  expect(resume).not.toHaveBeenCalled();
  jest.advanceTimersByTime(1);
  // MUTATION: never resuming leaves a member device syncing nothing until relaunch.
  expect(resume).toHaveBeenCalledTimes(1);
});

it("schedules nothing more for a second refusal inside the wait", () => {
  const resume = jest.fn();
  const r = makeRefusedMemberResume(resume, 1000);
  r.stillMember("DEVICE_EXPIRED");
  jest.advanceTimersByTime(500);
  // MUTATION: re-arming on every refusal turns a lasting disagreement into a loop.
  r.stillMember("DEVICE_EXPIRED");
  jest.advanceTimersByTime(500);
  expect(resume).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(5000);
  expect(resume).toHaveBeenCalledTimes(1);
});

it("waits again after a resume that was refused again", () => {
  const resume = jest.fn();
  const r = makeRefusedMemberResume(resume, 1000);
  r.stillMember("DEVICE_EXPIRED");
  jest.advanceTimersByTime(1000);
  r.stillMember("DEVICE_EXPIRED");
  jest.advanceTimersByTime(1000);
  expect(resume).toHaveBeenCalledTimes(2);
});

it("owes nothing once sync resumed for another reason", () => {
  const resume = jest.fn();
  const r = makeRefusedMemberResume(resume, 1000);
  r.stillMember("DEVICE_EXPIRED");
  // MUTATION: a cancel that leaves the timer resumes a second time for nothing.
  r.cancel();
  jest.advanceTimersByTime(5000);
  expect(resume).not.toHaveBeenCalled();
});
