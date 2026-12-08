/**
 * The typed restore's two dialogs.
 *
 *   - A guessable phrase is refused with one button, before anything runs.
 *   - A phrase the server knows no account for is said, with one button,
 *     Back: a typed phrase is never made into a new account. The restore has
 *     undone what it wrote before this is shown; resolves when the person
 *     leaves the dialog, by Back or any other way.
 */

import { showAlert } from "@/shared/alert";
import {
  GUESSABLE_PHRASE_BODY,
  GUESSABLE_PHRASE_OK,
  GUESSABLE_PHRASE_TITLE,
  NO_ACCOUNT_BACK,
  NO_ACCOUNT_BODY,
  NO_ACCOUNT_TITLE,
} from "../restorePhraseCopy";

export function refuseGuessablePhrase(): void {
  showAlert(GUESSABLE_PHRASE_TITLE, GUESSABLE_PHRASE_BODY, [{ text: GUESSABLE_PHRASE_OK }]);
}

export function tellNoAccountFound(): Promise<void> {
  return new Promise(resolve => {
    showAlert(
      NO_ACCOUNT_TITLE,
      NO_ACCOUNT_BODY,
      [{ text: NO_ACCOUNT_BACK, style: "cancel", onPress: () => resolve() }],
      { cancelable: false, onDismiss: () => resolve() },
    );
  });
}
