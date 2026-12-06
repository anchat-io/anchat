/**
 * A cache key for one VERSION of a message: an edit keeps the message id and
 * changes the text, so a cache keyed on the id alone keeps serving the text
 * from before the edit. The chat list did exactly that while the chat showed
 * the new text.
 *
 * Keyed on the version's own id, never on `edited_at`: two edits in
 * one millisecond share a time and would be served each other's text.
 */
export function messageVersionKey(messageId: string, versionId?: string | null): string {
  return versionId ? `${messageId}@${versionId}` : messageId;
}
