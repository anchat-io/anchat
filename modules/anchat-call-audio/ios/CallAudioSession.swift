import AVFoundation
import Foundation
import os
import WebRTC

/// What the user wants to hear the call from.
enum WantedRoute: String {
  case speaker
  case earpiece
}

/// Where the audio actually goes now (the first output of the current route).
enum OutputKind: String {
  case speaker
  case receiver
  case bluetooth
  case headphones
  case carplay
  case other

  init(route: AVAudioSessionRouteDescription) {
    guard let port = route.outputs.first?.portType else {
      self = .other
      return
    }
    switch port {
    case .builtInSpeaker: self = .speaker
    case .builtInReceiver: self = .receiver
    case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: self = .bluetooth
    case .headphones, .usbAudio, .lineOut: self = .headphones
    case .carAudio: self = .carplay
    default: self = .other
    }
  }
}

/// The notifications patches/react-native-callkeep.patch posts from CallKit's
/// own callbacks. The names are shared with the patch (a spec holds them equal):
/// the activation never goes through JavaScript, which may not be running yet
/// when CallKit activates the session of a call answered from the lock screen
/// after a cold start from a VoIP push.
extension Notification.Name {
  static let configureForCall = Notification.Name("io.anchat.callaudio.configureForCall")
  static let callKitDidActivate = Notification.Name("io.anchat.callaudio.didActivate")
  static let callKitDidDeactivate = Notification.Name("io.anchat.callaudio.didDeactivate")
}

/**
 * The call audio session. One instance for the life of the process, installed by
 * an app-delegate subscriber before PushKit can deliver a call; the Expo module
 * only attaches to it. Every piece of state is confined to `queue`; the public
 * methods only enqueue, so they are safe to call from any thread and run in the
 * order they were called.
 *
 * Invariants:
 *  - ONE configuration (`configuration()`) is what we apply AND what WebRTC is
 *    told to apply (`RTCAudioSessionConfiguration.setWebRTC`), so WebRTC's own
 *    re-application when its audio unit starts equals ours and changes nothing.
 *  - Every write to the session happens under `RTCAudioSession.lockForConfiguration`.
 *  - Nothing here calls `setActive`: CallKit activates and deactivates the session.
 *  - The route observer acts only for a live call on an active session, so it is
 *    disarmed when the call ends and nothing re-applies a route after it.
 *
 * Proximity (the screen going dark at the ear): nothing is added on purpose.
 * CallKit with the voiceChat mode may already handle it; the device test decides.
 */
final class CallAudioSession {
  static let shared = CallAudioSession()

  /// Set by the module while it lives: sends an event to JavaScript.
  var emit: ((String, [String: Any]) -> Void)?

