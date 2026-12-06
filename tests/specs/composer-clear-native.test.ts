/**
 * The composer empties its native field when the draft is cleared. On iOS a
 * multi-line field emptied by the `value` prop alone kept the height of the text it held,
 * so the composer stayed tall after a long message was sent.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = readFileSync(join(__dirname, "../../src/ui/ChatInput/ChatInput.tsx"), "utf8");

describe("composer clear", () => {
  it("clearDraft clears the native field as well as the state", () => {
    const start = SRC.indexOf("const clearDraft = () => {");
    expect(start).toBeGreaterThan(-1);
    const body = SRC.slice(start, SRC.indexOf("};", start));
    // MUTATION: `setText("")` alone — the iOS field keeps its multi-line height.
    expect(body).toContain("textInputRef.current?.clear();");
    expect(body).toContain('setText("");');
  });
});
