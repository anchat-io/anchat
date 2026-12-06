/**
 * What the login screen's notice says after this phone erased an account, per kind
 * (`removedDeviceNotice`). Pure, so the copy is held by a spec without rendering.
 */

/**
 * The copy per kind. The warning is for a device that WAS a member and was removed;
 * a phone the account never admitted (a stopped recovery, a denied join) was refused by the
 * account's own devices, which says nothing about who holds the phrase.
 */
export const REMOVED_DEVICE_COPY = {
  removed: {
    title: "This device was removed from your account",
    body: "It no longer receives or sends messages. What the app held on this phone has been erased, or is being erased now.",
    warning:
      "If you did not remove it, someone else has your recovery phrase. Treat the account as compromised and move your funds to a new wallet.",
  },
  "not-admitted": {
    title: "This phone was not added to your account",
    body: "Your other devices did not let it in. What the app held for the account on this phone has been erased, or is being erased now. You can add the account again with your recovery phrase.",
    warning: null,
  },
} as const;
