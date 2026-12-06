/**
 * The Log out sheet's flow, apart from its view.
 *
 * The words are today's (the alert it replaces): "Logout" keeps the account on
 * the device, "Logout & Forget" asks "Forget this account?" a second time with
 * what forgetting costs (`forgetConsequence`).
 *
 * The order is the point:
 * - `open` starts reading what forgetting costs, so the second question has it;
 * - a choice only records itself and asks the sheet to close;
 * - `closed` (the sheet is fully gone: `SheetModal`'s `onClosed`) acts on it:
 *   the logout's overlay, or the second question, never opens while the sheet is
 *   still on screen (two native modals swapping in one commit);
 * - a dismissal (the scrim, a drag, Android back, Cancel) is a decision too:
 *   `closed` does nothing;
 * - the first decision wins until the next `open` or `closed`: a stray tap on
 *   "Logout" while the sheet leaves after Cancel logs nobody out, and back or the
 *   scrim after "Logout" does not take the logout away.
 */

export type LogoutChoice = "logout" | "forget";

/** What forgetting costs, read when the sheet opened: the text, or why it could not be read. */
export type ConsequenceRead = { ok: true; text: string } | { ok: false; error: unknown };

export const LOGOUT_SHEET_TEXT = {
  title: "Log out",
  body:
    "Logging out keeps this account on the device so you can sign back in. " +
    "Log out & Forget also removes its recovery data from here.",
  logout: "Logout",
  logoutDetail: "The account stays on this device.",
  forget: "Logout & Forget",
  forgetDetail: "Also removes its recovery data from here.",
  cancel: "Cancel",
} as const;

export const FORGET_CONFIRM_TEXT = {
  title: "Forget this account?",
  /** Followed by what forgetting costs (`forgetConsequenceText`). */
  lead:
    "This removes this account from this device. Any other account here is " +
    "untouched, and you will need your recovery phrase to add it back. ",
  cancel: "Cancel",
  confirm: "Forget Account",
} as const;

export interface LogoutSheetDeps {
  /** Shows or hides the sheet. */
  setVisible: (visible: boolean) => void;
  /** What forgetting this device costs (`forgetConsequence(userId)`). */
  readConsequence: () => Promise<string>;
  /** The teardown (`performLogout`). */
  performLogout: (forgetSeed: boolean) => Promise<void>;
  /** Asks "Forget this account?" with what the sheet's read found. */
  confirmForget: (consequence: Promise<ConsequenceRead>) => void;
}

export interface LogoutSheet {
  open: () => void;
  choose: (choice: LogoutChoice) => void;
  dismiss: () => void;
  closed: () => void;
}

export function createLogoutSheet(deps: () => LogoutSheetDeps): LogoutSheet {
  let pending: LogoutChoice | null = null;
  // A choice or a dismissal was made since the sheet opened: later ones are ignored.
  let decided = false;
  let consequence: Promise<ConsequenceRead> | null = null;
  const read = (): Promise<ConsequenceRead> =>
    deps()
      .readConsequence()
      .then(
        text => ({ ok: true as const, text }),
        error => ({ ok: false as const, error }),
      );
  return {
    open() {
      pending = null;
      decided = false;
      consequence = read();
      deps().setVisible(true);
    },
    choose(choice) {
      if (decided) return;
      decided = true;
      pending = choice;
      deps().setVisible(false);
    },
    dismiss() {
      if (decided) return;
      decided = true;
      pending = null;
      deps().setVisible(false);
    },
    closed() {
      const choice = pending;
      pending = null;
      decided = false;
      if (choice === "logout") {
        void deps().performLogout(false);
      } else if (choice === "forget") {
        deps().confirmForget(consequence ?? read());
      }
      consequence = null;
    },
  };
}
