/**
 * What forgetting this device costs, from the roster this device recorded. Forget on the account's only device revokes it, and the account is then left with no device: coming back takes a
 * recovery — the 6 recovery words and a 24-hour wait — and without the words
 * it never comes back. When the recorded head says this is the only device,
 * the warning says so as a fact, not "if this is your only device".
 *
 * Pure: the caller reads the recorded head; null when this device has none
 * recorded, and then the cost can only be said conditionally.
 */

export interface RecordedHead {
  /** Whether the chain commits to a recovery key (`hasRecoveryKey`). */
  hasRecoveryWords: boolean;
  /** How many devices the head lists, this one included. */
  deviceCount: number;
}

export function forgetConsequenceText(head: RecordedHead | null): string {
  if (!head) {
    return "If this is your only device, signing back in will need your 6 recovery words and a 24-hour wait.";
  }
  const onlyDevice = head.deviceCount <= 1;
  if (head.hasRecoveryWords) {
    return onlyDevice
      ? "This is this account's only device. Coming back needs your 6 recovery words and a 24-hour wait."
      : "Signing back in here will need approval from one of your other devices, or your 6 recovery words and a 24-hour wait.";
  }
  return onlyDevice
    ? "This account has no recovery words and this is its only device: forgetting it here loses the account and its messages for good. Your wallet stays recoverable with your recovery phrase."
    : "This account has no recovery words: signing back in here will need approval from one of your other devices.";
}
