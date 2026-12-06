/**
 * A teardown was asked for while a different one owns the screen and cannot
 * answer it (accountTeardown, single-flight: a Forget cannot be answered by a
 * plain logout that leaves the seed). A fact of its own, kept apart from the
 * failures that mean something went wrong: the refused request is not a defect,
 * and a caller that reports failures (the gateway's DEVICE_REVOKED erase in
 * JwtSessionManager) must not report this one as one.
 */
export class TeardownInFlightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeardownInFlightError";
  }
}

export function isTeardownInFlight(err: unknown): err is TeardownInFlightError {
  return err instanceof TeardownInFlightError;
}
