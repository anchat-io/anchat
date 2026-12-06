package expo.modules.anchatprivatekeyboard

import android.content.Context
import android.view.inputmethod.EditorInfo
import expo.modules.kotlin.exception.CodedException

/**
 * What every AnChat text field asks of the keyboard,
 * applied to the EditorInfo a field hands the keyboard each time the keyboard
 * connects to it.
 *
 * The keyboard's personal dictionary, its history and its cloud sync live outside
 * AnChat's sandbox: a word the keyboard learned from a chat can be read back by a
 * forensic extraction or from the vendor's sync even though our database holds
 * only ciphertext. So:
 *
 *  - IME_FLAG_NO_PERSONALIZED_LEARNING on every field, unless the owner turned
 *    "Keyboard suggestions" on (Settings, OFF by default) AND the
 *    field is not one that must never learn (`alwaysPrivate`: the recovery
 *    words). It is the flag Gboard shows as its incognito mode: the keyboard must
 *    not update its dictionary, its typing history or anything it personalises
 *    from what is typed here. It does not take suggestions away (Gboard still
 *    suggests from its built-in dictionary); whether a field shows the strip is
 *    decided in JS from the same setting (TYPE_TEXT_FLAG_NO_SUGGESTIONS).
 *  - Unless the owner allowed dictation (Settings, OFF by default), and always
 *    on an `alwaysPrivate` field whatever the owner allowed
 *    (a dictated recovery word would leave the phone): the private IME options
 *    that hide the keyboard's microphone key, because dictated speech can be sent
 *    to the keyboard vendor's servers.
 *
 * The dictation choice and the suggestions choice are held HERE, in this app's
 * SharedPreferences, and nowhere else: the reader is this code, at the moment a
 * keyboard connects, which can be before any JavaScript has run. A copy kept in
 * JS storage and pushed to native at boot would be a second representation with
 * a window in which they differ.
 */
internal object KeyboardPrivacy {
  private const val PREFS = "anchat.keyboard_privacy"
  private const val DICTATION_ALLOWED = "dictation_allowed"
  private const val SUGGESTIONS_ALLOWED = "suggestions_allowed"

  /**
   * The nativeID a field carries when it must never learn, whatever the setting.
   * React Native's TextInput admits no custom prop (its native component is a
   * static view config), but nativeID is a base view prop that reaches the view
   * manager, and no field of ours uses it for anything else. JS names the same
   * string in src/ui/PrivateTextInput/privateInputTraits.ts; a spec holds the two
   * equal.
   */
  const val ALWAYS_PRIVATE_NATIVE_ID = "anchat.always-private"

  /**
   * The private IME options that hide the microphone key. AOSP LatinIME
   * (InputAttributes.hasNoMicrophoneKeyOption) honours two: the deprecated bare
   * "nm", and "noMicrophoneKey" prefixed with the keyboard's OWN package name.
   * So the prefixed form is named once per keyboard we know of: Gboard
   * (com.google.android.inputmethod.latin) and the AOSP keyboard GrapheneOS
   * ships (com.android.inputmethod.latin). privateImeOptions is one
   * comma-separated list (StringUtils.containsInCommaSplittableText).
   */
  private val NO_MICROPHONE =
      listOf(
          "nm",
          "com.google.android.inputmethod.latin.noMicrophoneKey",
          "com.android.inputmethod.latin.noMicrophoneKey",
      )

  fun isDictationAllowed(context: Context): Boolean =
      prefs(context).getBoolean(DICTATION_ALLOWED, false)

  /** Written synchronously: a choice the next keyboard connection may not see is not stored. */
  fun setDictationAllowed(context: Context, allowed: Boolean) {
    if (!prefs(context).edit().putBoolean(DICTATION_ALLOWED, allowed).commit()) {
      throw KeyboardPrivacyException(
          "DICTATION_SETTING_NOT_STORED", "the dictation setting could not be written")
    }
  }

  /** Whether the owner let the keyboard learn and suggest. False until the owner allows it. */
  fun areSuggestionsAllowed(context: Context): Boolean =
      prefs(context).getBoolean(SUGGESTIONS_ALLOWED, false)

  /** Written synchronously: a choice the next keyboard connection may not see is not stored. */
  fun setSuggestionsAllowed(context: Context, allowed: Boolean) {
    if (!prefs(context).edit().putBoolean(SUGGESTIONS_ALLOWED, allowed).commit()) {
      throw KeyboardPrivacyException(
          "SUGGESTIONS_SETTING_NOT_STORED", "the keyboard suggestions setting could not be written")
    }
  }

  fun apply(context: Context, outAttrs: EditorInfo, alwaysPrivate: Boolean) {
    if (alwaysPrivate || !areSuggestionsAllowed(context)) {
      outAttrs.imeOptions = outAttrs.imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
    }
    if (alwaysPrivate || !isDictationAllowed(context)) {
      val existing = outAttrs.privateImeOptions?.takeIf { it.isNotEmpty() }
      outAttrs.privateImeOptions = (listOfNotNull(existing) + NO_MICROPHONE).joinToString(",")
    }
  }

  private fun prefs(context: Context) =
      context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

class KeyboardPrivacyException(code: String, message: String) : CodedException(code, message, null)
