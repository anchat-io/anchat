/**
 * The typed restore's dialogs.
 *
 *   - A guessable phrase is refused with one button, before anything runs.
 *   - A phrase the server knows no account for is said, with one button,
 *     Back: a typed phrase is never made into a new account. The restore has
 *     undone what it wrote before this is shown; resolves when the person
 *     leaves the dialog, by Back or any other way.
 *   - Forgetting the account the words prompt was opened for is asked once
 *     more; true only for the destructive button, false for Cancel or any
 *     other way out.
 */

import { showAlert } from "@/shared/alert";
import {
  FORGET_ACCOUNT_CANCEL,
  FORGET_ACCOUNT_CONFIRM,
  FORGET_ACCOUNT_TITLE,
  forgetAccountBody,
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

export function confirmForgetAccount(name: string): Promise<boolean> {
  return new Promise(resolve => {
    let answered = false;
    const answer = (forget: boolean) => {
      if (answered) return;
      answered = true;
      resolve(forget);
    };
    showAlert(
      FORGET_ACCOUNT_TITLE,
      forgetAccountBody(name),
      [
        { text: FORGET_ACCOUNT_CANCEL, style: "cancel", onPress: () => answer(false) },
        { text: FORGET_ACCOUNT_CONFIRM, style: "destructive", onPress: () => answer(true) },
      ],
      { cancelable: true, onDismiss: () => answer(false) },
    );
  });
}
