/**
 * The notice "Create account" shows before anything is made, in one
 * place: its words, and the one decision its two buttons make, kept pure so a
 * test can hold it (the hook needs a rendered tree). Errors live in
 * `src/shared/errorMessages.ts`; this is the non-error copy beside them.
 *
 * Signup shows the recovery phrase and then the 6 recovery words. They are the
 * only way back into the account and nobody can recover them for the owner, who
 * used to meet them with no warning: not ready to write them down, or somewhere
 * the screen can be seen. The notice comes BEFORE the seed is drawn, the key is
 * made, the infra is built or a picker entry exists, so Cancel has nothing to
 * undo. Import and restore never pass through it: that account already holds its
 * phrase.
 *
 * The names are the app's own: "recovery phrase" (the 12 words) and "recovery
 * words" (the 6), as RecoveryFlow and RecoveryWordsSetup say them.
 */

export const SIGNUP_NOTICE_TITLE = "Before you begin";

export const SIGNUP_NOTICE_INTRO =
  "Creating your account takes a few minutes. Along the way you'll get your recovery phrase and your 6 recovery words. They are the only way back into your account if you lose this phone, and nobody, us included, can recover them for you.";

/** A piece of a line; `bold` pieces are the ones the eye must not miss. */
export interface NoticePart {
  text: string;
  bold?: boolean;
}

export const SIGNUP_NOTICE_POINTS: readonly (readonly NoticePart[])[] = [
  [
    { text: "Have a " },
    { text: "pen and paper", bold: true },
    {
      text: " ready to write them down. Don't take a screenshot or save them in another app.",
    },
  ],
  [
    { text: "Do this " },
    { text: "somewhere quiet, on your own", bold: true },
    { text: ", where nobody can see your screen." },
  ],
];

export const SIGNUP_NOTICE_CANCEL_LABEL = "Cancel";
export const SIGNUP_NOTICE_CONTINUE_LABEL = "Continue";

export type SignupNoticeChoice = "cancel" | "continue";

/**
 * What a button does. Both go back to the welcome step (Continue's loading
 * state is the welcome step's: "Creating your account..." is what signup has
 * always shown); only Continue starts the signup. Cancel returns
 * `startSignup: false`, and the hook calls nothing that makes a seed, a key,
 * infra or a picker entry on that answer.
 */
export function outcomeOfSignupNotice(choice: SignupNoticeChoice): {
  step: "welcome";
  startSignup: boolean;
} {
  return { step: "welcome", startSignup: choice === "continue" };
}
