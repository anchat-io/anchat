package expo.modules.anchatprivatekeyboard

import com.facebook.react.ReactPackage
import com.facebook.react.ViewManagerOnDemandReactPackage
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.views.textinput.ReactTextInputManager

/**
 * Answers for "AndroidTextInput" with PrivateTextInputManager.
 *
 * The bridgeless ReactInstance resolves a view manager by asking each
 * ViewManagerOnDemandReactPackage in order and keeping the first answer, and
 * MainReactPackage (React Native's own TextInput) is first in PackageList. So
 * this package is added at index 0 of MainApplication's package list by
 * plugins/withPrivateKeyboard.js; anywhere later it is never asked.
 */
class PrivateTextInputPackage : ReactPackage, ViewManagerOnDemandReactPackage {
  override fun getViewManagerNames(reactContext: ReactApplicationContext): Collection<String> =
      listOf(ReactTextInputManager.REACT_CLASS)

  override fun createViewManager(
      reactContext: ReactApplicationContext,
      viewManagerName: String
  ): ViewManager<in Nothing, in Nothing>? =
      if (viewManagerName == ReactTextInputManager.REACT_CLASS) PrivateTextInputManager() else null

  override fun createViewManagers(
      reactContext: ReactApplicationContext
  ): List<ViewManager<in Nothing, in Nothing>> = listOf(PrivateTextInputManager())
}
