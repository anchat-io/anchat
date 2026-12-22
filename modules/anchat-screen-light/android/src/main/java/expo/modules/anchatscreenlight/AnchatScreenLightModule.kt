package expo.modules.anchatscreenlight

import android.app.Activity
import android.view.WindowManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The screen at full brightness while a friend code is on show: a dim screen makes the code hard
 * for another phone's camera to read. Set on the activity's own window
 * (`WindowManager.LayoutParams.screenBrightness`), never the system setting: the system's level
 * comes back by itself when the app is left or killed. `restore` hands the window back to the
 * system level (src/shared/hooks/screenLight.ts).
 *
 * The window is also handed back here, without the JS side, when the activity goes to the
 * background and when the module is torn down (a reload): a busy or reloading JS thread never
 * leaves the app's window at full brightness.
 */
class AnchatScreenLightModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AnchatScreenLight")

    AsyncFunction("raise") {
      val activity = appContext.currentActivity ?: throw Exceptions.MissingActivity()
      setLevel(activity, WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_FULL)
    }

    AsyncFunction("restore") {
      val activity = appContext.currentActivity ?: throw Exceptions.MissingActivity()
      setLevel(activity, WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE)
    }

    OnActivityEntersBackground {
      appContext.currentActivity?.let { setLevel(it, WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE) }
    }

    OnDestroy {
      appContext.currentActivity?.let { setLevel(it, WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE) }
    }
  }

  private fun setLevel(activity: Activity, level: Float) {
    activity.runOnUiThread {
      val window = activity.window
      val params = window.attributes
      if (params.screenBrightness == level) return@runOnUiThread
      params.screenBrightness = level
      window.attributes = params
    }
  }
}
