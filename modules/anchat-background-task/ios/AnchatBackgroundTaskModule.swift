import ExpoModulesCore
import UIKit

/**
 * AnchatBackgroundTaskModule — asks iOS for time to finish work already on its
 * way when the app leaves the screen.
 *
 * Without it, iOS suspends the app a few seconds after it goes to the
 * background, wherever its JavaScript happens to be. Seen on a phone: an
 * admin added a member and put the phone down; the outbox had sealed and sent
 * the group's key and was suspended before the room's, and the newcomer could
 * not read the room until that phone was opened again.
 *
 * `begin` returns an id; `end` releases it. iOS grants roughly half a minute.
 * When that runs out, the expiration handler ends the task HERE, natively —
 * waiting for JavaScript to do it could miss the deadline, and a task still
 * open at its deadline gets the app killed rather than suspended. The `onExpire`
 * event is only a report.
 */
public final class AnchatBackgroundTaskModule: Module {
  private var tasks: [String: UIBackgroundTaskIdentifier] = [:]
  private let lock = NSLock()

  public func definition() -> ModuleDefinition {
    Name("AnchatBackgroundTask")

    Events("onExpire")

    AsyncFunction("begin") { (name: String, promise: Promise) in
      DispatchQueue.main.async {
        let id = UUID().uuidString
        var taskId: UIBackgroundTaskIdentifier = .invalid
        taskId = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
          // Time is up: end it now, or iOS kills the app.
          guard let self = self else {
            // The module is gone (a JavaScript reload): nobody else will end
            // it, so end it here, by the id this handler captured.
            if taskId != .invalid { UIApplication.shared.endBackgroundTask(taskId) }
            return
          }
          // Reported BEFORE the task ends, while it still keeps the app running: the report
          // then has its best chance to reach JavaScript (which lets the history vault go)
          // before the suspension. Only for a task still open (not already ended by `end`).
          if self.isOpen(id) {
            self.sendEvent("onExpire", ["id": id, "name": name])
          }
          _ = self.finish(id)
        }
        if taskId == .invalid {
          // iOS declined (no background time left at all). Said, not hidden:
          // the caller decides what that means for the work it was about to do.
          promise.reject("E_BG_DENIED", "iOS granted no background time for \(name)")
          return
        }
        self.lock.lock()
        self.tasks[id] = taskId
        self.lock.unlock()
        promise.resolve(id)
      }
    }

    Function("end") { (id: String) -> Bool in
      return self.finish(id)
    }

    // Async, hopping to the main thread where UIApplication state belongs —
    // never `main.sync` from the JS thread, which can deadlock against a main
    // thread waiting on JavaScript.
    AsyncFunction("remainingSeconds") { (promise: Promise) in
      DispatchQueue.main.async {
        promise.resolve(UIApplication.shared.backgroundTimeRemaining)
      }
    }
  }

  /// Whether the task is still open (not ended by `end` or by expiry).
  private func isOpen(_ id: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return tasks[id] != nil
  }

  /// Ends the task once; false when it was already ended (by `end` or by expiry).
  private func finish(_ id: String) -> Bool {
    lock.lock()
    let taskId = tasks.removeValue(forKey: id)
    lock.unlock()
    guard let taskId = taskId, taskId != .invalid else { return false }
    if Thread.isMainThread {
      UIApplication.shared.endBackgroundTask(taskId)
    } else {
      DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(taskId) }
    }
    return true
  }
}
