package expo.modules.anchatqr

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The APK's QR scanner view (the `direct` channel). The one view, `AnchatQr`,
 * previews the back camera and sends each QR code it reads as `onCode`.
 * It exists because expo-camera's scanner is ML Kit's, which is Google Play
 * Services: this one decodes with ZXing, on the phone, with nothing Google.
 */
class AnchatQrModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AnchatQr")

    View(AnchatQrView::class) {
      Events("onCode")

      OnViewDestroys { view ->
        view.release()
      }
    }
  }
}
