/**
 * What the typed restore says of a phrase it will not take as it is: one
 * place for both dialogs' words.
 */

/** A phrase anyone could guess (`isGuessablePhrase`), refused when Restore is pressed. */
export const GUESSABLE_PHRASE_TITLE = "This phrase isn't safe";
export const GUESSABLE_PHRASE_BODY =
  "These words follow a pattern anyone could guess, so an account on them could be taken by someone else. Use the 12 words AnChat gave you, or create a new account.";
export const GUESSABLE_PHRASE_OK = "OK";

/** A phrase the server knows no account for: never made into one, the person goes back. */
export const NO_ACCOUNT_TITLE = "No account found";
export const NO_ACCOUNT_BODY =
  "No account uses these words. Check them and try again, or go back and create a new account.";
export const NO_ACCOUNT_BACK = "Back";
