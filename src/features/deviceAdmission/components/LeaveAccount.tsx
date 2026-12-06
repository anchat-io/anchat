/**
 * The ways off an admission screen: keep the account here and use
 * another, or remove it from this phone. Drawn the same on every screen that
 * offers them, so "Remove" always says it erases and the keep-it way is never
 * missing where the account waits.
 */

import React from "react";

import { AdmissionButton } from "./AdmissionScreen";

/** The erase's label wherever it is offered: it says what it does. */
export const REMOVE_ACCOUNT_LABEL = "Remove this account from this phone";

export interface AdmissionExit {
  /**
   * Sign out and keep the account waiting here (a plain logout, to the account
   * picker). Null when the account waits for nothing now — the picker would
   * have no true word for it.
   */
  switchAccount: (() => void) | null;
  /** Erase the account from this phone, after a confirmation. */
  remove: () => void;
  /** Which of the two is running, if either. */
  leaving: "switch" | "remove" | null;
}

export function LeaveAccount({ exit }: { exit: AdmissionExit }) {
  return (
    <>
      {exit.switchAccount ? (
        <AdmissionButton
          label="Use another account"
          kind="secondary"
          onPress={exit.switchAccount}
          busy={exit.leaving === "switch"}
          disabled={exit.leaving === "remove"}
        />
      ) : null}
      <AdmissionButton
        label={REMOVE_ACCOUNT_LABEL}
        kind="quiet"
        onPress={exit.remove}
        busy={exit.leaving === "remove"}
        disabled={exit.leaving === "switch"}
      />
    </>
  );
}
