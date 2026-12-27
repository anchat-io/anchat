import Foundation

/// What the user wants to hear the call from.
enum WantedRoute: String {
  case speaker
  case earpiece

  /// A video call starts on the speaker, a voice call on the earpiece.
  static func callDefault(isVideo: Bool) -> WantedRoute {
    isVideo ? .speaker : .earpiece
  }
}

/// The audio state of one CallKit call, from the moment CallKit starts or answers
/// it until CallKit ends it.
struct CallRecord: Equatable {
  var isVideo: Bool
  var desired: WantedRoute
  /// CallKit put the call on hold (another call has the audio).
  var held: Bool
  var ringbackWanted: Bool
  /// The rate a Bluetooth headset runs the call at, held for the rest of the call;
  /// nil before one is seen.
  var heldSampleRate: Double?
  /// When it was registered: the newest call is the one the session is for.
  let order: Int
}

/// What JavaScript said about a call CallKit has not started or answered yet. It
/// becomes the call's record when CallKit does.
struct EarlyCallAttributes: Equatable {
  var isVideo: Bool?
  var desired: WantedRoute?
  var ringbackWanted: Bool?
}

/**
 * The calls the audio session is kept for, by CallKit UUID. Foundation only, so it
 * is tested on its own (`swift test` in modules/anchat-call-audio).
 *
 * CallKit is the only source of a call's life: a call is registered when CallKit
 * starts or answers it (`register`) and removed only when CallKit ends it (`end`)
 * or drops every call (`reset`). Nothing else forgets a call: a deactivation of the
 * session is a fact about the session, never about a call, because CallKit may
 * deliver it late (after the next call was already answered) or not at all.
 * A ringing, declined or missed call is never registered, and neither is a call
 * CallKit ended before its start or answer arrived (`ended`): registered then,
 * nothing would ever end it.
 *
 * JavaScript only adds attributes (type, wanted route, ringback). Said before
 * CallKit registered the call, they are kept aside (`early`, a few calls at most)
 * and become the record when it does; said after CallKit ended it, they are
 * dropped.
 *
 * CallKit's moments (`configureForCall`, `didActivate`, `didDeactivate`,
 * `callEnded`, `callHeld`, `providerReset`) return a `SessionPlan`: what the
 * session must do about them, decided from the ledger alone. `CallAudioSession`
 * carries the plan out on the real audio session.
 */
struct CallLedger {
  private(set) var calls: [UUID: CallRecord] = [:]
  /// CallKit activated the session and has not deactivated it since. CallKit may
  /// owe a deactivation (it delivers one late, or never), so this can stay true
  /// past the end of the call it was activated for.
  private(set) var sessionActive = false
  /// The call that was current when CallKit last activated the session; nil
  /// before any activation and after a deactivation. A session marked active for
  /// another call (one CallKit has not activated it for) is no proof the session
  /// is really active for this one.
  private(set) var activatedFor: UUID?
  private(set) var early: [(id: UUID, attributes: EarlyCallAttributes)] = []
  /// The calls CallKit ended, oldest first, whether they were registered or not.
  /// The callkeep patch posts an end reported from JavaScript at once, but a start
  /// or an answer only when CallKit performs it, so the end of a call can arrive
  /// before its start or answer; this list is what tells such a call from a new
  /// one. CallKit never reuses a UUID, so it is kept across a reset.
  private(set) var ended: [UUID] = []
  private var nextOrder = 0

  /// More than one call's early attributes are only kept across a quick
  /// succession of calls; the oldest are dropped past this.
  static let earlyLimit = 4
  /// A start or answer lands within moments of its call's end, so only the latest
  /// ends are kept; the oldest are dropped past this.
  static let endedLimit = 8

  var isEmpty: Bool { calls.isEmpty }
  var count: Int { calls.count }
  var heldCount: Int { calls.values.filter { $0.held }.count }

  /// The call the session is for: the newest one not on hold. If CallKit holds
  /// every call, the newest: CallKit activates the session only for a call that is
  /// not on hold, so an activation then means a resume the ledger was not told of.
  var currentID: UUID? {
    let newest = { (pool: [(key: UUID, value: CallRecord)]) in
      pool.max(by: { $0.value.order < $1.value.order })?.key
    }
    return newest(calls.filter { !$0.value.held }) ?? newest(Array(calls))
  }

