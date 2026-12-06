/**
 * The chat's keyboard has ONE observer.
 *
 * iOS used React Native's KeyboardAvoidingView, which kept its own copy of the
 * last keyboard event (frame converted into the key window, a zero rect while
 * the scene is in the background; padding computed in an async step a later hide
 * does not cancel). Leaving the app with the keyboard up and coming back left a
 * keyboard-sized gap with no keyboard, while useKeyboardHeight held 0.
 *
 * Now the lift and the height every chat reader uses come from
 * react-native-keyboard-controller's native observer, on both platforms.
 *
 * Static: comments are stripped before matching.
 */
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..", "src");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const chat = code(read("features/chats/screens/ChatScreen.tsx"));
const hook = code(read("shared/hooks/useKeyboardHeight.ts"));

const lift = code(read("features/chats/components/ComposerLift.tsx"));

describe("the chat's keyboard lift", () => {
  // MUTATION: a KeyboardAvoidingView back in the chat — React Native's (iOS gap after the app
  // was left) or keyboard-controller's (the gap after a notification's tap, every keyboard
  // value 0 while the view kept its own, seen on a phone).
  it("is ComposerLift, never a KeyboardAvoidingView", () => {
    expect(chat).not.toMatch(/KeyboardAvoidingView/);
    expect((chat.match(/<ComposerLift\b/g) ?? []).length).toBe(1);
  });

  // MUTATION: the iPhone lift back on React state animated from the JS events — the
  // composer trailed the keyboard. MUTATION: the spacer's key dropped —
  // a notification's tap brought the box back with the padding it had before the app was
  // left, every keyboard value 0.
  it("on iOS follows the provider's height in a spacer that is new at every return", () => {
    const ios = lift.slice(lift.indexOf("function IosLift"), lift.indexOf("function AndroidLift"));
    expect(ios).toMatch(/useReanimatedKeyboardAnimation\(\)/);
    expect(ios).not.toMatch(/LayoutAnimation|paddingBottom/);
    // Scaled by progress: an iPhone with no home indicator has a positive offset.
    expect(ios).toMatch(/height: Math\.max\(0, -height\.value \+ offset \* progress\.value\)/);
    // MUTATION: gated on the JS events — a busy JS thread holds the spacer at 0 as the keyboard rises.
    expect(ios).not.toMatch(/shown\.value|KeyboardEvents/);
    expect(ios).toMatch(/next !== "active"[\s\S]*?setSpacerEpoch\(epoch => epoch \+ 1\)/);
    expect(ios).toMatch(/\{children\}\s*<Animated\.View key=\{spacerEpoch\} style=\{spacer\} \/>/);
  });

  // MUTATION: the gate dropped on Android — the provider's height alone lifts the composer.
  it("on Android follows the provider's height only while the events say a keyboard is up", () => {
    const android = lift.slice(lift.indexOf("function AndroidLift"));
    expect(android).toMatch(/useReanimatedKeyboardAnimation\(\)/);
    expect(android).toMatch(
      /paddingBottom: shown\.value === 1 \? Math\.max\(0, -height\.value \+ offset\) : 0/,
    );
    expect(android).toMatch(/addListener\("keyboardDidHide"[\s\S]*?shown\.value = 0/);
    expect(lift).not.toMatch(/setTimeout|setInterval/);
  });

  it("cancels the composer's padding excess on both platforms, 0 for the search bar", () => {
    expect(chat).toMatch(
      /offset=\{\s*isSearchOpen \? 0 : -\(insets\.bottom \+ \(Platform\.OS === "android" \? 12 : 4\) - 16\)\s*\}/,
    );
  });

  // MUTATION: iOS's `keyboardHeight > 0 ? 16 : insets.bottom + 4` back — the row re-laid
  // itself out inside the lift's LayoutAnimation and the field animated apart from the
  // attach and mic/send buttons (iPhone).
  it("the composer's bottom padding never follows the keyboard", () => {
    const input = code(read("ui/ChatInput/ChatInput.tsx"));
    expect(input).toMatch(
      /const inputBottomPadding = insets\.bottom \+ \(Platform\.OS === "android" \? 12 : 4\);/,
    );
    const decl = input.slice(input.indexOf("const inputBottomPadding"));
    expect(decl.slice(0, decl.indexOf(";"))).not.toMatch(/keyboard/i);
  });
});

describe("useKeyboardHeight reads the same observer", () => {
  it("listens to keyboard-controller, never React Native's Keyboard", () => {
    expect(hook).toMatch(/from "react-native-keyboard-controller"/);
    expect(hook).not.toMatch(/Keyboard\.addListener/);
    // React Native's AppState only (the diagnostic line on return), never its Keyboard.
    expect(hook).not.toMatch(/import\s*\{[^}]*\bKeyboard\b[^}]*\}\s*from "react-native";/);
  });

  it("takes the show and the hide at their start and at their end", () => {
    // The library's Android resync emits only the did events.
    for (const name of [
      "keyboardWillShow",
      "keyboardDidShow",
      "keyboardWillHide",
      "keyboardDidHide",
    ]) {
      expect(hook).toContain(`KeyboardEvents.addListener("${name}"`);
    }
  });

  // MUTATION: the first state read from KeyboardController — iOS hides the keyboard of an app
  // that is left without `keyboardDidHide`, the library still says "visible", and a chat a
  // notification's tap mounted drew the gap (XR).
  it("starts at 0, never at the library's last word", () => {
    expect(hook).toMatch(/useState\(0\)/);
    expect(hook).not.toMatch(/useState\(\s*currentHeight/);
    // The library's word is read only on the app's return, never at mount.
    expect(hook).toMatch(
      /next !== "active"\) return;\s*setKeyboardHeight\(KeyboardController\.isVisible\(\)/,
    );
    expect((hook.match(/setKeyboardHeight\(\s*KeyboardController/g) ?? []).length).toBe(1);
  });

  it("has no timer", () => {
    expect(hook).not.toMatch(/setTimeout|setInterval/);
  });
});
