/**
 * A deleted message leaves no gap in the chat list: the row takes no height
 * once its animation ends, and stays so until the delete has taken it out of
 * the list; a delete that fails gives it back.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("a deleted row leaves no gap behind it", () => {
  const HOOK = "src/ui/MessageBubble/useMessageDeleteAnimation.ts";
  const SCREEN = "src/features/chats/screens/ChatScreen.tsx";

  it("at the end of its animation the row takes no height", () => {
    const hook = code(HOOK);
    expect(hook).toMatch(/const gone = progress\.value >= 1;/);
    expect(hook.match(/display: gone \? \("none" as const\) : \("flex" as const\)/g)).toHaveLength(
      2,
    );
  });

  it("the row stays deleting until the delete has taken it out of the list", () => {
    const screen = code(SCREEN);
    const done = screen.slice(screen.indexOf("const handleDeleteAnimationComplete"));
    // MUTATION: taken out of the deleting set before the delete — the row is drawn
    // again at full height for the time the delete takes.
    expect(done).toMatch(
      /deleteMessage\(messageId\)[\s\S]*?\.finally\(\(\) => \{\s*deletesInFlightRef\.current\.delete\(messageId\);\s*setDeletingMessageIds\(/,
    );
    expect(done.indexOf("deleteMessage(messageId)")).toBeLessThan(
      done.indexOf("setDeletingMessageIds("),
    );
  });

  it("a delete already sent for a row is not sent again", () => {
    const screen = code(SCREEN);
    const done = screen.slice(screen.indexOf("const handleDeleteAnimationComplete"));
    // MUTATION: no guard — a row mounted again mid-delete ends its animation again and deletes twice.
    expect(done).toMatch(
      /if \(deletesInFlightRef\.current\.has\(messageId\)\) return;\s*deletesInFlightRef\.current\.add\(messageId\);\s*deleteMessage\(messageId\)/,
    );
  });

  it("a delete that fails gives the row back", () => {
    expect(code(HOOK)).toMatch(
      /else if \(!isDeleting && progress\.value > 0\) \{\s*isAnimatingRef\.current = false;\s*progress\.value = 0;\s*pop\.value = 0;/,
    );
  });
});
