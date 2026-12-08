/**
 * The "Keyboard suggestions" setting, and the iPhone dictation
 * card that opens Settings → General → Keyboard.
 *
 * One setting, OFF by default, for both platforms. Off is today's privacy (no
 * autocorrect, no suggestion bar, the keyboard asked to learn nothing). On gives
 * the keyboard back its suggestions and its learning, after a warning. Fields
 * that take a secret ignore it, and a third-party keyboard is refused on iPhone
 * whatever it says. This spec holds:
 *
 *   1. ONE SOURCE: the native module stores it (Android SharedPreferences, read
 *      before JavaScript loads; iPhone UserDefaults), JS reads and writes it only
 *      through that module's two functions, and the three layers name the same
 *      functions. The JS store is run against a fake native module.
 *   2. THE FIELD PROPS in both states, for the plain field, `noSuggestions`, and
 *      `alwaysPrivate` (every combination), and the Android hand-over of
 *      `alwaysPrivate` to the native flag.
 *   3. `alwaysPrivate` on every field that takes the recovery words (a scan, shown
 *      able to find a missing one), and on any field that asks for a password
 *      keyboard.
 *      An `alwaysPrivate` field never offers dictation either: Android hides the
 *      microphone for it whatever the dictation setting says, iPhone (no API)
 *      shows a one-line hint on every screen that renders such a field.
 *   4. THE WARNING: turning it on asks first and stores only on "Turn on".
 *   5. THE THIRD-PARTY REFUSAL: the AppDelegate method the plugin injects reads
 *      nothing, so it holds with the setting off and on (source pin).
 *   6. SETTINGS: the dictation card says the steps, then opens Settings through
 *      the public API; no private App-Prefs URL is used or listed (iOS 18+ no longer follows a Settings sub-path from an app).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import {
  ALWAYS_PRIVATE_NATIVE_ID,
  NO_DICTATION_HINT,
  NO_DICTATION_SENTENCE,
  privateInputTraits,
} from "@/ui/PrivateTextInput/privateInputTraits";
import {
  KEYBOARD_SETTINGS_PATH,
  KEYBOARD_SETTINGS_STEPS,
  openKeyboardSettings,
} from "@/features/settings/keyboardSettings";
import {
  requestSuggestionsChange,
  SUGGESTIONS_WARNING_MESSAGE,
  SUGGESTIONS_WARNING_TITLE,
} from "@/features/settings/keyboardSuggestions";
import { logger } from "@/infrastructure/logger";

const ROOT = path.join(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");
const MODULE_DIR = path.join(ROOT, "modules", "anchat-private-keyboard");
const KOTLIN = path.join(MODULE_DIR, "android/src/main/java/expo/modules/anchatprivatekeyboard");

const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require(path.join(ROOT, "plugins", "withPrivateKeyboard.js")) as {
  addKeyboardRefusal(contents: string): string;
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

// --- 1. one source -----------------------------------------------------------------

describe("the setting has one source", () => {
  // A fake native module, the way the tests/stubs ones stand in for the others.
  // The `mock` prefix lets babel-jest hoist the factory above the imports.
  const mockNative = {
    stored: false,
    reads: 0,
    writes: [] as boolean[],
    failWrites: false,
    ignoreWrites: false,
  };
  jest.mock(
    "anchat-private-keyboard",
    () => ({
      areSuggestionsAllowed: () => {
        mockNative.reads += 1;
        return mockNative.stored;
      },
      setSuggestionsAllowed: (allowed: boolean) => {
        if (mockNative.failWrites) throw new Error("SUGGESTIONS_SETTING_NOT_STORED");
        mockNative.writes.push(allowed);
        if (!mockNative.ignoreWrites) mockNative.stored = allowed;
      },
      isDictationAllowed: () => false,
      setDictationAllowed: () => {},
      privateInputCreated: () => true,
    }),
    { virtual: true },
  );

  type Store = typeof import("@/ui/PrivateTextInput/keyboardPrivacy");
  let store: Store;
  let storeLogger: typeof logger;
  beforeEach(() => {
    mockNative.stored = false;
    mockNative.reads = 0;
    mockNative.writes = [];
    mockNative.failWrites = false;
    mockNative.ignoreWrites = false;
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    store = require("@/ui/PrivateTextInput/keyboardPrivacy") as Store;
    // The reset gave the store its own logger: silence and watch that one.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    storeLogger = (require("@/infrastructure/logger") as { logger: typeof logger }).logger;
    jest.spyOn(storeLogger, "info").mockImplementation(() => {});
  });

  it("is OFF until the owner turns it on, and the value is the native one", () => {
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
    mockNative.stored = true; // another process wrote it (the native side is the source)
    // Stable between writes: one snapshot for useSyncExternalStore, one native read.
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
    expect(mockNative.reads).toBe(1);
  });

  it("a write goes to the native module first, re-reads it, and tells the listeners", () => {
    store.getKeyboardSuggestionsAllowed();
    store.setKeyboardSuggestionsAllowed(true);
    expect(mockNative.writes).toEqual([true]);
    expect(store.getKeyboardSuggestionsAllowed()).toBe(true);
    store.setKeyboardSuggestionsAllowed(false);
    expect(mockNative.writes).toEqual([true, false]);
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
    expect(storeLogger.info).toHaveBeenCalledWith("keyboard.suggestions_setting_changed", {
      allowed: true,
    });
  });

  it("a mounted field re-renders when the setting changes (the hook the shared input reads)", async () => {
    // The store was loaded after a module reset, so React is that copy too.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const React = require("react") as typeof import("react");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRoot } = require("react-dom/client") as {
      createRoot(container: unknown): { render(el: unknown): void; unmount(): void };
    };
    const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    const doc: Record<string, unknown> = {
      nodeType: 9,
      activeElement: null,
      body: null,
      addEventListener() {},
      removeEventListener() {},
    };
    doc.ownerDocument = doc;
    const root = createRoot({
      nodeType: 1,
      nodeName: "DIV",
      tagName: "DIV",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: [],
      ownerDocument: doc,
      addEventListener() {},
      removeEventListener() {},
    });
    const seen: boolean[] = [];
    function Probe(): null {
      seen.push(store.useKeyboardSuggestionsAllowed());
      return null;
    }
    await act(async () => root.render(React.createElement(Probe)));
    expect(seen.at(-1)).toBe(false);
    await act(async () => store.setKeyboardSuggestionsAllowed(true));
    expect(seen.at(-1)).toBe(true);
    await act(async () => store.setKeyboardSuggestionsAllowed(false));
    expect(seen.at(-1)).toBe(false);
    await act(async () => root.unmount());
  });

  it("after a write the value is whatever the native side holds, not what was asked", () => {
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
    mockNative.ignoreWrites = true; // a store that did not take the write
    store.setKeyboardSuggestionsAllowed(true);
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
  });

  it("a write the native side refuses throws and leaves the value as it was", () => {
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
    mockNative.failWrites = true;
    expect(() => store.setKeyboardSuggestionsAllowed(true)).toThrow(/NOT_STORED/);
    expect(store.getKeyboardSuggestionsAllowed()).toBe(false);
  });

  it("only keyboardPrivacy.ts reaches the native functions; nothing else stores the setting", () => {
    const readers = sourceFiles(SRC)
      .filter(f => /\b(areSuggestionsAllowed|setSuggestionsAllowed)\b/.test(read(f)))
      .map(f => path.relative(SRC, f));
    expect(readers).toEqual(["ui/PrivateTextInput/keyboardPrivacy.ts"]);
    // JS keeps no second copy in storage, and no file names the native keys.
    for (const file of sourceFiles(SRC)) {
      const source = read(file);
      expect([file, /suggestions_allowed|keyboard_privacy/.test(source)]).toEqual([file, false]);
    }
    // The store is read in the shared field and in the card, nowhere else.
    const consumers = sourceFiles(SRC)
      .filter(f => /KeyboardSuggestionsAllowed\b/.test(read(f)))
      .map(f => path.relative(SRC, f))
      .sort();
    expect(consumers).toEqual([
      "features/settings/components/KeyboardSuggestionsCard.tsx",
      "ui/PrivateTextInput/PrivateTextInput.tsx",
      "ui/PrivateTextInput/index.ts",
      "ui/PrivateTextInput/keyboardPrivacy.ts",
    ]);
    expect(read(SRC, "ui/PrivateTextInput/PrivateTextInput.tsx")).toContain(
      "useKeyboardSuggestionsAllowed()",
    );
  });

  it("the module API is the same two functions in TypeScript, Kotlin and Swift", () => {
    const ts_ = read(MODULE_DIR, "src/index.ts");
    const kotlin = read(KOTLIN, "AnchatPrivateKeyboardModule.kt");
    const swift = read(MODULE_DIR, "ios/AnchatPrivateKeyboardModule.swift");
    for (const name of ["areSuggestionsAllowed", "setSuggestionsAllowed"]) {
      expect([name, ts_.includes(`${name}(`)]).toEqual([name, true]);
      expect([name, kotlin.includes(`Function("${name}")`)]).toEqual([name, true]);
      expect([name, swift.includes(`Function("${name}")`)]).toEqual([name, true]);
    }
    expect(kotlin).toContain('Name("AnchatPrivateKeyboard")');
    expect(swift).toContain('Name("AnchatPrivateKeyboard")');
    const config = JSON.parse(read(MODULE_DIR, "expo-module.config.json")) as {
      platforms: string[];
      apple: { modules: string[] };
    };
    expect(config.platforms).toEqual(["android", "apple"]);
    expect(config.apple.modules).toEqual(["AnchatPrivateKeyboardModule"]);
  });

  it("the native stores default to OFF and are written before they return", () => {
    const privacy = read(KOTLIN, "KeyboardPrivacy.kt");
    // The same preferences file as dictation, a second key, read per connection.
    expect(privacy).toContain('private const val PREFS = "anchat.keyboard_privacy"');
    expect(privacy).toContain('private const val SUGGESTIONS_ALLOWED = "suggestions_allowed"');
    expect(privacy).toContain("getBoolean(SUGGESTIONS_ALLOWED, false)");
    expect(privacy).toMatch(/putBoolean\(SUGGESTIONS_ALLOWED, allowed\)\.commit\(\)/);
    const swift = read(MODULE_DIR, "ios/AnchatPrivateKeyboardModule.swift");
    expect(swift).toContain(
      "UserDefaults.standard.bool(forKey: AnchatPrivateKeyboardModule.suggestionsAllowedKey)",
    );
    expect(swift).toContain(
      "UserDefaults.standard.set(allowed, forKey: AnchatPrivateKeyboardModule.suggestionsAllowedKey)",
    );
  });
});

// --- 2. the field props, both states ------------------------------------------------

describe("the field props", () => {
  const OFF_TRAITS = {
    autoCorrect: false,
    spellCheck: false,
    autoComplete: "off",
    importantForAutofill: "no",
    textContentType: "none",
  };

  it("setting off: nothing suggests, on every kind of field", () => {
    for (const noSuggestions of [false, true]) {
      for (const alwaysPrivate of [false, true]) {
        expect(
          privateInputTraits({ suggestionsAllowed: false, noSuggestions, alwaysPrivate }),
        ).toMatchObject(OFF_TRAITS);
      }
    }
  });

  it("setting on: a plain field gets the keyboard's own autocorrect and spell check", () => {
    expect(
      privateInputTraits({ suggestionsAllowed: true, noSuggestions: false, alwaysPrivate: false }),
    ).toEqual({
      autoCorrect: undefined,
      spellCheck: undefined,
      autoComplete: "off",
      importantForAutofill: "no",
      textContentType: "none",
      nativeID: undefined,
    });
  });

  it("setting on: a field that wants no suggestions of its own still gets none", () => {
    expect(
      privateInputTraits({ suggestionsAllowed: true, noSuggestions: true, alwaysPrivate: false }),
    ).toMatchObject(OFF_TRAITS);
  });

  it("setting on: an alwaysPrivate field ignores it and says so to the native side", () => {
    for (const noSuggestions of [false, true]) {
      expect(
        privateInputTraits({ suggestionsAllowed: true, noSuggestions, alwaysPrivate: true }),
      ).toEqual({ ...OFF_TRAITS, nativeID: ALWAYS_PRIVATE_NATIVE_ID });
    }
  });

  it("no autofill in any state", () => {
    for (const suggestionsAllowed of [false, true]) {
      for (const noSuggestions of [false, true]) {
        for (const alwaysPrivate of [false, true]) {
          expect(
            privateInputTraits({ suggestionsAllowed, noSuggestions, alwaysPrivate }),
          ).toMatchObject({
            autoComplete: "off",
            importantForAutofill: "no",
            textContentType: "none",
          });
        }
      }
    }
  });

  it("only an alwaysPrivate field carries the nativeID, and a caller cannot pass one", () => {
    expect(ALWAYS_PRIVATE_NATIVE_ID).toBe("anchat.always-private");
    const traits = (alwaysPrivate: boolean) =>
      privateInputTraits({ suggestionsAllowed: false, noSuggestions: false, alwaysPrivate });
    expect(traits(false).nativeID).toBeUndefined();
    expect(traits(true).nativeID).toBe(ALWAYS_PRIVATE_NATIVE_ID);
    // The prop is forced like the others: not in the caller's props, set after them.
    expect(read(SRC, "ui/PrivateTextInput/privateInputTraits.ts")).toMatch(
      /ForcedTraitProp =[\s\S]*?"nativeID"/,
    );
    // Nothing else in the app uses nativeID, or it would be read as "always private".
    const users = sourceFiles(SRC)
      .filter(f => /\bnativeID\b/.test(read(f)))
      .map(f => path.relative(SRC, f))
      .sort();
    expect(users).toEqual(["ui/PrivateTextInput/privateInputTraits.ts"]);
  });

  it("the shared field passes the setting and the prop to the traits, and not to the TextInput", () => {
    const component = read(SRC, "ui/PrivateTextInput/PrivateTextInput.tsx");
    expect(component).toContain(
      "privateInputTraits({ noSuggestions, suggestionsAllowed, alwaysPrivate })",
    );
    // alwaysPrivate is destructured away from the props that are spread on.
    expect(component).toMatch(
      /\{ noSuggestions = false, alwaysPrivate = false, onFocus, \.\.\.props \}/,
    );
  });

  describe("Android: the native flag follows the setting and the field", () => {
    const privacy = read(KOTLIN, "KeyboardPrivacy.kt");
    const manager = read(KOTLIN, "PrivateTextInputManager.kt");
    const editText = read(KOTLIN, "PrivateEditText.kt");

    it("keeps IME_FLAG_NO_PERSONALIZED_LEARNING unless the setting is on and the field is not alwaysPrivate", () => {
      expect(privacy).toMatch(
        /fun apply\(context: Context, outAttrs: EditorInfo, alwaysPrivate: Boolean\) \{\s*\n\s*if \(alwaysPrivate \|\| !areSuggestionsAllowed\(context\)\) \{\s*\n\s*outAttrs\.imeOptions = outAttrs\.imeOptions or EditorInfo\.IME_FLAG_NO_PERSONALIZED_LEARNING\s*\n\s*\}/,
      );
    });

    it("the nativeID is the same string in Kotlin and in TypeScript", () => {
      expect(privacy).toContain(
        `const val ALWAYS_PRIVATE_NATIVE_ID = "${ALWAYS_PRIVATE_NATIVE_ID}"`,
      );
    });

    it("the manager hands the nativeID to the view, and the view hands it to every connection", () => {
      expect(manager).toMatch(
        /override fun setNativeId\(view: ReactEditText, nativeId: String\?\) \{\s*\n\s*super\.setNativeId\(view, nativeId\)\s*\n\s*\(view as PrivateEditText\)\.alwaysPrivate = nativeId == KeyboardPrivacy\.ALWAYS_PRIVATE_NATIVE_ID/,
      );
      expect(editText).toContain("var alwaysPrivate: Boolean = false");
      expect(editText).toMatch(
        /super\.onCreateInputConnection\(outAttrs\)\s*\n\s*KeyboardPrivacy\.apply\(context, outAttrs, alwaysPrivate\)/,
      );
    });

    it("React Native still routes nativeID through an overridable setNativeId", () => {
      const rn = path.join(
        ROOT,
        "node_modules/react-native/ReactAndroid/src/main/java/com/facebook/react/uimanager",
      );
      expect(read(rn, "BaseViewManager.java")).toMatch(
        /@ReactProp\(name = ViewProps\.NATIVE_ID\)\s*\n\s*public void setNativeId\(@NonNull T view, @Nullable String nativeId\)/,
      );
      expect(read(rn, "BaseViewManagerDelegate.kt")).toContain(
        "ViewProps.NATIVE_ID -> mViewManager.setNativeId(view, value as String?)",
      );
    });
  });
});

// --- 3. fields that take a secret ----------------------------------------------------

/** Every `<PrivateTextInput …>` / `<PrivateGestureTextInput …>` in a source, with its attribute names. */
function privateFields(source: string, fileName: string) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ where: string; attrs: Map<string, string | true> }> = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      /^Private(Gesture)?TextInput$/.test(node.tagName.getText(sf))
    ) {
      const attrs = new Map<string, string | true>();
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const init = attr.initializer;
        attrs.set(
          attr.name.getText(sf),
          init === undefined ? true : ts.isStringLiteral(init) ? init.text : init.getText(sf),
        );
      }
      out.push({
        where: `${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
        attrs,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Fields asking for a secret's keyboard that do not say alwaysPrivate. */
function secretFieldsMissingAlwaysPrivate(source: string, fileName: string): string[] {
  return privateFields(source, fileName)
    .filter(({ attrs }) => {
      const asksForSecretKeyboard =
        attrs.has("secureTextEntry") || attrs.get("keyboardType")?.toString().includes("password");
      return Boolean(asksForSecretKeyboard) && !attrs.has("alwaysPrivate");
    })
    .map(f => f.where);
}

describe("fields that take a secret stay private", () => {
  it("the scanners find a field, and a secret one without the prop", () => {
    expect(privateFields("const F = () => <PrivateTextInput a b='c' />;", "p.tsx")).toHaveLength(1);
    expect(
      secretFieldsMissingAlwaysPrivate(
        "const F = () => <PrivateTextInput secureTextEntry />;",
        "p.tsx",
      ),
    ).toHaveLength(1);
    expect(
      secretFieldsMissingAlwaysPrivate(
        'const F = () => <PrivateTextInput keyboardType="visible-password" />;',
        "p.tsx",
      ),
    ).toHaveLength(1);
    expect(
      secretFieldsMissingAlwaysPrivate(
        "const F = () => <PrivateTextInput secureTextEntry alwaysPrivate />;",
        "p.tsx",
      ),
    ).toEqual([]);
    expect(
      secretFieldsMissingAlwaysPrivate(
        "const F = () => <PrivateTextInput noSuggestions />;",
        "p.tsx",
      ),
    ).toEqual([]);
  });

  it("every field of the recovery words and the recovery phrase says alwaysPrivate", () => {
    for (const file of [
      "features/auth/components/WordInput.tsx",
      "features/auth/components/RestoreMnemonicStep.tsx",
      "features/deviceAdmission/components/RecoveryWordInputs.tsx",
    ]) {
      const fields = privateFields(read(SRC, file), file);
      expect([file, fields.length > 0]).toEqual([file, true]);
      for (const field of fields) {
        expect([field.where, field.attrs.has("alwaysPrivate")]).toEqual([field.where, true]);
      }
    }
  });

  it("no field in the app asks for a secret's keyboard without alwaysPrivate", () => {
    const findings = sourceFiles(SRC).flatMap(f =>
      secretFieldsMissingAlwaysPrivate(read(f), path.relative(SRC, f)),
    );
    expect(findings).toEqual([]);
  });
});

describe("an alwaysPrivate field never offers dictation", () => {
  const privacy = read(KOTLIN, "KeyboardPrivacy.kt");

  it("Android: the no-microphone options go on for an alwaysPrivate field, whatever dictation says", () => {
    expect(privacy).toMatch(
      /if \(alwaysPrivate \|\| !isDictationAllowed\(context\)\) \{\s*\n\s*val existing = outAttrs\.privateImeOptions[\s\S]*?NO_MICROPHONE/,
    );
    // The hand-over is the one the learning flag uses (the nativeID, the manager, the view).
    expect(read(KOTLIN, "PrivateEditText.kt")).toContain(
      "KeyboardPrivacy.apply(context, outAttrs, alwaysPrivate)",
    );
  });

  it("the hint is one line, and says to type the words", () => {
    expect(NO_DICTATION_HINT).toBe("Type the words: don't dictate them.");
    expect(NO_DICTATION_HINT).not.toContain("\n");
    const hint = read(SRC, "ui/PrivateTextInput/NoDictationHint.tsx");
    expect(hint).toContain("{NO_DICTATION_HINT}");
    // iPhone only: Android hides the microphone itself.
    expect(hint).toContain('Platform.OS !== "ios"');
    // The reason is written where the hint is, and in the traits.
    expect(hint).toMatch(/no public\s+\*?\s*UIKit API/);
    expect(read(SRC, "ui/PrivateTextInput/privateInputTraits.ts")).toMatch(
      /no public\s+\*\s+UIKit API that hides dictation per field/,
    );
  });

  it("a screen's own instruction line can carry the note at its end, on iPhone only", () => {
    const hint = read(SRC, "ui/PrivateTextInput/NoDictationHint.tsx");
    expect(NO_DICTATION_SENTENCE).toBe("Don't dictate them.");
    expect(hint).toMatch(
      /Platform\.OS === "ios" \? `\$\{line\} \$\{NO_DICTATION_SENTENCE\}` : line/,
    );
  });

  it("every screen that renders an alwaysPrivate field renders the hint", () => {
    const withAlwaysPrivate = sourceFiles(SRC).filter(f =>
      privateFields(read(f), f).some(field => field.attrs.has("alwaysPrivate")),
    );
    // The gauge can show what it rules out: the three recovery screens are found.
    expect(withAlwaysPrivate.map(f => path.relative(SRC, f)).sort()).toEqual([
      "features/auth/components/RestoreMnemonicStep.tsx",
      "features/auth/components/WordInput.tsx",
      "features/deviceAdmission/components/RecoveryWordInputs.tsx",
    ]);
    for (const file of withAlwaysPrivate) {
      const text = read(file);
      const carries = text.includes("<NoDictationHint />") || text.includes("withNoDictation(");
      expect([path.relative(SRC, file), carries]).toEqual([path.relative(SRC, file), true]);
    }
  });
});

// --- 4. the warning ------------------------------------------------------------------

describe("turning suggestions on warns first", () => {
  function run(next: boolean) {
    const calls: string[] = [];
    let buttons: Array<{ text: string; style?: string; onPress?: () => void }> = [];
    requestSuggestionsChange(next, {
      alert: (title, message, b) => {
        calls.push(`alert:${title}`);
        expect(message).toBe(SUGGESTIONS_WARNING_MESSAGE);
        buttons = b;
      },
      store: allowed => calls.push(`store:${allowed}`),
    });
    return { calls, buttons };
  }

  it("on: asks, stores nothing until Turn on is pressed, and Cancel stores nothing", () => {
    const { calls, buttons } = run(true);
    expect(calls).toEqual([`alert:${SUGGESTIONS_WARNING_TITLE}`]);
    expect(buttons.map(b => b.text)).toEqual(["Cancel", "Turn on"]);
    expect(buttons[0].style).toBe("cancel");
    expect(buttons[0].onPress).toBeUndefined();
    buttons[1].onPress?.();
    expect(calls).toEqual([`alert:${SUGGESTIONS_WARNING_TITLE}`, "store:true"]);
  });

  it("off: stored at once, no warning", () => {
    expect(run(false).calls).toEqual(["store:false"]);
  });

  it("the warning says the keyboard may learn, and that iPhone cannot prevent it separately", () => {
    expect(SUGGESTIONS_WARNING_MESSAGE).toMatch(/may learn words from what you type/);
    expect(SUGGESTIONS_WARNING_MESSAGE).toMatch(/On iPhone, AnChat cannot prevent that separately/);
  });

  it("the card stores only through the warning", () => {
    const card = read(SRC, "features/settings/components/KeyboardSuggestionsCard.tsx");
    expect(card).toContain("requestSuggestionsChange(next, { alert: showAlert, store })");
    expect(card).toContain("onToggle={onToggle}");
    // The one direct write is inside `store`, which only requestSuggestionsChange calls.
    expect(card.match(/setKeyboardSuggestionsAllowed\(next\)/g)).toHaveLength(1);
    expect(card).toContain("toggleValue={allowed}");
  });

  it("the card is on the Settings screen beside dictation", () => {
    const screen = read(SRC, "features/settings/screens/SettingsScreen.tsx");
    expect(screen.indexOf("<KeyboardSuggestionsCard />")).toBeGreaterThan(
      screen.indexOf("<KeyboardDictationCard />"),
    );
  });
});

// --- 5. the third-party refusal ------------------------------------------------------

describe("third-party keyboards stay refused on iPhone, on or off", () => {
  const APP_DELEGATE = `public class AppDelegate: ExpoAppDelegate {
  var window: UIWindow?
}

class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {
}
`;

  /** The injected method's body, comments dropped, whitespace removed. */
  function injectedBody(): string {
    const out = plugin.addKeyboardRefusal(APP_DELEGATE);
    const start = out.indexOf("shouldAllowExtensionPointIdentifier extensionPointIdentifier");
    const open = out.indexOf("-> Bool {", start) + "-> Bool ".length;
    let depth = 0;
    for (let i = open; i < out.length; i++) {
      if (out[i] === "{") depth++;
      if (out[i] === "}" && --depth === 0) {
        return out
          .slice(open + 1, i)
          .split("\n")
          .map(line => line.replace(/\/\/.*$/, ""))
          .join("")
          .replace(/\s+/g, "");
      }
    }
    throw new Error("unbalanced method");
  }

  it("the refusal is one unconditional return: it reads no setting", () => {
    expect(injectedBody()).toBe("returnextensionPointIdentifier!=.keyboard");
  });

  it("nothing else can bring a keyboard back: no setting, store or module mentions the extension point", () => {
    // Code, not the comments that explain where the refusal lives.
    const code = (source: string) =>
      source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const mentions = [
      ...sourceFiles(SRC).map(f => [path.relative(SRC, f), read(f)] as const),
      ["ios module", read(MODULE_DIR, "ios/AnchatPrivateKeyboardModule.swift")] as const,
      ["module index", read(MODULE_DIR, "src/index.ts")] as const,
    ]
      .filter(([, source]) => /ExtensionPoint/.test(code(source)))
      .map(([name]) => name);
    expect(mentions).toEqual([]);
  });

  it("the plugin that injects it is still in the active config", () => {
    expect(read(ROOT, "app.config.js")).toContain('"./plugins/withPrivateKeyboard"');
  });
});

// --- 6. the dictation card's Settings URL ------------------------------------------

describe("the dictation card says the steps and opens Settings", () => {
  it("the written path and the steps name the Keyboard page", () => {
    expect(KEYBOARD_SETTINGS_PATH).toBe("Settings → General → Keyboard");
    expect(KEYBOARD_SETTINGS_STEPS).toContain("General → Keyboard");
    expect(KEYBOARD_SETTINGS_STEPS).toContain("Enable Dictation");
  });

  it("no private App-Prefs URL: not used, not listed for canOpenURL", () => {
    // MUTATION: putting App-Prefs:General&path=Keyboard back lands on Settings →
    // Apps on iOS 18+ (seen on an iPhone 13) and risks App Review.
    const config = read(ROOT, "app.config.js");
    const list = /LSApplicationQueriesSchemes:\s*\[([^\]]*)\]/.exec(config);
    expect(list).not.toBeNull();
    expect(list?.[1]).not.toContain("App-Prefs");
    // The Tor Browser schemes next to it are untouched.
    expect(list?.[1]).toContain('"onionhttp"');
    expect(list?.[1]).toContain('"onionhttps"');
    // Its comment says why it went; the code names no such URL.
    const code = read(SRC, "features/settings/keyboardSettings.ts").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(code).not.toMatch(/App-Prefs/);
  });

  it("opens Settings through the public API, and a failure to open rejects", async () => {
    const linking = { openSettings: jest.fn().mockResolvedValue(undefined) };
    await openKeyboardSettings(linking);
    expect(linking.openSettings).toHaveBeenCalledTimes(1);
    const boom = new Error("openSettings failed");
    await expect(
      openKeyboardSettings({ openSettings: jest.fn().mockRejectedValue(boom) }),
    ).rejects.toBe(boom);
  });

  it("the card offers it on iPhone only, and says what happened when it cannot", () => {
    const card = read(SRC, "features/settings/components/KeyboardDictationCard.tsx");
    const system = card.slice(
      card.indexOf('control.by === "system"'),
      card.indexOf("return (", card.indexOf('control.by === "system"') + 40) + 1,
    );
    expect(system).toContain("rightComponent=");
    expect(system).toContain('accessibilityLabel="Open Settings"');
    expect(card).toContain("openKeyboardSettings(Linking)");
    expect(card).toContain("KEYBOARD_SETTINGS_STEPS");
    expect(card).toContain("KEYBOARD_SETTINGS_PATH");
    expect(card).toContain('logger.error("keyboard.settings_url_open_failed"');
    // The Android switch has no button.
    const android = card.slice(card.lastIndexOf("toggleValue={control.allowed}") - 400);
    expect(android).not.toContain("Open Settings");
  });
});
