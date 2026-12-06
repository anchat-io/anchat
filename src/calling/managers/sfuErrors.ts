/**
 * Why the SFU client stopped or could not join — apart from the client itself,
 * which loads native WebRTC, so the call handlers and the screens can tell the
 * cases apart without it.
 */

/**
 * The SFU room was refused because this device has no signed-in session to
 * show it — not a network failure, and not something a retry fixes.
 */
export class SfuAuthRequiredError extends Error {
  constructor() {
    super("Your session expired — please sign in again.");
    this.name = "SfuAuthRequiredError";
  }
}

/**
 * The session this device holds names another account than the one in the
 * call, or none: the SFU takes a participant's identity from the session's
 * `account_id` (Orama 0.3.8), and a Space admits the account that holds the
 * seat (space-join), so the room would refuse it — or show this device to the
 * room as someone it is not.
 */
export class SfuIdentityError extends Error {
  constructor(readonly sessionAccount: string | null) {
    super("Your session is out of date — please sign in again.");
    this.name = "SfuIdentityError";
  }
}

/** The SFU refused a step and said why (Orama pkg/sfu: `error` {code, message}). */
export class SfuServerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message || code);
    this.name = "SfuServerError";
  }
}

/**
 * The application refused to admit this device to the room again — the person
 * was removed, the Space ended, the seat is gone for good. Thrown by the
 * `readmit` a caller gives the client (setReadmit); it ends the call, where
 * any other failure of a reconnect is tried again.
 */
export class SfuReadmitRefusedError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SfuReadmitRefusedError";
  }
}
