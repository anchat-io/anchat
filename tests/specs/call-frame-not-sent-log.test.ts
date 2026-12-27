/**
 * A call frame that was not sent because the call is over is an outcome, not a
 * fault.
 *
 * `WARN call.end.signal_failed` and `WARN call.decline_frame_failed` carried
 * `CallPartyEndedError: … no longer a party to the call`: the server had already ended
 * the call (a block, or the callee's decline committed first) and the caller
 * learns it from the server's own `call.ended` event (history shows Declined).
 * `logFrameFailure` says it at info as `call.frame_not_sent`; every other
 * failure keeps its WARN name.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CallPartyEndedError, logFrameFailure } from "@/calling/managers/CallSignaling";
import { logger } from "@/infrastructure/logger";

let warn: jest.SpyInstance;
let info: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("logFrameFailure", () => {
  it("names a frame for a call the server already ended at info, with the reason", () => {
    logFrameFailure(
      "call.end.signal_failed",
      { callId: "c1", signal: "call.end" },
      new CallPartyEndedError("c1", "call.end"),
    );
    // MUTATION: dropping the instanceof branch logs the WARN and fails both lines.
    expect(info).toHaveBeenCalledWith("call.frame_not_sent", {
      callId: "c1",
      signal: "call.end",
      reason: "party_ended",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps every other failure a WARN under the caller's own name", () => {
    logFrameFailure("call.decline_frame_failed", { callId: "c2" }, new Error("relay down"));
    expect(warn).toHaveBeenCalledWith("call.decline_frame_failed", {
      callId: "c2",
      error: "Error: relay down",
    });
    expect(info).not.toHaveBeenCalled();
  });
});

describe("the call manager's three frame sites go through it", () => {
  const source = readFileSync(
    resolve(__dirname, "..", "..", "src/calling/managers/CallManager.ts"),
    "utf8",
  );
  it("has no direct WARN for the end or decline frames any more", () => {
    expect(source).not.toMatch(/logger\.warn\("call\.end\.signal_failed"/);
    expect(source).not.toMatch(/logger\.warn\("call\.decline_frame_failed"/);
    expect(source.match(/logFrameFailure\(/g)).toHaveLength(3);
  });
});
