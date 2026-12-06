/**
 * Seen on an iPhone XR: a DM request accepted while its chat was open kept "Waiting for … to
 * accept" until the chat was left and opened again. The accept emitted
 * `conversation_meta_changed:<id>` (dmRelation.projectDm), but the open chat's watcher read the
 * row again only to notice a delete, so the status it drew stayed PENDING_ACCEPTANCE.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const src = fs.readFileSync(
  path.join(__dirname, "../../src/features/chats/hooks/useChatFlow.ts"),
  "utf8",
);
const watcher = src.slice(src.indexOf("conversation_meta_changed:${normalizedConversationId}"));
const body = watcher.slice(0, watcher.indexOf("return () =>"));

describe("the open chat's conversation watcher", () => {
  it("shows every change of the row, not only a delete", () => {
    // MUTATION: `if (conv?.deleted_at) setConversation(null)` alone — an accept is never drawn.
    expect(body).toMatch(
      /setConversation\(prev => keepIfSameRow\(prev, conv\.deleted_at \? null : conv\)\)/,
    );
  });

  it("keeps a row not found as still syncing, never a delete", () => {
    expect(body).toMatch(/if \(!conv\) return;/);
  });

  it("reads through the write connection, which the emit follows", () => {
    // MUTATION: `infra.conversationRepo.findById` — the lagging read connection answers PENDING.
    expect(body).toMatch(/freshReader\(infra\.db\)/);
    expect(body).not.toMatch(/conversationRepo\.findById/);
  });

  it("names a failed read instead of swallowing it", () => {
    expect(body).toMatch(/logger\.error\("chat\.conversation_reread_failed"/);
    expect(body).not.toMatch(/console\./);
  });
});
