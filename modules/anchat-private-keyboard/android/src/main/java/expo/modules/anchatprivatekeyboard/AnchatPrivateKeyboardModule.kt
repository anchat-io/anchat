package expo.modules.anchatprivatekeyboard

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The JS side of the Android keyboard privacy: the dictation and
 * the keyboard suggestions settings, which KeyboardPrivacy holds and reads at
 * every keyboard connection, and whether this process's text fields are
 * PrivateEditText.
 *
 * Synchronous functions: each is one SharedPreferences read or write, or a field.
 *
 * And the sensitive clipboard (SensitiveClipboard): a copied
 * message's text, marked sensitive, on the main thread.
 */
class AnchatPrivateKeyboardModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AnchatPrivateKeyboard")

    Function("isDictationAllowed") { KeyboardPrivacy.isDictationAllowed(context) }

    Function("setDictationAllowed") { allowed: Boolean ->
      KeyboardPrivacy.setDictationAllowed(context, allowed)
    }

    Function("areSuggestionsAllowed") { KeyboardPrivacy.areSuggestionsAllowed(context) }

    Function("setSuggestionsAllowed") { allowed: Boolean ->
      KeyboardPrivacy.setSuggestionsAllowed(context, allowed)
    }

    Function("privateInputCreated") { PrivateEditText.created }

    // expiresInMs is the iPhone's (UIPasteboard expirationDate): Android has no
    // expiry for a clip (only the recovery words are cleared, by the JS side).
    AsyncFunction("setSensitiveString") { text: String, expiresInMs: Double ->
      require(expiresInMs.isFinite() && expiresInMs > 0) {
        "setSensitiveString: expiresInMs must be a positive number, got $expiresInMs"
      }
      SensitiveClipboard.setSensitiveString(context, text)
    }.runOnQueue(Queues.MAIN)
  }
}
