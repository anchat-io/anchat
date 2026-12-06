package expo.modules.anchatprivatekeyboard

import android.content.Context
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import com.facebook.react.views.textinput.ReactEditText

/**
 * React Native's EditText, with the keyboard privacy of KeyboardPrivacy added to
 * the EditorInfo of EVERY keyboard connection. A field that must
 * never learn (the recovery words) says so through its nativeID
 * (PrivateTextInputManager.setNativeId) and keeps the no-learning flag whatever
 * the user chose for the rest.
 *
 * onCreateInputConnection is the one place the EditorInfo is built, on every
 * connection: a focus, a restartInput, the window regaining focus. Setting the
 * flag on the view instead would not hold: ReactEditText.updateImeOptions
 * REPLACES imeOptions whenever returnKeyType or disableFullscreenUI is set (the
 * manager sets returnKeyType at creation), and React Native has no prop for
 * imeOptions flags or privateImeOptions.
 */
class PrivateEditText(context: Context) : ReactEditText(context) {
  /** Set by PrivateTextInputManager from the field's nativeID; read at each connection. */
  @Volatile var alwaysPrivate: Boolean = false

  init {
    created = true
  }

  override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
    val connection = super.onCreateInputConnection(outAttrs)
    KeyboardPrivacy.apply(context, outAttrs, alwaysPrivate)
    return connection
  }

  companion object {
    /**
     * Whether this process has made one. Every AndroidTextInput is made by ONE
     * view manager (the first package that answers for the name, cached), so one
     * PrivateEditText means they all are, and none by the time a field is
     * focused means the manager that made it is React Native's own: the build
     * lacks the MainApplication registration (plugins/withPrivateKeyboard.js).
     */
    @Volatile
    var created: Boolean = false
      private set
  }
}
