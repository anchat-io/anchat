/**
 * What the recovery words bring back, in the owner's words (owner's answer
 * Q6). Since the profile-root escrow (protocol P6), a recovery with the
 * 12-word phrase and the 6 recovery words restores the account's own profile and its
 * friends; message history of direct chats and private groups never comes back (it
 * lives only on devices: forward secrecy), and public groups bring their history.
 */

/** Shown on the recovery-words screen, beside the words (exact text). */
export const RECOVERY_WORDS_RESTORE_TEXT =
  "If you lose all your devices, these 6 words with your 12 bring back your account, your profile and your friends. Messages in direct chats and private groups do not come back: they live only on your devices. Public groups bring their history.";

/** Shown on the recovery's last screen. */
export const RECOVERY_RESTORING_PROFILE = "Your profile and your friends are being restored.";
