/**
 * A message the server refused for its date says why.
 *
 * `message-create` refuses a `sent_at` more than a few minutes past its own
 * clock — a far-future date would pin every reader's cursor. An honest phone
 * only gets there with its clock set ahead, and then every send fails; without
 * this the user saw red messages and no reason.
 */
import { ERROR_CODES, humanizeSendMessageError } from "@/shared/errorMessages";

describe("a send refused for a clock that is ahead", () => {
  it("tells the user to fix the clock, under its own code", () => {
    // The server's message verbatim (oh.SentAtProblem).
    const fe = humanizeSendMessageError(new Error("sent_at is in the future"));
    expect(fe.code).toBe("MSG-010");
    expect(fe.message).toMatch(/clock is ahead/);
  });

  it("is in the support registry", () => {
    expect(ERROR_CODES["MSG-010"]).toBeDefined();
  });

  it("does not claim a malformed date is a clock problem", () => {
    const fe = humanizeSendMessageError(
      new Error("sent_at must be UTC ISO-8601 with milliseconds"),
    );
    expect(fe.code).toBe("MSG-001");
  });
});
