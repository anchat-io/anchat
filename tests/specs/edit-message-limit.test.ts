/**
 * The edit field is held to the composer's limit, with the composer's behaviour.
 *
 * The old edit dialog had `maxLength={4000}`: a paste past it lost its tail
 * without a word, and the number was its own. Editing is now the full-screen
 * editor in its edit mode (`MessageEditor` over `ExpandedComposer`); the rule is the same. The composer never truncates (no
 * `maxLength`); over `MESSAGE_MAX_LENGTH` it refuses to send and shows the
 * overshoot. Both now read `messageLengthState`, and Save is refused while over.
 *
 * RULE FOR THIS FILE: every case traces to the rule above: the composer's limit, with its behaviour.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { editSaveState } from "@/ui/ChatInput/editSaveState";
import {
  MESSAGE_COUNTER_VISIBLE_WITHIN,
  MESSAGE_MAX_LENGTH,
  messageLengthState,
} from "@/shared/constants/messageLimits";

const SRC = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");

describe("one limit, one behaviour", () => {
  it("a paste over the limit is not truncated by the field and cannot be saved", () => {
    const pasted = "x".repeat(MESSAGE_MAX_LENGTH + 1000);

    const state = editSaveState(pasted, "old", false);

    // MUTATION: Save ignores the limit.
    expect(state.canSave).toBe(false);
    expect(state.isOverLimit).toBe(true);
    expect(state.counter).toBe("−1000");
    expect(state.showCounter).toBe(true);
    // The field itself carries no maxLength: the tail of a paste is never dropped.
    for (const editor of ["ui/ChatInput/MessageEditor.tsx", "ui/ChatInput/ExpandedComposer.tsx"]) {
      expect(read(editor)).not.toMatch(/maxLength=/);
    }
  });

  it("deleting the excess re-enables Save, exactly at the limit", () => {
    expect(editSaveState("x".repeat(MESSAGE_MAX_LENGTH), "old", false).canSave).toBe(true);
    expect(editSaveState("x".repeat(MESSAGE_MAX_LENGTH + 1), "old", false).canSave).toBe(false);
  });

  it("keeps every other reason Save is off: unchanged, empty, saving", () => {
    expect(editSaveState("same", "same", false).canSave).toBe(false);
    expect(editSaveState("   ", "old", false).canSave).toBe(false);
    expect(editSaveState("new", "old", true).canSave).toBe(false);
    expect(editSaveState("new", "old", false).canSave).toBe(true);
  });

  it("the counter appears in the last stretch only, as in the composer", () => {
    const at = (n: number) => messageLengthState("x".repeat(n));
    expect(at(MESSAGE_MAX_LENGTH - MESSAGE_COUNTER_VISIBLE_WITHIN - 1).showCounter).toBe(false);
    expect(at(MESSAGE_MAX_LENGTH - MESSAGE_COUNTER_VISIBLE_WITHIN).showCounter).toBe(true);
    expect(at(MESSAGE_MAX_LENGTH - 5).counter).toBe("5");
  });

  it("the composer and the edit field read the same state, and neither has a number of its own", () => {
    const composer = read("ui/ChatInput/ChatInput.tsx");
    const editor = read("ui/ChatInput/MessageEditor.tsx");
    const save = read("ui/ChatInput/editSaveState.ts");
    expect(composer).toContain("messageLengthState(text)");
    expect(save).toContain("messageLengthState(content)");
    expect(editor).toContain("editSaveState(");
    // Save is refused while over: the button is disabled by the state's canSave.
    expect(editor).toMatch(/sendDisabled=\{!canSave\}/);
    for (const source of [composer, editor, save]) {
      expect(source).not.toMatch(/\b4000\b/);
    }
  });
});
