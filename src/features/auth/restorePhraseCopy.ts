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

/**
 * The words prompt a tap opens for an account whose key this phone no longer holds and whose
 * seed cannot bring it back (`staleAccountTap.ts`): the line above the field, and its Forget.
 * `name` is the account's name as the account list shows it.
 */
export const wordsForAccountLine = (name: string): string =>
  `This phone no longer holds the key of ${name}. Enter its 12 words to use it here.`;
export const FORGET_THIS_ACCOUNT = "Forget this account";

/** The Forget's confirmation. */
export const FORGET_ACCOUNT_TITLE = "Forget this account?";
export const forgetAccountBody = (name: string): string =>
  `${name} leaves this phone. Other accounts here are not touched. The account is not deleted, but without its 12 words or another device signed in to it, it can't be opened again.`;
export const FORGET_ACCOUNT_CANCEL = "Cancel";
export const FORGET_ACCOUNT_CONFIRM = "Forget Account";