  private let queue = DispatchQueue(label: "io.anchat.call-audio.session")
  private let rtc = RTCAudioSession.sharedInstance()
  private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "anchat", category: "call-audio")
  private var observers: [NSObjectProtocol] = []
  private var installed = false
  private let installLock = NSLock()

  /// A call is in progress (prepared, configured or activated, and not released).
  private var callLive = false
  private var prepared = false
  private var isVideo = false
  private var sessionActive = false
  private var desired: WantedRoute = .earpiece
  private var lastEmitted: OutputKind?
  private var ringback: AVAudioPlayer?
  private var ringbackWanted = false
  /// Whether iOS reports `.defaultToSpeaker` back in `categoryOptions`; assumed
  /// until a write proves it does not (then it is not compared, so a category
  /// change cannot loop on an option the session never shows).
  private var reportsDefaultToSpeaker = true
  /// The rate a Bluetooth headset runs the call at, held for the rest of the call
  /// (see `holdHeadsetRate`); nil before one is seen and after the call.
  private var heldSampleRate: Double?

  // MARK: - Installation

  /// Idempotent. Called at launch by the app-delegate subscriber (so it exists
  /// before a VoIP push is delivered) and by nothing else. The observers are
  /// registered HERE, synchronously: a configure or activate notification posted
  /// right after install must not miss them (their handlers hop to `queue`, so
  /// order is kept). Only the WebRTC setup runs on the queue.
  func install() {
    installLock.lock()
    let first = !installed
    installed = true
    if first { observe() }
    installLock.unlock()
    guard first else { return }
    queue.async {
      // Manual audio: WebRTC starts its audio unit only when `isAudioEnabled` is
      // true, i.e. after CallKit has activated the session and we configured it.
      // A session that is already live (never at launch) is not muted.
      self.rtc.useManualAudio = true
      if !self.rtc.isActive { self.rtc.isAudioEnabled = false }
      RTCAudioSessionConfiguration.setWebRTC(self.configuration())
    }
  }

  private func observe() {
    let center = NotificationCenter.default
    func add(_ name: Notification.Name, _ handler: @escaping (CallAudioSession) -> (Notification) -> Void) {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
          guard let self = self else { return }
          // Said on arrival, before the hop: a notification that arrives and is
          // never handled means `queue` is held, which nothing else would show.
          self.sayArrival(note)
          self.queue.async { handler(self)(note) }
        })
    }
    add(.configureForCall) { $0.handleConfigureForCall }
    add(.callKitDidActivate) { $0.handleDidActivate }
    add(.callKitDidDeactivate) { $0.handleDidDeactivate }
    add(AVAudioSession.routeChangeNotification) { $0.handleRouteChange }
    add(AVAudioSession.mediaServicesWereResetNotification) { $0.handleMediaServicesReset }
  }

  /// The session's decisions, also kept in a file of the app's own container
  /// (`Library/Caches/call-audio-trace.log`, at most `traceLimit` bytes, the older
  /// half dropped past it): a call answered on a locked phone runs with no Metro to
  /// log to, and the info-level os_log lines do not reach a tethered syslog. Copied
  /// off a device with `devicectl device copy from`. Names, routes and states only.
  private let traceQueue = DispatchQueue(label: "io.anchat.call-audio.trace")
  private static let traceLimit = 512 * 1024

  private func trace(_ kind: String, _ fields: [String: Any]) {
    let stamp = ISO8601DateFormatter.string(
      from: Date(), timeZone: .current, formatOptions: [.withInternetDateTime, .withFractionalSeconds])
    let body = fields.keys.sorted().map { "\($0)=\(fields[$0]!)" }.joined(separator: " ")
    let line = "\(stamp) \(kind) \(body)\n"
    traceQueue.async {
      guard let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
        let data = line.data(using: .utf8)
      else { return }
      let url = dir.appendingPathComponent("call-audio-trace.log")
      do {
        if !FileManager.default.fileExists(atPath: url.path) {
          try data.write(to: url)
          return
        }
        let handle = try FileHandle(forUpdating: url)
        defer { try? handle.close() }
        let size = try handle.seekToEnd()
        if size > UInt64(Self.traceLimit) {
          try handle.seek(toOffset: size / 2)
          let kept = try handle.readToEnd() ?? Data()
          try handle.truncate(atOffset: 0)
          try handle.write(contentsOf: kept)
        }
        try handle.write(contentsOf: data)
      } catch {
        self.log.error("call-audio trace write failed: \(String(describing: error), privacy: .public)")
      }
    }
  }

  /// Written on arrival, before the hop to `queue`: a notification that arrives
  /// and is never decided means `queue` is held. File trace only.
  private func sayArrival(_ note: Notification) {
    let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
    let reason = raw.flatMap { AVAudioSession.RouteChangeReason(rawValue: $0) }.map(Self.name(of:)) ?? "-"
    trace("arrival", ["notification": note.name.rawValue, "reason": reason])
  }

  /// The module attached (or re-attached after a JS reload): send where the audio
  /// goes now, which events sent before it existed could not.
  func attach(emit: @escaping (String, [String: Any]) -> Void) {
    queue.async {
      self.emit = emit
      self.lastEmitted = nil
      if self.callLive && self.sessionActive { self.emitRoute(reason: "attached") }
    }
  }

  func detach() {
    queue.async { self.emit = nil }
  }

  // MARK: - The calls JavaScript makes

  /// A call is starting: remember its type and default route, and configure the
  /// session WITHOUT activating it. Safe to repeat for the same call; if CallKit
  /// already activated the session (an answered call), the change lands at once.
  func prepare(isVideo: Bool) {
    queue.async {
      if !self.prepared || self.isVideo != isVideo {
        self.isVideo = isVideo
        self.desired = self.defaultRoute
        self.lastEmitted = nil
      }
      self.prepared = true
      self.callLive = true
      RTCAudioSessionConfiguration.setWebRTC(self.configuration())
      self.locked {
        self.applyConfiguration()
        if self.sessionActive { self.applyRoute() }
      }
    }
  }

  /// The call is over: forget it. `sessionActive` stays as CallKit left it; its
  /// deactivation notification clears it. Idempotent, and needed because a call
  /// can end without CallKit ever activating the session (a declined call).
  func release() {
    queue.async {
      self.stopRingbackNow()
      self.ringbackWanted = false
      self.callLive = false
      self.prepared = false
      self.isVideo = false
      self.desired = .earpiece
      self.lastEmitted = nil
      RTCAudioSessionConfiguration.setWebRTC(self.configuration())
      if !self.sessionActive { self.locked { self.returnToSystemDefault() } }
    }
  }

  /// The user's choice (or the call's default). Before activation it is only
  /// remembered; activation applies it.
  func setRoute(_ route: String) {
    queue.async {
      guard let wanted = WantedRoute(rawValue: route) else {
        self.fail("setRoute", message: "unknown route \(route)")
        return
      }
      self.desired = wanted
      RTCAudioSessionConfiguration.setWebRTC(self.configuration())
      guard self.sessionActive else { return }
      // A video call's earpiece is another mode (and back), which clears the
      // override, so the route is always applied after the configuration.
      self.locked {
        self.applyConfiguration()
        self.applyRoute()
      }
      self.emitRoute(reason: "setRoute")
    }
  }

  // MARK: - CallKit's moments (posted by the callkeep patch)

  /// CallKit is about to bring a call's audio up (start, answer, activation):
  /// configure the session without activating it. The call type is the last
  /// `prepare` if JavaScript ran, voice otherwise; `prepare` converges it later.
  private func handleConfigureForCall(_ note: Notification) {
    callLive = true
    if !prepared { desired = defaultRoute }
    RTCAudioSessionConfiguration.setWebRTC(configuration())
    locked { applyConfiguration() }
    logState(event: "configured", reason: "-")
  }

  /// CallKit activated the session: configure it, give it to WebRTC, let WebRTC
  /// start its audio unit, and put the wanted route on it.
  private func handleDidActivate(_ note: Notification) {
    callLive = true
    sessionActive = true
    if !prepared { desired = defaultRoute }
    // Nothing is written to the session CallKit just activated: its category was
    // configured at start or answer, and CallKit sets its options on activation.
    // Rewriting it here left the session with an empty "allowed port types" list
    // and CallKit's speaker button dark (see the callkeep patch). WebRTC is
    // told the session as it now stands, so starting its audio unit writes nothing.
    RTCAudioSessionConfiguration.setWebRTC(configuration())
    locked {
      rtc.audioSessionDidActivate(AVAudioSession.sharedInstance())
      if desired == .speaker { applyRoute() }
      holdHeadsetRate()
    }
    // Outside the lock: enabling the audio unit makes WebRTC take the same lock.
    rtc.isAudioEnabled = true
    startRingbackIfWanted()
    logState(event: "activated", reason: "-")
    emitRoute(reason: "activated")
  }

  /// CallKit deactivated the session (the call ended, or it was interrupted and
  /// will be activated again).
  private func handleDidDeactivate(_ note: Notification) {
    sessionActive = false
    // A call JS prepared is ended by JS's `release()`, so a hold keeps the call
    // and the user's route. A call JS never prepared (declined or missed with no
    // JS running) has no `release()` coming: CallKit deactivating is the fact that
    // it is over, so it is forgotten here and the next one starts clean.
    if !prepared {
      callLive = false
      isVideo = false
      desired = .earpiece
      ringbackWanted = false
    }
    stopRingbackNow()
    rtc.isAudioEnabled = false
    rtc.audioSessionDidDeactivate(AVAudioSession.sharedInstance())
    lastEmitted = nil
    heldSampleRate = nil
    if !callLive { locked { returnToSystemDefault() } }
    logState(event: "deactivated", reason: "-")
  }

  /// Caller holds the lock; only once the call is over (released and deactivated).
  /// The session goes back to the system's default category and mode, as a process
  /// that never made a call has it, so the next call's configuration CHANGES the
  /// category and the mode again. A second call that found PlayAndRecord/VoiceChat
  /// still in place rewrote equal values, the empty "allowed port types" list that
  /// rides on a category write stayed, and CallKit's speaker button went dark
  /// (iPhone 13: first call lit, second dark, audiomxd
  /// "allowed port types: { }" only in the second).
  private func returnToSystemDefault() {
    do {
      try rtc.setCategory(.soloAmbient, with: [])
      try rtc.setMode(.default)
    } catch {
      fail("returnToSystemDefault", error: error)
    }
  }

  /// The media server restarted: every session setting is gone. Put ours back.
  private func handleMediaServicesReset(_ note: Notification) {
    log.error("media services were reset: re-installing the configuration")
    RTCAudioSessionConfiguration.setWebRTC(configuration())
    if callLive && sessionActive {
      locked {
        applyConfiguration()
        applyRoute()
      }
      // The player died with the media server.
      stopRingbackNow()
      startRingbackIfWanted()
      emitRoute(reason: "mediaServicesReset")
    }
  }

  // MARK: - Ringback

  /// Outgoing ringback, looped on the session CallKit activated. Asked while the
  /// session is not active yet, it is remembered and starts on activation:
  /// AVAudioPlayer would activate an inactive session by itself, which is not ours
  /// to do.
  func startRingback() {
    queue.async {
      self.ringbackWanted = true
      if self.sessionActive { self.startRingbackIfWanted() }
    }
  }

  func stopRingback() {
    queue.async {
      self.ringbackWanted = false
      self.stopRingbackNow()
    }
  }

  private func startRingbackIfWanted() {
    guard ringbackWanted, sessionActive, ringback == nil else { return }
    guard let url = Self.ringbackURL() else {
      fail("startRingback", message: "ringback.wav is not in the module bundle")
      return
    }
    do {
      let player = try AVAudioPlayer(contentsOf: url)
      player.numberOfLoops = Self.loopForever
      guard player.prepareToPlay(), player.play() else {
        fail("startRingback", message: "the player did not start")
        return
      }
      ringback = player
    } catch {
      fail("startRingback", error: error)
    }
  }

  private func stopRingbackNow() {
    ringback?.stop()
    ringback = nil
  }

  private static let loopForever = -1

  private static func ringbackURL() -> URL? {
    let module = Bundle(for: CallAudioSession.self)
    guard let bundleURL = module.url(forResource: "AnchatCallAudio", withExtension: "bundle"),
      let resources = Bundle(url: bundleURL)
    else { return nil }
    return resources.url(forResource: "ringback", withExtension: "wav")
  }

  // MARK: - The one configuration

  /// A video call starts on the speaker, a voice call on the earpiece.
  private var defaultRoute: WantedRoute { isVideo ? .speaker : .earpiece }

  private var usesVideoMode: Bool { isVideo && desired == .speaker }

  private var wantedMode: AVAudioSession.Mode { usesVideoMode ? .videoChat : .voiceChat }

  /// Starts from WebRTC's own defaults (sample rate, IO buffer, channels), so
  /// nothing here invents a value; only category, mode and options are ours.
  /// Before CallKit activates the session the options are ours; once it is active
  /// they are the ones CallKit set, with only `.defaultToSpeaker` decided here, so
  /// neither this module nor WebRTC rewrites what CallKit chose.
  private func configuration() -> RTCAudioSessionConfiguration {
    let config = RTCAudioSessionConfiguration()
    config.category = AVAudioSession.Category.playAndRecord.rawValue
    config.mode = wantedMode.rawValue
    var options: AVAudioSession.CategoryOptions = sessionActive ? rtc.categoryOptions : [.allowBluetoothHFP]
    if usesVideoMode { options.insert(.defaultToSpeaker) } else { options.remove(.defaultToSpeaker) }
    config.categoryOptions = options
    if let rate = heldSampleRate { config.sampleRate = rate }
    return config
  }

  /// Whether the session already has our category, mode and `.defaultToSpeaker`.
  /// The other options are not compared: CallKit sets its own on activation.
  private func configurationMatches() -> Bool {
    guard rtc.category == AVAudioSession.Category.playAndRecord.rawValue,
      rtc.mode == wantedMode.rawValue
    else { return false }
    return !reportsDefaultToSpeaker || rtc.categoryOptions.contains(.defaultToSpeaker) == usesVideoMode
  }

  /// Caller holds the lock. After the write, checks that `.defaultToSpeaker` is
  /// reflected; if iOS does not show it, says so once and stops comparing it.
  ///
  /// The category (with its options) and the mode are written in TWO calls, then
  /// the preferred rate and IO buffer, and WebRTC's `setConfiguration` is never
  /// called: it sends category and mode in ONE call (`setCategory:mode:options:`),
  /// even when they already match (seen in audiomxd: a category+mode batch right
  /// after our two writes). A session configured that way carries an empty
  /// "allowed port types" list into every routing decision: CallKit's speaker moves
  /// the audio, but the system's picked route stays on the receiver and its speaker
  /// button goes dark (iPhone 13: Apple's Speakerbox
  /// sample shows the same fault with the one call and none with the two;
  /// unredacted audiomxd log). WebRTC's own configuration (`setWebRTC`) stays
  /// equal to this one for its audio unit.
  private static let ioBufferTolerance: TimeInterval = 0.001

  private func applyConfiguration() {
    let config = configuration()
    do {
      let category = AVAudioSession.Category(rawValue: config.category)
      let writesCategory = rtc.category != config.category || rtc.categoryOptions != config.categoryOptions
      if writesCategory {
        try rtc.setCategory(category, with: config.categoryOptions)
      }
      // The mode is written after every category write, even when it is already
      // the one wanted: a category write carries an empty "allowed port types"
      // list, and only the mode write that follows it clears that list (audiomxd). A second call of a process found the mode still VoiceChat, skipped
      // it, and CallKit's speaker button went dark again.
      if writesCategory || rtc.mode != config.mode {
        try rtc.setMode(AVAudioSession.Mode(rawValue: config.mode))
      }
      if rtc.preferredSampleRate != config.sampleRate {
        try rtc.setPreferredSampleRate(config.sampleRate)
      }
      // The session reports the duration it chose, never exactly the one asked for.
      if abs(rtc.preferredIOBufferDuration - config.ioBufferDuration) > Self.ioBufferTolerance {
        try rtc.setPreferredIOBufferDuration(config.ioBufferDuration)
      }
    } catch {
      fail("configure", error: error)
      return
    }
    if reportsDefaultToSpeaker && rtc.categoryOptions.contains(.defaultToSpeaker) != usesVideoMode {
      reportsDefaultToSpeaker = false
      log.error("categoryOptions does not reflect defaultToSpeaker: it is no longer compared")
    }
  }

  /// Caller holds the lock. Only meaningful on an active session. Its `.override`
  /// notification moves the route TOWARD `desired`, which is how the observer
  /// tells it from someone else's (`adoptForeignOverride`).
  private func applyRoute() {
    let port: AVAudioSession.PortOverride = desired == .speaker ? .speaker : AVAudioSession.PortOverride.none
    trace("write", ["port": port == .speaker ? "speaker" : "none", "output": currentOutput().rawValue])
    do {
      try rtc.overrideOutputAudioPort(port)
    } catch {
      fail("overrideOutputAudioPort", error: error)
    }
  }

  private func locked(_ body: () -> Void) {
    rtc.lockForConfiguration()
    defer { rtc.unlockForConfiguration() }
    body()
  }

  // MARK: - The route observer

  private func currentOutput() -> OutputKind {
    OutputKind(route: rtc.currentRoute)
  }

  private func handleRouteChange(_ note: Notification) {
    let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
    let reason = raw.flatMap { AVAudioSession.RouteChangeReason(rawValue: $0) } ?? .unknown
    let name = Self.name(of: reason)
    logState(event: "route", reason: name)
    let previous = (note.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription)
      .map(OutputKind.init(route:))
    // Disarmed outside a live call on an active session: nothing re-applies after a
    // call. Said all the same, with which of the two was missing: a route change the
    // observer did not act on is a decision too.
    guard callLive, sessionActive else {
      emitDecision(
        reason: name,
        action: "disarmed callLive=\(callLive) sessionActive=\(sessionActive)",
        previous: previous
      )
      return
    }
    let action: String
    switch reason {
    case .categoryChange: action = enforce(previous: previous)
    case .override: action = adoptForeignOverride(previous: previous)
    case .newDeviceAvailable: yieldToHardware(); action = "yielded-to-hardware"
    case .oldDeviceUnavailable: returnToDefault(); action = "returned-to-default"
    default: action = "none"
    }
    locked { holdHeadsetRate() }
    emitDecision(reason: name, action: action, previous: previous)
    emitRoute(reason: name)
  }

  /// A category change, told apart by whether our category still stands:
  /// - it does: nobody changed the category; CallKit moved the route. That is its
  ///   "speaker off" (and sometimes on), which it posts as a category change, not
  ///   an override. Apple's own CallKit sample (iPhone 13, lock
  ///   screen) shows it: ON arrives as reason 4, OFF as reason 3 to the receiver,
  ///   and the app writes nothing. Where the audio now goes is adopted, with no
  ///   write; putting the speaker back over it was the bug.
  /// - it does not (another app, the system): put ours back, and the route with it.
  private func enforce(previous: OutputKind?) -> String {
    if categoryStands() {
      let intent: WantedRoute = currentOutput() == .speaker ? .speaker : .earpiece
      guard intent != desired else { return "kept" }
      adopt(intent)
      return "adopted-\(intent.rawValue)"
    }
    locked {
      applyConfiguration()
      applyRoute()
    }
    return "reconfigured"
  }

  /// Our category is on the session (its options are CallKit's once it activated
  /// the session, so they are not compared). The mode is not compared: voiceChat and
  /// videoChat are both ours (a video call's earpiece is the other one), and an
  /// adopted route leaves the mode as it was until our next write.
  private func categoryStands() -> Bool {
    guard rtc.category == AVAudioSession.Category.playAndRecord.rawValue else { return false }
    return rtc.mode == AVAudioSession.Mode.voiceChat.rawValue
      || rtc.mode == AVAudioSession.Mode.videoChat.rawValue
  }

  /// An override we did not ask for (the speaker button in CallKit's own UI)
  /// becomes the wanted route. Whose it is, is read from the notification itself:
  /// an override that LEFT the wanted route (its previous route was what we want)
  /// is someone else's choice; one that arrived AT it is our own write. This never
  /// counts notifications: a count was raced by CallKit, which follows its own
  /// override with a category change, and a write of ours whose notification was
  /// folded into that change left the count at 1 — the user's "speaker off" was
  /// then taken for ours and the category change put the speaker back (iPhone 13, lock screen). The choice is where the audio now goes:
  /// the speaker is the speaker, anything else (the phone, or a headset the user
  /// kept) is "not the speaker".
  private func adoptForeignOverride(previous: OutputKind?) -> String {
    let intent: WantedRoute = currentOutput() == .speaker ? .speaker : .earpiece
    guard intent != desired else { return "already-wanted" }
    guard let previous = previous else {
      log.error("an override without its previous route: not adopted")
      return "no-previous-route"
    }
    let leftWanted = (previous == .speaker) == (desired == .speaker)
    guard leftWanted else { return "toward-wanted" }
    adopt(intent)
    return "adopted-\(intent.rawValue)"
  }

  /// A headset, Bluetooth or CarPlay appeared: drop the forced route so the
  /// hardware wins. (The system usually clears the override itself; when it did
  /// not, clear it.)
  private func yieldToHardware() {
    adopt(.earpiece)
    locked { applyRoute() }
  }

  /// A headset was removed: back to the call type's default (video speaker, voice
  /// earpiece), which the system does not choose for a video call by itself.
  private func returnToDefault() {
    desired = defaultRoute
    RTCAudioSessionConfiguration.setWebRTC(configuration())
    locked {
      if !configurationMatches() { applyConfiguration() }
      applyRoute()
    }
  }

  /// Make `route` the wanted one, writing NOTHING to the session: the system
  /// already moved the audio there. A write of ours on top of CallKit's choice took
  /// the route from CallKit, and its speaker button no longer stayed pressed
  /// (iPhone 13); Apple's sample writes nothing either. WebRTC
  /// is told the new configuration so its next re-application agrees with it.
  private func adopt(_ route: WantedRoute) {
    logState(event: "adopt-\(route.rawValue)", reason: "-")
    desired = route
    RTCAudioSessionConfiguration.setWebRTC(configuration())
  }

  /// Caller holds the lock. While the call is on a Bluetooth headset, the preferred
  /// rate becomes the headset's (24 kHz on AirPods, 16 kHz on older ones) and stays
  /// so for the rest of the call. Leaving the headset for the phone at 48 kHz
  /// changed the hardware format; WebRTC stopped and restarted its audio unit, iOS
  /// took the restart for the session starting to play, and AirPods' automatic
  /// switching routed the call back to them 0.5 s after the user's choice (iPhone 13: audiomxd "Route via PreferredRoute … for reason
  /// SessionStartedPlaying", then NewPortConnected; Apple's Speakerbox, whose engine
  /// does not stop, keeps the choice). The phone's earpiece runs at the held rate and
  /// now keeps the choice. The speaker has no format at it ("chosenRate = 48000"),
  /// so leaving AirPods for the speaker still restarts WebRTC's unit.
  private func holdHeadsetRate() {
    guard currentOutput() == .bluetooth else { return }
    let rate = rtc.sampleRate
    guard rate > 0, heldSampleRate != rate else { return }
    heldSampleRate = rate
    RTCAudioSessionConfiguration.setWebRTC(configuration())
    trace("rate", ["held": rate])
    do {
      try rtc.setPreferredSampleRate(rate)
    } catch {
      fail("setPreferredSampleRate", error: error)
    }
  }

  /// Tells JavaScript where the audio goes, after our own correction ran, so a
  /// momentary wiped state is never reported. Only changes are sent.
  private func emitRoute(reason: String) {
    let output = currentOutput()
    guard output != lastEmitted else { return }
    lastEmitted = output
    emit?("routeChanged", ["output": output.rawValue, "reason": reason])
  }

  /// Every route notification of a live call, with what this observer did about
  /// it: the one record of the route's decisions JavaScript can log (the os_log
  /// lines are info level, which a tethered syslog does not carry). No content.
  private func emitDecision(reason: String, action: String, previous: OutputKind?) {
    let fields: [String: Any] = [
      "reason": reason,
      "action": action,
      "previous": previous?.rawValue ?? "unknown",
      "output": currentOutput().rawValue,
      "desired": desired.rawValue,
      "category": rtc.category,
      "mode": rtc.mode,
      "options": rtc.categoryOptions.rawValue,
    ]
    trace("decision", fields)
    emit?("routeDecision", fields)
  }

  private static func name(of reason: AVAudioSession.RouteChangeReason) -> String {
    switch reason {
    case .newDeviceAvailable: return "newDeviceAvailable"
    case .oldDeviceUnavailable: return "oldDeviceUnavailable"
    case .categoryChange: return "categoryChange"
    case .override: return "override"
    case .wakeFromSleep: return "wakeFromSleep"
    case .noSuitableRouteForCategory: return "noSuitableRouteForCategory"
    case .routeConfigurationChange: return "routeConfigurationChange"
    default: return "unknown"
    }
  }

  // MARK: - Reporting

  /// One line per change: what the session is, no content and nothing personal.
  private func logState(event: String, reason: String) {
    let fields: [String: Any] = [
      "event": event,
      "reason": reason,
      "output": currentOutput().rawValue,
      "desired": desired.rawValue,
      "callLive": callLive,
      "sessionActive": sessionActive,
      "mode": rtc.mode,
    ]
    trace("state", fields)
    log.info(
      "\(event, privacy: .public) reason=\(reason, privacy: .public) category=\(self.rtc.category, privacy: .public) mode=\(self.rtc.mode, privacy: .public) options=\(self.rtc.categoryOptions.rawValue) sampleRate=\(self.rtc.sampleRate) output=\(self.currentOutput().rawValue, privacy: .public) desired=\(self.desired.rawValue, privacy: .public)"
    )
  }

  /// A failed session call is said, never swallowed: logged here and sent to
  /// JavaScript, which logs it with the rest of the call.
  private func fail(_ operation: String, error: Error) {
    fail(operation, message: String(describing: error))
  }

  private func fail(_ operation: String, message: String) {
    log.error("\(operation, privacy: .public) failed: \(message, privacy: .public)")
    emit?("audioError", ["operation": operation, "message": message])
  }
}

