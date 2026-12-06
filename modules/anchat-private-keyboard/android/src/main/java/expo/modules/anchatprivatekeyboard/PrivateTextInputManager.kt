package expo.modules.anchatprivatekeyboard

import android.text.InputType
import android.view.ViewGroup
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.views.textinput.ReactEditText
import com.facebook.react.views.textinput.ReactTextInputManager

/**
 * React Native's text input manager, answering for the same component name
 * ("AndroidTextInput"), whose views are PrivateEditText. Every prop,
 * the Fabric state, measuring and events are the parent's.
 *
 * React Native is linked as a prebuilt AAR (com.facebook.react:react-android from
 * Maven), so a patch of ReactEditText.kt under node_modules would never be
 * compiled: subclassing is the way into the EditorInfo.
 */
class PrivateTextInputManager : ReactTextInputManager() {
  /**
   * The one way a field tells the native side it must never learn:
   * its nativeID, which React Native keeps as a view tag and nothing else reads.
   * The parent's body runs first (the tag and the find-view notification); the
   * property is routed here because the manager's property setters dispatch on
   * the instance, not on the declaring class.
   */
  override fun setNativeId(view: ReactEditText, nativeId: String?) {
    super.setNativeId(view, nativeId)
    (view as PrivateEditText).alwaysPrivate = nativeId == KeyboardPrivacy.ALWAYS_PRIVATE_NATIVE_ID
  }

  /**
   * The body of ReactTextInputManager.createViewInstance in react-native 0.86.3,
   * with PrivateEditText in place of ReactEditText. Held equal to upstream by
   * tests/specs/private-text-input.test.ts, which fails when an upgrade changes it.
   */
  override fun createViewInstance(context: ThemedReactContext): ReactEditText {
    val editText = PrivateEditText(context)
    val inputType = editText.inputType
    editText.inputType = inputType and (InputType.TYPE_TEXT_FLAG_MULTI_LINE.inv())
    editText.returnKeyType = "done"
    editText.layoutParams =
        ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        )
    return editText
  }
}
