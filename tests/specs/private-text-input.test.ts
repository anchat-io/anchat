/**
 * The keyboard learns nothing from what is typed in AnChat.
 *
 * The keyboard's personal dictionary, history and cloud sync live outside our
 * sandbox, so a word learned from a chat survives where our ciphertext does
 * not. One shared field (src/ui/PrivateTextInput) carries the settings that
 * stop it, and this spec holds that it stays the only one, and that the native
 * pieces it depends on stay wired:
 *
 *   1. SCANNED: no `TextInput` outside src/ui/PrivateTextInput — not imported
 *      under any name from any module (react-native, gesture-handler), not read
 *      as a member (`RN.TextInput`), not rendered as `<TextInput>`. The scanner
 *      is run on planted sources first, so a scan that finds nothing has been
 *      shown able to find something.
 *   2. The traits: what every field is given with the setting off, applied
 *      after the caller's props so nothing a caller spreads can undo them (the
 *      setting's other state: keyboard-suggestions-setting.test.ts).
 *   3. The config plugin's two edits (iOS third-party keyboards refused,
 *      Android package first), on the Expo SDK 54 template shapes.
 *   4. The Android manager mirrors React Native's createViewInstance: an RN
 *      upgrade that changes it fails here instead of shipping a field built
 *      differently from React Native's own.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { privateInputTraits } from "@/ui/PrivateTextInput/privateInputTraits";

const ROOT = path.join(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");
const SHARED_DIR = path.join(SRC, "ui", "PrivateTextInput") + path.sep;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require(path.join(ROOT, "plugins", "withPrivateKeyboard.js")) as {
  addKeyboardRefusal(contents: string): string;
  addPrivateTextInputPackage(contents: string): string;
};

/** Every place a source names React Native's text field. */
function rawTextInputs(source: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const where = (node: ts.Node) =>
    `${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "TextInput") {
      out.push(`${where(node)} imports TextInput`);
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "TextInput") {
      out.push(`${where(node)} reads .TextInput`);
    }
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(sf) === "TextInput"
    ) {
      out.push(`${where(node)} renders <TextInput>`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe("one text field", () => {
  it("the scanner finds every way of naming the raw field", () => {
    const planted: Array<[string, number]> = [
      ['import { TextInput } from "react-native";', 1],
      ['import { View, TextInput as Field } from "react-native";', 1],
      ['import { TextInput } from "react-native-gesture-handler";', 1],
      ['import { type TextInput } from "react-native";', 1],
      ['import * as RN from "react-native";\nconst F = RN.TextInput;', 1],
      ["const F = () => <TextInput />;", 1],
      ["const F = () => <TextInput value='x'></TextInput>;", 1],
      [
        'import { PrivateTextInput } from "@/ui/PrivateTextInput";\nconst F = () => <PrivateTextInput />;',
        0,
      ],
      ["const styles = { sheetTextInput: {} };", 0],
    ];
    for (const [source, expected] of planted) {
      expect([source, rawTextInputs(source, "planted.tsx").length]).toEqual([source, expected]);
    }
  });

  it("the shared input is the only file that touches React Native's TextInput", () => {
    const files = sourceFiles(SRC);
    const shared = files.filter(f => f.startsWith(SHARED_DIR));
    // The gauge can show what it rules out: the shared input itself is found.
    expect(
      shared.flatMap(f => rawTextInputs(fs.readFileSync(f, "utf8"), path.relative(SRC, f))),
    ).not.toEqual([]);
    // Only a file that spells the name can name it; the rest are not parsed.
    const findings = files
      .filter(f => !f.startsWith(SHARED_DIR))
      .map(f => [f, fs.readFileSync(f, "utf8")] as const)
      .filter(([, source]) => source.includes("TextInput"))
      .flatMap(([f, source]) => rawTextInputs(source, path.relative(SRC, f)));
    expect(findings).toEqual([]);
  });

  it("the composer, the editors, search and the recovery words use it", () => {
    for (const file of [
      "ui/ChatInput/ChatInput.tsx",
      "ui/ChatInput/ExpandedComposer.tsx",
      "ui/FloatingSearchBar/FloatingSearchBar.tsx",
      "features/deviceAdmission/components/RecoveryWordInputs.tsx",
      "features/auth/components/NameForm.tsx",
    ]) {
      expect([file, fs.readFileSync(path.join(SRC, file), "utf8")]).toEqual([
        file,
        expect.stringMatching(/<(PrivateTextInput|ComposerTextInput)\b/),
      ]);
    }
  });
});

describe("the traits", () => {
  // The "Keyboard suggestions" setting is OFF by default; its ON
  // state and the fields that ignore it are held in keyboard-suggestions-setting.
  const off = { suggestionsAllowed: false, alwaysPrivate: false };

  it("setting off: autocorrection and spell check off on every field, no autofill", () => {
    for (const noSuggestions of [false, true]) {
      expect(privateInputTraits({ ...off, noSuggestions })).toEqual({
        autoCorrect: false,
        spellCheck: false,
        autoComplete: "off",
        importantForAutofill: "no",
        textContentType: "none",
        nativeID: undefined,
      });
    }
  });

  it("the traits are applied after the caller's props", () => {
    const component = fs.readFileSync(path.join(SHARED_DIR, "PrivateTextInput.tsx"), "utf8");
    const props = component.indexOf("{...props}");
    const traits = component.indexOf("{...privateInputTraits(");
    expect(props).toBeGreaterThan(-1);
    expect(traits).toBeGreaterThan(props);
  });
});

// The Expo SDK 54 templates, reduced to the lines the plugin anchors on.
const APP_DELEGATE = `import Expo
import React

@UIApplicationMain
public class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?

  public override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
}
`;
const MAIN_APPLICATION = `class MainApplication : Application(), ReactApplication {
  override val reactNativeHost: ReactNativeHost = ReactNativeHostWrapper(
      this,
      object : DefaultReactNativeHost(this) {
        override fun getPackages(): List<ReactPackage> =
            PackageList(this).packages.apply {
              // add(MyReactNativePackage())
            }
      }
  )
}
`;

describe("plugins/withPrivateKeyboard.js", () => {
  it("iOS: the keyboard refusal goes inside AppDelegate, once", () => {
    const out = plugin.addKeyboardRefusal(APP_DELEGATE);
    const method = out.indexOf("shouldAllowExtensionPointIdentifier extensionPointIdentifier");
    expect(method).toBeGreaterThan(out.indexOf("class AppDelegate: ExpoAppDelegate"));
    expect(method).toBeLessThan(out.indexOf("class ReactNativeDelegate"));
    expect(out).toContain("return extensionPointIdentifier != .keyboard");
    // Before the class's closing brace: nothing but that brace and blank lines
    // between the method and the next class.
    const between = out.slice(
      out.indexOf("!= .keyboard"),
      out.indexOf("class ReactNativeDelegate"),
    );
    expect(between.replace(/\s/g, "")).toBe("!=.keyboard}}");
    expect(plugin.addKeyboardRefusal(out)).toBe(out);
  });

  it("iOS: a template without its anchors fails the prebuild", () => {
    expect(() => plugin.addKeyboardRefusal("public class AppDelegate: NSObject {}")).toThrow(
      /anchor not found/,
    );
  });

  it("Android: the private text input package is first, once", () => {
    const out = plugin.addPrivateTextInputPackage(MAIN_APPLICATION);
    const apply = out.indexOf("PackageList(this).packages.apply {");
    const add = out.indexOf("add(0, expo.modules.anchatprivatekeyboard.PrivateTextInputPackage())");
    expect(add).toBeGreaterThan(apply);
    expect(out.slice(apply, add)).not.toContain("add(");
    expect(plugin.addPrivateTextInputPackage(out)).toBe(out);
    expect(() => plugin.addPrivateTextInputPackage("class MainApplication {}")).toThrow(
      /anchor not found/,
    );
  });

  it("is registered in the active config", () => {
    expect(fs.readFileSync(path.join(ROOT, "app.config.js"), "utf8")).toContain(
      '"./plugins/withPrivateKeyboard"',
    );
  });
});

describe("the Android native input", () => {
  const RN_TEXTINPUT = path.join(
    ROOT,
    "node_modules/react-native/ReactAndroid/src/main/java/com/facebook/react/views/textinput",
  );
  const MODULE = path.join(
    ROOT,
    "modules/anchat-private-keyboard/android/src/main/java/expo/modules/anchatprivatekeyboard",
  );

  /** The body of `fun createViewInstance(context: ThemedReactContext)`, comments and whitespace dropped. */
  function createViewInstanceBody(kotlin: string): string {
    const start = kotlin.indexOf("fun createViewInstance(context: ThemedReactContext)");
    expect(start).toBeGreaterThan(-1);
    const open = kotlin.indexOf("{", start);
    let depth = 0;
    for (let i = open; i < kotlin.length; i++) {
      if (kotlin[i] === "{") depth++;
      if (kotlin[i] === "}" && --depth === 0) {
        return kotlin
          .slice(open + 1, i)
          .split("\n")
          .map(line => line.replace(/\/\/.*$/, ""))
          .join("")
          .replace(/\s+/g, "");
      }
    }
    throw new Error("unbalanced createViewInstance");
  }

  it("builds its view exactly as React Native does, with PrivateEditText", () => {
    const upstream = createViewInstanceBody(
      fs.readFileSync(path.join(RN_TEXTINPUT, "ReactTextInputManager.kt"), "utf8"),
    );
    const ours = createViewInstanceBody(
      fs.readFileSync(path.join(MODULE, "PrivateTextInputManager.kt"), "utf8"),
    );
    expect(ours).toContain("PrivateEditText(context)");
    expect(ours.replace("PrivateEditText(context)", "ReactEditText(context)")).toBe(upstream);
  });

  it("can subclass what it subclasses, and the reason for doing so still holds", () => {
    const manager = fs.readFileSync(path.join(RN_TEXTINPUT, "ReactTextInputManager.kt"), "utf8");
    const editText = fs.readFileSync(path.join(RN_TEXTINPUT, "ReactEditText.kt"), "utf8");
    expect(manager).toContain("public open class ReactTextInputManager public constructor()");
    expect(editText).toContain(
      "public open class ReactEditText public constructor(context: Context)",
    );
    expect(editText).toContain("override fun onCreateInputConnection(outAttrs: EditorInfo)");
    // updateImeOptions REPLACES imeOptions, so a flag set on the view would not survive.
    expect(editText).toMatch(/private fun updateImeOptions\(\)[\s\S]*?\n {4}imeOptions =/);
  });

  it("asks every keyboard connection not to learn (unless suggestions are on), and hides the microphone unless allowed", () => {
    const privacy = fs.readFileSync(path.join(MODULE, "KeyboardPrivacy.kt"), "utf8");
    expect(privacy).toContain(
      "outAttrs.imeOptions = outAttrs.imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING",
    );
    expect(privacy).toContain("getBoolean(DICTATION_ALLOWED, false)");
    for (const option of [
      '"nm"',
      '"com.google.android.inputmethod.latin.noMicrophoneKey"',
      '"com.android.inputmethod.latin.noMicrophoneKey"',
    ]) {
      expect(privacy).toContain(option);
    }
    const editText = fs.readFileSync(path.join(MODULE, "PrivateEditText.kt"), "utf8");
    expect(editText).toMatch(
      /super\.onCreateInputConnection\(outAttrs\)\s*\n\s*KeyboardPrivacy\.apply\(context, outAttrs, alwaysPrivate\)/,
    );
  });
});
