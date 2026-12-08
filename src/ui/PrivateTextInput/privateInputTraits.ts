/**
 * The keyboard settings every AnChat text field takes,
 * as props. Pure: no React Native import, so the spec can read it directly.
 *
 * Two inputs decide them: the app-wide "Keyboard suggestions" setting (OFF by
 * default) and the field itself. A field that must never learn (`alwaysPrivate`:
 * the recovery words) takes the OFF traits whatever the setting says. A field
 * that wants no suggestions of its own (`noSuggestions`: usernames, codes,
 * addresses, search) takes them off even when the setting is on.
 *
 * Forced, never the caller's (they are left out of PrivateTextInputProps):
 *
 *  - autoCorrect / spellCheck. OFF (the setting off, `alwaysPrivate` or
 *    `noSuggestions`): false. On iOS Apple documents no "do not learn" trait for
 *    a plain field; the system keyboard learns and suggests through
 *    autocorrection and predictive text (QuickType), and
 *    UITextAutocorrectionType.no / UITextSpellCheckingType.no turn both off for
 *    the field. The only documented guarantee is secureTextEntry, which masks the
 *    text, so it is not usable for a message. On Android false is
 *    TYPE_TEXT_FLAG_NO_SUGGESTIONS: no suggestion strip (learning is stopped
 *    natively on top of it, by IME_FLAG_NO_PERSONALIZED_LEARNING, unless the
 *    setting is on and the field is not `alwaysPrivate`:
 *    modules/anchat-private-keyboard). ON: undefined, the keyboard's own default
 *    on both platforms.
 *  - No autofill: autoComplete "off", importantForAutofill "no" (Android's
 *    autofill service never sees the field, so it neither offers nor saves what
 *    is typed), textContentType "none" (iOS offers no AutoFill for it).
 *  - Dictation: an `alwaysPrivate` field never offers it, whatever the dictation
 *    setting says. Android: the same nativeID hand-over makes the native side
 *    hide the keyboard's microphone for that field. iPhone: there is no public
 *    UIKit API that hides dictation per field, so nothing can be set; the field's
 *    screen shows NO_DICTATION_HINT instead (NoDictationHint).
 *  - nativeID: how an `alwaysPrivate` field tells the Android view manager that
 *    it keeps the no-learning flag whatever the setting says. React Native's
 *    TextInput admits no custom prop (static view config); nativeID is a base
 *    prop that reaches the manager and nothing in the app uses it otherwise.
 */

/** The props PrivateTextInput sets itself; a caller cannot pass them. */
export type ForcedTraitProp =
  | "autoCorrect"
  | "spellCheck"
  | "autoComplete"
  | "importantForAutofill"
  | "textContentType"
  | "nativeID";

/**
 * The nativeID of a field that must never learn. The same string is
 * KeyboardPrivacy.ALWAYS_PRIVATE_NATIVE_ID in the Android module; a spec holds
 * the two equal.
 */
export const ALWAYS_PRIVATE_NATIVE_ID = "anchat.always-private";

/** Shown under an `alwaysPrivate` field on iPhone, where dictation cannot be hidden per field. */
export const NO_DICTATION_HINT = "Type the words: don't dictate them.";
/** The same note as the end of a screen's own instruction line. */
export const NO_DICTATION_SENTENCE = "Don't dictate them.";

export interface PrivateInputTraits {
  /** Undefined = the keyboard's own default (the setting is on). */
  autoCorrect: false | undefined;
  spellCheck: false | undefined;
  autoComplete: "off";
  importantForAutofill: "no";
  textContentType: "none";
  nativeID: typeof ALWAYS_PRIVATE_NATIVE_ID | undefined;
}

export interface PrivateInputChoices {
  /** The field wants no suggestions of its own, the setting notwithstanding. */
  noSuggestions: boolean;
  /** The app-wide "Keyboard suggestions" setting. */
  suggestionsAllowed: boolean;
  /** The field must never learn: the setting is ignored. */
  alwaysPrivate: boolean;
}

export function privateInputTraits({
  noSuggestions,
  suggestionsAllowed,
  alwaysPrivate,
}: PrivateInputChoices): PrivateInputTraits {
  const suggests = suggestionsAllowed && !alwaysPrivate && !noSuggestions;
  return {
    autoCorrect: suggests ? undefined : false,
    spellCheck: suggests ? undefined : false,
    autoComplete: "off",
    importantForAutofill: "no",
    textContentType: "none",
    nativeID: alwaysPrivate ? ALWAYS_PRIVATE_NATIVE_ID : undefined,
  };
}
