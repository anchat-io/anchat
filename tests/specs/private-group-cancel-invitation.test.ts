/**
 * Cancelling a private group's invitation is a `remove` link of its chain, never the
 * server's `participant.remove` (the server holds no private group,
 * refused the op, and the refusal's compensation took the owner out of their own group).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = readFileSync(
  join(__dirname, "..", "..", "src", "presentation", "hooks", "useConversation.ts"),
  "utf8",
);

it("asks whether the group is private before anything else, and removes through the chain", () => {
  const cancel = src.slice(src.indexOf("const cancelInvitation = useCallback("));
  const privateCheck = cancel.indexOf("isPrivateGroupIn(freshReader(infra.db), conversationId)");
  const chainRemove = cancel.indexOf("cancelPrivateInvitation(groupFlowsOf()");
  const serverOp = cancel.indexOf('op: "participant.remove"');
  // MUTATION: the server op for a private group — the owner loses the group.
  expect(privateCheck).toBeGreaterThan(-1);
  expect(chainRemove).toBeGreaterThan(privateCheck);
  expect(serverOp).toBeGreaterThan(chainRemove);
  // The private branch returns before the server op is reached.
  expect(cancel.slice(chainRemove, serverOp)).toMatch(/return;/);
});
