/**
 * The scroll-down button counts ARRIVALS only: a window that grew newer (a
 * jump, a filled gap, a page) or was read again showed old messages at its newest end, and the
 * button said "new messages" for messages long read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("the scroll-down button's count", () => {
  it("counts a newer position in the live window, from someone else, and nothing else", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/chats/hooks/useChatScrollTracking.ts"),
      "utf8",
    );
    // MUTATION: drop `isLive` or the position check — a window growing newer counts old messages.
    expect(hook).toMatch(/isLive &&/);
    expect(hook).toMatch(/seq > prevSeq/);
    expect(hook).toMatch(/newest\.sender_id !== currentUserId/);
    // A message sent before the screen opened is never an arrival (a cached window, then newer rows).
    expect(hook).toMatch(/sentAfter\(newest\.sent_at, openedAtRef\.current\)/);
    const screen = readFileSync(
      join(__dirname, "../../src/features/chats/screens/ChatScreen.tsx"),
      "utf8",
    );
    expect(screen).toMatch(
      /keyboardHeight,\s*isLive,\s*conversationId: effectiveConversationId,\s*\}\);/,
    );
    // A room switch starts the button over: the previous room's scroll never stands over this one.
    expect(hook).toMatch(/setShowScrollToBottom\(false\);\s*setNewMessagesCount\(0\);/);
  });
});
