/**
 * Telling the user why a change to their own devices did not go through, when
 * the server refused it on the clock.
 *
 * Four refusals have something the user can act on, and each says so once a
 * session — a stack of identical alerts buries the one thing to do:
 *
 *   revive_blocked_by_recovery  this phone lapsed and a recovery of the account
 *                               is waiting: it cannot come back until the
 *                               recovery is finished or cancelled elsewhere;
 *   cosigner_expired            this phone was inactive when it signed (the
 *                               banner, or the screen over the app, says
 *                               whether for now or for good);
 *   issued_in_future            the phone's clock is wrong;
 *   device-limit                the account already holds the most devices it may.
 *
 * Every other refusal of a roster op is visible on its own row and is not
 * repeated here.
 */

import { showAlert } from "@/shared/alert";
import { deviceLimitText } from "@/shared/deviceLimit";
import { formatUserError, humanizeError } from "@/shared/errorMessages";

const told = new Set<string>();

const COPY: Record<string, { title: string; message: string; code: string }> = {
  revive_blocked_by_recovery: {
    title: "This phone can't come back yet",
    message:
      "Your account is being recovered on another phone. This phone can come back once that recovery is finished or cancelled.",
    code: "DEV-010",
  },
  // Neutral on purpose: a phone that is inactive for now (a primary waiting
  // for its revive) is refused the same way as one that lapsed for good, and
  // the banner or the screen over the app says which it is.
  cosigner_expired: {
    title: "This change wasn't made",
    message:
      "This phone was inactive when it was sent, so it can't change your devices. Make the change from a device you use.",
    code: "DEV-014",
  },
  // device.approve refused by the server because the account is full (a race:
  // the approving phone checks first, `approveJoinRequest`). The text is the
  // account-full sentence every place shows.
  "device-limit": {
    title: "This device can't be added",
    message: deviceLimitText(),
    code: "ADM-015",
  },
  issued_in_future: {
    title: "Your devices were not changed",
    message: "Your phone's clock is ahead. Set it to the correct time, then try again.",
    code: "DEV-011",
  },
};

/** True when the refusal was one of these and the user has been told. */
export function tellRosterRefusalOnce(reason: string | null, err: unknown): boolean {
  const copy = reason ? COPY[reason] : undefined;
  if (!copy) return false;
  if (told.has(reason as string)) return true;
  told.add(reason as string);
  showAlert(
    copy.title,
    formatUserError(humanizeError(err, { message: copy.message, code: copy.code })),
  );
  return true;
}
