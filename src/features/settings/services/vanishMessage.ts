/**
 * What the Vanish confirmation says. Deleting the account
 * deletes its store lines on our server but cannot cancel a store subscription:
 * only the person can, in the store. App Store 5.1.1(v) requires the deletion in
 * the app, and it must not leave a paying person paying for an account that is
 * gone. The store sentence is the build's channel's (null in the APK).
 */
const VANISH_BODY =
  "This will permanently delete ALL your data including messages, conversations, contacts, and account information. This action cannot be undone. Are you absolutely sure?";

export function vanishConfirmMessage(storeWarning: string | null): string {
  return storeWarning ? `${storeWarning}\n\n${VANISH_BODY}` : VANISH_BODY;
}