  var current: CallRecord? { currentID.flatMap { calls[$0] } }

  func isCurrent(_ id: UUID) -> Bool { currentID == id }

  /// CallKit really activated the session for the current call. Only then may the
  /// ringback play: AVAudioPlayer activates an inactive session by itself, which
  /// is CallKit's to do, and a session marked active can be stale.
  var activatedForCurrent: Bool {
    guard sessionActive, let id = activatedFor else { return false }
    return id == currentID
  }

  func record(_ id: UUID) -> CallRecord? { calls[id] }

  /// CallKit ended the call (among the latest `endedLimit` ends).
  func hasEnded(_ id: UUID) -> Bool { ended.contains(id) }

  /// CallKit starts or answers the call. A call registered already is only taken
  /// off hold; a new one takes what JavaScript said early, or a voice call's
  /// defaults (a call answered from the lock screen before any JavaScript runs).
  @discardableResult
  mutating func register(_ id: UUID) -> CallRecord {
    if var existing = calls[id] {
      existing.held = false
      calls[id] = existing
      return existing
    }
    let said = takeEarly(id)
    let isVideo = said?.isVideo ?? false
    let record = CallRecord(
      isVideo: isVideo,
      desired: said?.desired ?? WantedRoute.callDefault(isVideo: isVideo),
      held: false,
      ringbackWanted: said?.ringbackWanted ?? false,
      heldSampleRate: nil,
      order: nextOrder
    )
    nextOrder += 1
    calls[id] = record
    return record
  }

  /// The call's type. A change of type resets the wanted route to the new type's
  /// default; the same type keeps it, so saying the type again never undoes a
  /// route already chosen. The route itself is `setRoute`'s: JavaScript names one
  /// right after the type, and it replaces the one held (a route chosen in
  /// CallKit's own UI before JavaScript ran included). Returns whether the call is
  /// registered.
  @discardableResult
  mutating func setType(_ id: UUID, isVideo: Bool) -> Bool {
    guard var record = calls[id] else {
      updateEarly(id) {
        if $0.isVideo != isVideo { $0.desired = nil }
        $0.isVideo = isVideo
      }
      return false
    }
    if record.isVideo != isVideo {
      record.isVideo = isVideo
      record.desired = WantedRoute.callDefault(isVideo: isVideo)
      calls[id] = record
    }
    return true
  }

  /// Returns whether the call is registered.
  @discardableResult
  mutating func setRoute(_ id: UUID, _ route: WantedRoute) -> Bool {
    guard calls[id] != nil else {
      updateEarly(id) { $0.desired = route }
      return false
    }
    calls[id]?.desired = route
    return true
  }

  /// Returns whether the call is registered.
  @discardableResult
  mutating func setRingback(_ id: UUID, wanted: Bool) -> Bool {
    guard calls[id] != nil else {
      updateEarly(id) { $0.ringbackWanted = wanted }
      return false
    }
    calls[id]?.ringbackWanted = wanted
    return true
  }

  /// CallKit held or resumed the call. Its record, route included, is kept either
  /// way. Returns whether the call is registered.
  @discardableResult
  mutating func setHeld(_ id: UUID, _ held: Bool) -> Bool {
    guard calls[id] != nil else { return false }
    calls[id]?.held = held
    return true
  }

  /// Changes the current call's record; nothing when there is no call.
  mutating func updateCurrent(_ change: (inout CallRecord) -> Void) {
    guard let id = currentID, var record = calls[id] else { return }
    change(&record)
    calls[id] = record
  }

  /// CallKit ended the call. It is remembered as ended, registered or not, so a
  /// start or answer that arrives after the end registers nothing. Returns whether
  /// it was registered.
  @discardableResult
  mutating func end(_ id: UUID) -> Bool {
    early.removeAll { $0.id == id }
    ended.removeAll { $0 == id }
    ended.append(id)
    if ended.count > Self.endedLimit { ended.removeFirst(ended.count - Self.endedLimit) }
    return calls.removeValue(forKey: id) != nil
  }

  /// CallKit dropped every call. The ended calls stay ended.
  mutating func reset() {
    calls.removeAll()
    early.removeAll()
  }

  // MARK: - CallKit's moments

