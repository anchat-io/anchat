/**
 * Composer layout invariants.
 *
 * Layout itself is not testable here — there is no Yoga in Node, and the facts
 * that drove this change came from `uiautomator` on a device. What IS testable
 * are the two rules underneath it, and both have a night of debugging behind
 * them.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source. Never to inferred behaviour.
 */
import {
  COMPOSER_OVERLAP,
  FLOATING_BUTTON_BASE_BOTTOM,
  FLOATING_BUTTON_GAP,
  MESSAGE_LIST_BOTTOM_PADDING,
} from "@/features/chats/components/floatingButtonsLayout";
import { styles as chatInputStyles } from "@/ui/ChatInput/ChatInput.styles";
import { createStyles as createChatScreenStyles } from "@/features/chats/screens/ChatScreen.styles";

describe("the overlap cancels — change it and nothing may move", () => {
  /**
   * The message list's box is pulled COMPOSER_OVERLAP below its flow position so
   * the chat scrolls behind the composer's translucent bar, and everything that
   * must clear the composer adds the same amount back. The overlap is therefore
   * invisible: it moves the BOX, never the content.
   *
   * That only holds while all three sites use the same number. Adding it to one
   * and not another is not a cosmetic slip — it is how the newest message came
   * to bounce on every composer resize, which is what these assertions exist to
   * stop coming back.
   */
  it("leaves the newest message a fixed gap above the composer", () => {
    expect(MESSAGE_LIST_BOTTOM_PADDING - COMPOSER_OVERLAP).toBe(40);
  });

  it("leaves the lowest floating button one gap above the composer", () => {
    expect(FLOATING_BUTTON_BASE_BOTTOM - COMPOSER_OVERLAP).toBe(FLOATING_BUTTON_GAP);
  });

  it("pulls the list's box down by exactly the amount the others add back", () => {
    // The one coupling that spans two files, and so the one that can drift
    // silently: the stylesheet must not hardcode its own number.
    const anyTheme = new Proxy({}, { get: () => new Proxy({}, { get: () => "#000000" }) });
    const styles = createChatScreenStyles(anyTheme as never);
    expect(styles.messagesContainer.marginBottom).toBe(-COMPOSER_OVERLAP);
  });

  it("reaches far enough to cover a composer at its tallest", () => {
    // Mention list + reply bar + a full multi-line field. If the overlap were
    // ever trimmed below that, the chat would stop showing through the bar for
    // exactly the states this ticket was about.
    expect(COMPOSER_OVERLAP).toBeGreaterThanOrEqual(400);
  });
});

describe("a shared style may not carry a flex that changes meaning", () => {
  /**
   * `flex: 1` means WIDTH when the parent is the composer row and HEIGHT when it
   * is one of the field wrappers. `inputWrapper` is shared by all three field
   * variants and carried one, so in both iOS branches — nested under the
   * GlassView slot on 26, under the BlurView on 18 — it became a zero flex basis
   * on the height, contributed nothing, and collapsed the field onto minHeight
   * so it stopped growing with the text.
   *
   * Android escaped it only because there the styles merge onto ONE view that is
   * a direct child of the row. So two of three platforms were broken and the one
   * being developed on was not, which is why it survived a night of testing.
   *
   * These assert the shape of a style object rather than a behaviour, which is
   * unusual and deliberate: the rule is invisible at the call site, and the cost
   * of it being wrong was three platforms.
   */
  it("keeps flex off the style every field variant shares", () => {
    expect(chatInputStyles.inputWrapper).not.toHaveProperty("flex");
  });

  it("keeps flex off the slot that holds the text field's own height", () => {
    // Same rule one level further down: this one collapsed the field even on
    // Android, and was masked before only because the composer row was
    // absolutely positioned.
    expect(chatInputStyles.inputContentSlot).not.toHaveProperty("flex");
  });

  it("puts the row's flex on the elements that are actually in the row", () => {
    expect(chatInputStyles.inputFieldSlot.flex).toBe(1);
    expect(chatInputStyles.inputBlurWrapper.flex).toBe(1);
  });
});
