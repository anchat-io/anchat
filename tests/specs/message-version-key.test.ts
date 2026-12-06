/**
 * The chat list and the chat key a decrypted message on its VERSION: the list, keyed on the id, kept the text from before an edit.
 */
import { messageVersionKey } from "@/shared/messageVersionKey";

it("names a different entry for each version of one message", () => {
  const created = messageVersionKey("m-1", null);
  const edited = messageVersionKey("m-1", "2026-10-20T10:02:00.000Z");
  const editedAgain = messageVersionKey("m-1", "2026-10-20T10:03:00.000Z");
  // MUTATION: the id alone — every version reads the first one's text.
  expect(new Set([created, edited, editedAgain]).size).toBe(3);
  expect(messageVersionKey("m-1", "2026-10-20T10:02:00.000Z")).toBe(edited);
  expect(messageVersionKey("m-1", undefined)).toBe(created);
});
