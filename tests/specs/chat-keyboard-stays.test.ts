/**
 * The chat's keyboard (Android to match iOS).
 *
 * 1. Edit from the message menu opens the FULL-SCREEN editor — the screen the
 *    composer's expand button opens — in its edit mode, prefilled with the
 *    message: "Edit message", Save for send, the close button discards. The
 *    small edit dialog, which misbehaved over an open keyboard, is gone; there
 *    is no second editor. The composer lets go of its field before the editor
 *    opens, through the same function as its expand button.
 * 2. A tap or a long-press on a bubble leaves an open keyboard open: nothing on
 *    the bubble's path (the conversation's container, the bubble, the message
 *    menu) blurs the composer or dismisses the keyboard.
 * 3. A tap on the EMPTY part of the conversation closes it: the list's wrapper
 *    takes, in the bubble phase, the touches no bubble took, and dismisses on
 *    release (not on a scroll, which terminates the touch). The list's
 *    `keyboardShouldPersistTaps="handled"` alone did not do it on Android.
 *
 * Static: this suite renders no React Native. Comments are stripped before
 * matching, because the files explain in prose the calls they no longer make.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(root, p), "utf8");

/** Source with // and /* *\/ comments removed (strings here hold neither). */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

const editor = code(read("ui/ChatInput/MessageEditor.tsx"));
const expanded = code(read("ui/ChatInput/ExpandedComposer.tsx"));
const input = code(read("ui/ChatInput/ChatInput.tsx"));
const menu = code(read("ui/MessageContextMenu/MessageContextMenu.tsx"));
const chat = code(read("features/chats/screens/ChatScreen.tsx"));
const bubble = code(read("ui/MessageBubble/MessageBubble.tsx"));

/** The JSX element that starts at `open`, up to the end of its opening tag. */
function openingTag(src: string, open: string): string {
  const start = src.indexOf(open);
  expect(start).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf(">\n", start) + 1);
}