  /// CallKit starts or answers the call: configure the session for it. On a session
  /// CallKit already holds active (a deactivation it still owes, or will never
  /// send), the call's audio starts there too: no activation is coming for it.
  /// A call CallKit already ended (an outgoing call ended within CallKit's start
  /// latency, an Answer tapped as the caller gave up) is not registered and
  /// nothing is configured: registered, it would outlive its call, and the
  /// session would never go back to the system default.
  mutating func configureForCall(_ id: UUID) -> SessionPlan {
    guard !hasEnded(id) else { return SessionPlan() }
    register(id)
    var plan = SessionPlan(writeConfiguration: true)
    if sessionActive {
      plan.writeRoute = true
      plan.audioEnabled = true
    }
    return plan
  }

  /// CallKit activated the session. Nothing is configured on it (CallKit set its
  /// options); WebRTC's audio starts only for a registered call, and only the
  /// speaker is put on it (the earpiece is what an activated session already has).
  /// A session that was still marked active (a deactivation CallKit owed and never
  /// sent, a configure that started the audio on it) may have WebRTC's audio unit
  /// on already, started on a session that was not active: it is turned off and on
  /// again, so it starts on the session CallKit has just activated.
  mutating func didActivate() -> SessionPlan {
    let wasActive = sessionActive
    sessionActive = true
    activatedFor = currentID
    var plan = SessionPlan()
    if let call = current {
      plan.audioEnabled = true
      plan.restartAudio = wasActive
      plan.writeRoute = call.desired == .speaker
    }
    return plan
  }

  /// CallKit deactivated the session. No call is forgotten: only a session with no
  /// call left goes back to the system default.
  mutating func didDeactivate() -> SessionPlan {
    sessionActive = false
    activatedFor = nil
    return SessionPlan(audioEnabled: false, returnToSystemDefault: isEmpty)
  }

  /// CallKit ended the call. The last call's end stops the audio; the session
  /// goes back to the system default now if it is inactive, otherwise at the
  /// deactivation that follows. The end of a call the ledger never held (a ring
  /// ended natively, a call ended twice) changes nothing: the session may be
  /// another app's or a recording's.
  mutating func callEnded(_ id: UUID) -> SessionPlan {
    guard end(id) else { return SessionPlan() }
    return planAfterRemoval()
  }

  /// CallKit held or resumed the call: its record is kept either way, and the
  /// session is left to CallKit's deactivation and activation.
  mutating func callHeld(_ id: UUID, _ held: Bool) -> SessionPlan {
    setHeld(id, held)
    return SessionPlan()
  }

  /// CallKit dropped every call. With none held here, nothing changes.
  mutating func providerReset() -> SessionPlan {
    let held = !isEmpty
    reset()
    guard held else { return SessionPlan() }
    return planAfterRemoval()
  }

  private func planAfterRemoval() -> SessionPlan {
    guard isEmpty else { return SessionPlan() }
    return SessionPlan(audioEnabled: false, returnToSystemDefault: !sessionActive)
  }

  private mutating func takeEarly(_ id: UUID) -> EarlyCallAttributes? {
    guard let index = early.firstIndex(where: { $0.id == id }) else { return nil }
    return early.remove(at: index).attributes
  }

  private mutating func updateEarly(_ id: UUID, _ change: (inout EarlyCallAttributes) -> Void) {
    guard !hasEnded(id) else { return }
    var attributes = takeEarly(id) ?? EarlyCallAttributes()
    change(&attributes)
    early.append((id: id, attributes: attributes))
    if early.count > Self.earlyLimit { early.removeFirst(early.count - Self.earlyLimit) }
  }
}

/// What the session must do after one of CallKit's moments.
struct SessionPlan: Equatable {
  /// Write the current call's configuration (category, mode, rate).
  var writeConfiguration = false
  /// Put the current call's wanted route on the active session.
  var writeRoute = false
  /// Turn WebRTC's audio unit on (true) or off (false); nil leaves it as it is.
  var audioEnabled: Bool? = nil
  /// Turn WebRTC's audio unit off before `audioEnabled` turns it on, so it starts
  /// again on the session CallKit has just activated.
  var restartAudio = false
  /// Give the session back to the system's default category and mode.
  var returnToSystemDefault = false
}
