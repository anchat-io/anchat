/**
 * Telling the user their phone's clock is ahead.
 *
 * The server refuses a message dated more than a few minutes past its own
 * clock — a date far ahead would pin every reader's cursor on it for good
 * (`oh.SentAtProblem`). An honest phone only gets there with a wrong clock, and
 * then EVERY send fails the same way, for a reason the user cannot see: the
 * message just turns red. Said once per session: the fix is the same for all of
 * them, and a stack of identical alerts buries it.
 */

import { showAlert } from "@/shared/alert";
import { formatUserError, humanizeError } from "@/shared/errorMessages";

let told = false;

export function tellClockAheadOnce(err: unknown): void {
  if (told) return;
  told = true;
  showAlert(
    "Message not sent",
    formatUserError(
      humanizeError(err, {
        message: "Your phone's clock is ahead. Set it to the correct time, then send again.",
        code: "MSG-010",
      }),
    ),
  );
}
