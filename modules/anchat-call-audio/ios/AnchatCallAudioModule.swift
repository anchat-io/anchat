import ExpoModulesCore

/**
 * AnchatCallAudioModule — the JavaScript face of the one owner of the iOS audio
 * session during a call.
 *
 * Why it exists: the speaker toggle did not hold. Four parties wrote the shared
 * AVAudioSession during a call, each with its own configuration (RNCallKeep's
 * `configureAudioSession`, WebRTC's audio device module, the ringback player,
 * the speaker switch), and a route override lasts only until the next category,
 * mode, option or route change (Apple QA1754), so every write wiped the speaker.
 *
 * Now `CallAudioSession` is the only writer: it configures the session once,
 * hands it to WebRTC when CallKit activates it, owns the route, reports route
 * changes, and plays the ringback. It never calls `setActive`: CallKit does.
 *
 * CallKit's moments (configure, end, hold, reset, activate, deactivate) do NOT
 * come through here: the callkeep patch posts them as notifications the session
 * observes natively, so a call answered from the lock screen after a cold start
 * works before any JavaScript runs, and CallKit alone decides when a call is over.
 * The session itself is installed at launch by `AnchatCallAudioAppDelegateSubscriber`.
 * This module only carries what JS knows about a call, by the call's CallKit UUID
 * (the call type, the user's route, the ringback), and reports the route back.
 */
public final class AnchatCallAudioModule: Module {
  private let session = CallAudioSession.shared

  public func definition() -> ModuleDefinition {
    Name("AnchatCallAudio")

    Events("routeChanged", "routeDecision", "audioError")

    // Attach, never install: the session already exists (and may already be in a
    // call, across a JS reload), and must not be reconfigured by a module reload.
    OnCreate {
      self.session.attach { [weak self] name, body in self?.sendEvent(name, body) }
    }

    OnDestroy {
      self.session.detach()
    }

    // Plain Functions that only enqueue: the calls reach the session's serial
    // queue in the order JavaScript made them, and the JS thread never waits on
    // the audio-session lock WebRTC may be holding.
    Function("prepare") { (callUUID: String, isVideo: Bool) in
      self.session.prepare(callUUID: callUUID, isVideo: isVideo)
    }

    Function("setRoute") { (callUUID: String, route: String) in
      self.session.setRoute(callUUID: callUUID, route: route)
    }

    Function("startRingback") { (callUUID: String) in
      self.session.startRingback(callUUID: callUUID)
    }

    Function("stopRingback") { (callUUID: String) in
      self.session.stopRingback(callUUID: callUUID)
    }
  }
}
