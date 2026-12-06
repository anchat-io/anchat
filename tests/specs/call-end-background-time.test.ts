/**
 * A call's end frames go out inside iOS background time (a hang-up on a locked
 * iPhone was suspended before its end frame left, and the other phone learnt the end ~40 s later
 * from its ICE). The time is asked for at once and given back only when the end work settled.
 *
 * MUTATIONS (each fails the named case):
 *   - the time given back before the work settles → "holds the time until the end work settled"
 *   - CallManager not asking                      → "CallManager asks for it beside the end frames"
 */
const mockBegin = jest.fn(async (_name: string): Promise<string | null> => "bg-1");
const mockEnd = jest.fn();
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: (name: string) => mockBegin(name),
  endBackgroundTime: (id: string) => mockEnd(id),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holdBackgroundTimeUntil } from "@/calling/endBackgroundTime";
import { logger } from "@/infrastructure/logger";

const settle = () => new Promise(r => setImmediate(r));

beforeEach(() => jest.clearAllMocks());

it("holds the time until the end work settled, then gives it back", async () => {
  let finish!: () => void;
  const work = new Promise<void>(r => (finish = r));
  holdBackgroundTimeUntil("call-end", work, { callId: "c" });
  await settle();
  expect(mockBegin).toHaveBeenCalledWith("call-end");
  expect(mockEnd).not.toHaveBeenCalled();
  finish();
  await settle();
  expect(mockEnd).toHaveBeenCalledWith("bg-1");
});

it("gives it back when the work failed too", async () => {
  holdBackgroundTimeUntil("call-end", Promise.reject(new Error("x")), { callId: "c" });
  await settle();
  await settle();
  expect(mockEnd).toHaveBeenCalledWith("bg-1");
});

it("says when iOS gave no time, and still lets the work run", async () => {
  mockBegin.mockRejectedValueOnce(new Error("E_BG_DENIED"));
  holdBackgroundTimeUntil("call-end", Promise.resolve(), { callId: "c" });
  await settle();
  await settle();
  expect(logger.warn).toHaveBeenCalledWith(
    "call.end_background_time_unavailable",
    expect.objectContaining({ callId: "c" }),
  );
  expect(mockEnd).not.toHaveBeenCalled();
});

it("CallManager asks for it beside the end frames", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "src/calling/managers/CallManager.ts"),
    "utf8",
  );
  expect(src).toMatch(/holdBackgroundTimeUntil\("call-end", this\.afterEndSignals\(endSignals\)/);
});
