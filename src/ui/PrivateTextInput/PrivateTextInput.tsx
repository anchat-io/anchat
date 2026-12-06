/**
 * PrivateTextInput — the one text field of the app. Every screen
 * renders this, never React Native's TextInput: the chat composer, captions,
 * edits, names, bios, search, wallet addresses and the recovery words.
 * tests/specs/private-text-input.test.ts fails on a TextInput anywhere else.
 *
 * Why: the keyboard's personal dictionary, history and cloud sync sit outside
 * AnChat's sandbox. A word it learned from a chat can be recovered by a
 * forensic extraction or from the vendor's sync even though our database holds
 * only ciphertext, which would undo end-to-end encryption at the input.
 *
 * ONE setting changes what follows: "Keyboard suggestions" (Settings, OFF by
 * default, stored by the native module, read here through
 * useKeyboardSuggestionsAllowed). Everything below describes it OFF. ON gives the
 * keyboard back its autocorrect, spell check and prediction (iOS), drops the
 * no-learning flag and the no-suggestions flag (Android), and the owner is
 * warned when turning it on that the keyboard may then learn from what is typed.
 * A field that must never learn (`alwaysPrivate`: the recovery words) ignores
 * the setting and stays as described below. Third-party keyboards stay refused
 * on iPhone in both states: it is not a choice (AppDelegate, below).
 *
 * What each platform allows, and what this does:
 *
 * ANDROID (native, modules/anchat-private-keyboard + plugins/withPrivateKeyboard.js)
 *  - Every field is a PrivateEditText, which adds IME_FLAG_NO_PERSONALIZED_LEARNING
 *    to the EditorInfo of every keyboard connection (unless the setting is on and
 *    the field is not `alwaysPrivate`; Gboard's incognito mode:
 *    no dictionary, history or personalisation from what is typed). React Native
 *    has no prop for it, and its prebuilt AAR cannot be patched, hence the
 *    native module. Not checkable from JS beforehand, so a focus on a build
 *    without it throws (assertPrivateInputOnFocus).
 *  - Unless dictation is allowed (Settings, OFF by default), and always for an
 *    `alwaysPrivate` field, the no-microphone private IME options AOSP LatinIME
 *    and Gboard honour.
 *  - No autofill: importantForAutofill "no", autoComplete "off".
 *
 * iOS (props; Apple documents no "do not learn" trait for a plain field)
 *  - autoCorrect={false}, spellCheck={false}: UITextAutocorrectionType.no and
 *    UITextSpellCheckingType.no. The system keyboard learns and suggests
 *    through autocorrection and predictive text (QuickType); with both off the
 *    field shows no QuickType bar. secureTextEntry is the only documented
 *    guarantee and masks the text.
 *  - textContentType "none": no AutoFill suggestions.
 *  - Third-party keyboards are refused app-wide, unconditionally (AppDelegate
 *    shouldAllowExtensionPointIdentifier → false for .keyboard,
 *    plugins/withPrivateKeyboard.js): another vendor's keyboard can send what is
 *    typed to its maker. With the setting ON the system keyboard may learn, and
 *    on iPhone AnChat cannot prevent that separately.
 *  - Not settable from React Native 0.81 (no prop): inlinePredictionType
 *    (iOS 17 inline predictions, part of predictive text, which autocorrection
 *    off suppresses — checked on device) and writingToolsBehavior (iOS 18
 *    Writing Tools, a selection action, not keyboard learning).
 *  - Dictation: no public UIKit API hides it for a field; the system settings
 *    decide (keyboardPrivacy.ts, and the Settings row says so). For an
 *    `alwaysPrivate` field nothing can be set either, so its screen renders
 *    NoDictationHint ("Type the words: don't dictate them.").
 *
 * Kept working: emoji (the keyboard's own panel is not a suggestion), paste,
 * the voice memo (a recorder, not the keyboard), Greek and RTL input (the
 * keyboard's language is untouched; only learning, autocorrect on iOS and
 * autofill are).
 */

import React, { forwardRef, useCallback } from "react";
import { TextInput, type TextInputProps } from "react-native";
import { assertPrivateInputOnFocus, useKeyboardSuggestionsAllowed } from "./keyboardPrivacy";
import { type ForcedTraitProp, privateInputTraits } from "./privateInputTraits";

/** The instance a ref to a PrivateTextInput holds (focus, blur, clear, …). */
export type PrivateTextInputRef = TextInput;

export type PrivateTextInputProps = Omit<TextInputProps, ForcedTraitProp> & {
  /**
   * No autocorrect, no suggestion strip, even when "Keyboard suggestions" is on:
   * usernames, codes, addresses, search.
   */
  noSuggestions?: boolean;
  /**
   * The field takes a secret (the recovery words): the keyboard must never learn
   * from it, so the "Keyboard suggestions" setting is ignored and it keeps
   * every protection that setting turns off.
   */
  alwaysPrivate?: boolean;
};

type FocusHandler = NonNullable<TextInputProps["onFocus"]>;

export const PrivateTextInput = forwardRef<PrivateTextInputRef, PrivateTextInputProps>(
  function PrivateTextInput(
    { noSuggestions = false, alwaysPrivate = false, onFocus, ...props },
    ref,
  ) {
    const suggestionsAllowed = useKeyboardSuggestionsAllowed();
    const handleFocus = useCallback<FocusHandler>(
      event => {
        assertPrivateInputOnFocus();
        onFocus?.(event);
      },
      [onFocus],
    );
    return (
      <TextInput
        {...props}
        ref={ref}
        onFocus={handleFocus}
        {...privateInputTraits({ noSuggestions, suggestionsAllowed, alwaysPrivate })}
      />
    );
  },
);
