import ExpoModulesCore
import UIKit

// The screen at full brightness while a friend code is on show: a dim screen
// makes the code hard for another phone's camera to read. iOS has one
// brightness for the whole device (`UIScreen.brightness`), so the level the
// person set is remembered at the first raise and put back by `restore`, which
// the JS side calls when the code leaves the screen, when the app goes inactive
// or to the background, and when the person has not touched the screen for a
// while (src/shared/hooks/screenLight.ts). A raise while raised keeps the
// remembered level.
//
// The level is also put back here, without the JS side, the moment the app
// resigns active or enters the background, and when the module is torn down (a
// reload): a busy or reloading JS thread never leaves the phone at full
// brightness. Only a process killed while raised cannot put it back.
public final class AnchatScreenLightModule: Module {
  private var before: CGFloat?
  private var resignObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("AnchatScreenLight")

    OnCreate {
      self.resignObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.willResignActiveNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.putBack()
      }
    }

    OnAppEntersBackground {
      DispatchQueue.main.async { self.putBack() }
    }

    OnDestroy {
      if let observer = self.resignObserver {
        NotificationCenter.default.removeObserver(observer)
      }
      self.resignObserver = nil
      DispatchQueue.main.async { self.putBack() }
    }

    AsyncFunction("raise") {
      if self.before == nil { self.before = UIScreen.main.brightness }
      UIScreen.main.brightness = 1.0
    }.runOnQueue(.main)

    AsyncFunction("restore") {
      self.putBack()
    }.runOnQueue(.main)
  }

  /** On the main queue: the remembered level, put back once. */
  private func putBack() {
    guard let level = before else { return }
    before = nil
    UIScreen.main.brightness = level
  }
}
