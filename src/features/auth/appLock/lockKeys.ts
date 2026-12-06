/**
 * The one way an account's rootId becomes part of an App Lock SecureStore key
 * (settings, origin, PIN, duress, fail counter, the first-run warning's mark).
 * SecureStore keys allow only [A-Za-z0-9._-], so anything else is replaced. One
 * function, because two spellings of it would address two different items for
 * the same account.
 */
export function safeRootId(rootId: string): string {
  return rootId.replace(/[^A-Za-z0-9._-]/g, "_");
}
