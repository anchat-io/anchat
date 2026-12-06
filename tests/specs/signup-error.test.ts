/**
 * Signup error copy.
 *
 * The property under test is the one the ticket makes an explicit acceptance
 * criterion: the new "start again" wording must reach the ONE failure it is
 * true for, and must not swallow the failures that already have their own
 * correct message. A classifier that answers "start again" to everything would
 * pass a happy-path test and be worse than the raw error it replaced.
 */
import { humanizeSignupError } from "@/shared/errorMessages";

describe("humanizeSignupError", () => {
  it("names the cause and the remedy when the sign-in token lapsed", () => {
    // The token minted at wallet sign-in lives ~15 minutes and cannot refresh
    // during onboarding — there is no account yet, which is what the refresh
    // guard requires. So the screen is genuinely stuck.
    const fe = humanizeSignupError(new Error("missing or invalid auth"));
    expect(fe.code).toBe("AUTH-017");
    expect(fe.message).toMatch(/start again/i);
    // Retrying cannot work; saying it can is the lie the raw error told.
    expect(fe.retryable).toBe(false);
  });

  it("matches the server's code spelling as well as the message", () => {
    expect(humanizeSignupError(new Error("AUTH_REQUIRED")).code).toBe("AUTH-017");
  });

  it("never leaks the raw string to the user", () => {
    expect(humanizeSignupError(new Error("missing or invalid auth")).message).not.toContain(
      "missing or invalid auth",
    );
  });

  it("says the namespace's signup cap is a wait, not a fault", () => {
    const fe = humanizeSignupError(new Error("signup_cap"));
    expect(fe.code).toBe("AUTH-032");
    expect(fe.retryable).toBe(true);
    expect(fe.message).not.toContain("signup_cap");
  });

  it("leaves a taken username as a taken username", () => {
    // The user CAN fix this one, on this screen, by typing something else.
    const fe = humanizeSignupError(new Error("username already taken"));
    expect(fe.code).toBe("AUTH-016");
    expect(fe.retryable).not.toBe(false);
  });

  it("leaves an offline failure as an offline failure", () => {
    const fe = humanizeSignupError(new Error("Network request failed"));
    expect(fe.code).toBe("NET-001");
    expect(fe.retryable).toBe(true);
  });

  it("falls back to a retryable signup message for anything unrecognised", () => {
    // Unknown failures stay retryable: assuming they are terminal would strand
    // a user whose next tap would have worked.
    const fe = humanizeSignupError(new Error("something nobody has seen"));
    expect(fe.code).toBe("AUTH-010");
    expect(fe.retryable).toBe(true);
    expect(fe.message).not.toMatch(/start again/i);
  });
});