describe("Edit opens the full-screen editor in its edit mode", () => {
  it("the old edit dialog is gone: no file, no name anywhere in src", () => {
    expect(existsSync(join(root, "ui/EditMessageModal"))).toBe(false);
    const naming = sourceFiles(root).filter(f =>
      code(readFileSync(f, "utf8")).includes("EditMessageModal"),
    );
    expect(naming).toEqual([]);
  });

  it("the conversation edits through MessageEditor, wired to the edit save and cancel", () => {
    expect(chat).toMatch(/import \{ MessageEditor \} from "@\/ui\/ChatInput\/MessageEditor";/);
    expect(chat).toMatch(
      /<MessageEditor\s+visible=\{editModalVisible\}\s+initialContent=\{editingMessageContent\}\s+onSave=\{handleSaveEdit\}\s+onCancel=\{handleCancelEdit\}\s*\/>/,
    );
    // The save is the edit use case, as the dialog's was.
    const save = chat.slice(
      chat.indexOf("const handleSaveEdit"),
      chat.indexOf("const handleSendNow"),
    );
    expect(save).toMatch(/await editMessage\(editingMessageId, newContent\)/);
  });

  it("MessageEditor is the expanded composer in edit mode, with a guarded save", () => {
    const tag = openingTag(editor, "<ExpandedComposer");
    expect(tag).toMatch(/mode="edit"/);
    expect(tag).toMatch(/onSend=\{\(\) => void handleSave\(\)\}/);
    expect(tag).toMatch(/onClose=\{cancel\}/);
    expect(tag).toMatch(/sendDisabled=\{!canSave\}/);
    expect(tag).toMatch(/busy=\{saving\}/);
    expect(editor).toMatch(/if \(savingRef\.current \|\|/);
    expect(editor).toMatch(/if \(!savingRef\.current\) onCancel\(\);/);
  });

  it("edit mode says what it is: the title, Save, and a close that discards", () => {
    expect(expanded).toMatch(/\{editing \? "Edit message" : "Message"\}/);
    expect(expanded).toMatch(/\{busy \? "Saving…" : "Save"\}/);
    expect(expanded).toMatch(/editing \? "Discard the edit" : "Back to the composer"/);
  });

  it("the editor raises the keyboard from the modal's onShow, never a timer", () => {
    expect(expanded).toMatch(/const handleShown = \(\) => fieldRef\.current\?\.focus\(\);/);
    expect(expanded).toMatch(/<AppModal[^>]*onShow=\{handleShown\}/);
    expect(expanded).not.toMatch(/setTimeout/);
  });

  it("every way out of the editor lets go of its field first, edit mode included", () => {
    expect(expanded).toMatch(/onPress=\{\(\) => leave\(onClose\)\}/);
    expect((expanded.match(/onPress=\{\(\) => leave\(onSend\)\}/g) ?? []).length).toBe(2);
  });

  it("the composer lets go of its field before the editor opens, as for expand", () => {
    expect(input).toMatch(
      /const releaseField = \(\) => \{\s*setSuppressed\(true\);\s*textInputRef\.current\?\.blur\(\);\s*\};/,
    );
    expect(input).toMatch(
      /useImperativeHandle\(ref, \(\) => \(\{ releaseForEditor: releaseField \}\)\);/,
    );
    expect(input).toMatch(/releaseField\(\);\s*setExpanded\(true\);/);
    const open = chat.slice(
      chat.indexOf("const handleEditMessage"),
      chat.indexOf("const handleSaveEdit"),
    );
    expect(open).toMatch(
      /chatInputRef\.current\?\.releaseForEditor\(\);[\s\S]*setEditModalVisible\(true\)/,
    );
    expect(chat).toMatch(/<ChatInput\s+ref=\{chatInputRef\}/);
  });

  it("a reply after the editor still raises the keyboard", () => {
    const reply = input.slice(
      input.indexOf("if (replyingTo) {"),
      input.indexOf("}, [replyingTo]);"),
    );
    expect(reply).toMatch(/if \(silentlyFocused\) setSuppressed\(false\);/);
    expect(reply).toMatch(
      /if \(silentlyFocused\) textInputRef\.current\?\.blur\(\);\s*textInputRef\.current\?\.focus\(\);/,
    );
  });
});

describe("a tap or a long-press on a bubble keeps the keyboard open", () => {
  it("the message menu neither dismisses the keyboard nor blurs anything", () => {
    expect(menu).not.toMatch(/Keyboard\s*\.\s*dismiss/);
    expect(menu).not.toMatch(/\.blur\(\)/);
  });

  it("the message menu sits above the keyboard it leaves open", () => {
    expect(menu).toMatch(/const keyboardHeight = useKeyboardState\(s => s\.height\);/);
    expect(menu).toMatch(
      /contentContainerStyle=\{\{ flexGrow: 1, paddingBottom: keyboardHeight \}\}/,
    );
  });

  it("the conversation takes no touch in the capture phase", () => {
    expect(chat).not.toMatch(/onStartShouldSetResponderCapture/);
    expect(chat).not.toMatch(/onTouchStart=\{[^}]*Keyboard/);
  });

  it("the bubble is a Pressable that claims its tap and its long-press", () => {
    expect(bubble).toMatch(
      /<Pressable\s+onPress=\{handlePress\}\s+onLongPress=\{handleLongPress\}/,
    );
  });

  it("the bubble's press and long-press paths do not touch the keyboard", () => {
    expect(bubble).not.toMatch(/Keyboard\s*\.\s*dismiss/);
    expect(bubble).not.toMatch(/\.blur\(\)/);
  });

  it("Reply and long-press only set state; the reply focuses the composer", () => {
    const reply = chat.slice(
      chat.indexOf("const handleReplyToMessage"),
      chat.indexOf("const handleCancelReply"),
    );
    expect(reply).not.toMatch(/Keyboard|blur/);
  });
});

describe("a tap on the empty part of the conversation closes the keyboard", () => {
  const wrapper = openingTag(
    chat,
    "<Animated.View\n              style={[styles.flexOne, messageListAnimatedStyle]}",
  );

  it("the list's wrapper takes, in the bubble phase, the touches nothing else took — only while a keyboard is up", () => {
    // MUTATION: `() => true` — with the keyboard down the wrapper holds every
    // touch the bubbles leave and the list scrolls only some of the time.
    expect(wrapper).toMatch(
      /onStartShouldSetResponder=\{\(\) => KeyboardController\.isVisible\(\)\}/,
    );
    expect(wrapper).not.toMatch(/onStartShouldSetResponder=\{\(\) => true\}/);
    expect(wrapper).toMatch(/onResponderTerminationRequest=\{\(\) => true\}/);
  });

  it("and dismisses on release — a scroll terminates the touch and is never a release", () => {
    expect(wrapper).toMatch(/onResponderRelease=\{\(\) => Keyboard\.dismiss\(\)\}/);
    expect(wrapper).not.toMatch(/onResponderGrant|onResponderTerminate=|onResponderMove/);
  });

  it("it wraps the list itself", () => {
    const at = chat.indexOf(wrapper);
    // Inside the list's own provider of the history's openings (`historyOpenings.ts`), if any.
    expect(chat.slice(at + wrapper.length).trimStart()).toMatch(
      /^(<HistoryOpeningsContext\.Provider value=\{historyOpenings\}>\s*)?\{renderMessageContent\(\)\}/,
    );
  });

  it("the list keeps handled taps, so a bubble's tap is the bubble's", () => {
    const list = chat.slice(
      chat.indexOf("<FlatList"),
      chat.indexOf("/>", chat.indexOf("<FlatList")),
    );
    expect(list).toMatch(/keyboardShouldPersistTaps="handled"/);
  });
});
