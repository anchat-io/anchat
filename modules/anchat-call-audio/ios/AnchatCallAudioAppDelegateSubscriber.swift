import ExpoModulesCore
import UIKit

/**
 * Installs the call audio session as early as the app allows, so its observers
 * exist before PushKit delivers a call: a cold start from a VoIP push has no
 * JavaScript and no Expo module yet, and CallKit's activation of a call answered
 * from the lock screen must still find the session configured.
 *
 * `subscriberDidRegister` runs before any other app-delegate function; the
 * launch callback repeats it, which is harmless: `install()` is idempotent.
 */
public final class AnchatCallAudioAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func subscriberDidRegister() {
    CallAudioSession.shared.install()
  }

  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    CallAudioSession.shared.install()
    return true
  }
}
