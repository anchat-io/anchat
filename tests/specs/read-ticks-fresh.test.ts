/**
 * The chat's read cursors are read FRESH: the load runs on
 * `participants_changed`, right after a cursor's commit, and the read connection may
 * not see it yet. Read there, a receipt that landed left the ticks one step behind until
 * the chat was opened again (public group).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

it("the cursor load reads through the write connection", () => {
  const src = readFileSync(
    join(__dirname, "..", "..", "src", "features", "chats", "hooks", "useChatFlow.ts"),
    "utf8",
  );
  const at = src.indexOf("SELECT cp.user_id, cp.last_read_seq AS cursor_seq");
  expect(at).toBeGreaterThan(-1);
  const call = src.slice(src.lastIndexOf("await infra.db.", at), at);
  // MUTATION: `getAll` back — the stale read the ticks waited on.
  expect(call).toMatch(/^await infra\.db\.getAllFresh</);
});
