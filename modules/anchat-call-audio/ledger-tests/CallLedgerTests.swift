import Foundation
import XCTest

@testable import CallLedger

final class CallLedgerTests: XCTestCase {
  private let a = UUID()
  private let b = UUID()

  // MARK: - A deactivation never forgets a call

  /// End & Accept over a phone call, with a deactivation CallKit still owed from the
  /// call before: it lands after the answer and before the activation. The answered
  /// call stays, its configuration stays, and the activation starts its audio.
  func testAnOwedDeactivationAfterTheAnswerKeepsTheCall() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    _ = ledger.callEnded(a)  // its deactivation is owed

    let answer = ledger.configureForCall(b)
    XCTAssertTrue(answer.writeConfiguration)
    let owed = ledger.didDeactivate()
    XCTAssertFalse(owed.returnToSystemDefault)
    XCTAssertEqual(owed.audioEnabled, false)
    XCTAssertNotNil(ledger.record(b))

    let activation = ledger.didActivate()
    XCTAssertEqual(activation.audioEnabled, true)
    XCTAssertFalse(activation.writeConfiguration)
    XCTAssertEqual(ledger.currentID, b)
  }

  /// The same order with no JavaScript at all (answered natively, never prepared).
  func testACallJavaScriptNeverPreparedSurvivesADeactivation() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    XCTAssertFalse(ledger.didDeactivate().returnToSystemDefault)
    XCTAssertEqual(ledger.record(a)?.desired, .earpiece)
    XCTAssertEqual(ledger.didActivate().audioEnabled, true)
  }

  /// A deactivation that never comes: the next call's audio starts on the session
  /// CallKit still holds active.
  func testAConfigureOnAnActiveSessionStartsTheCallsAudio() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    _ = ledger.callEnded(a)
    let plan = ledger.configureForCall(b)
    XCTAssertEqual(plan, SessionPlan(writeConfiguration: true, writeRoute: true, audioEnabled: true))
  }

  // MARK: - A session marked active

  func testAFirstActivationStartsTheAudioWithoutARestart() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    let plan = ledger.didActivate()
    XCTAssertEqual(plan.audioEnabled, true)
    XCTAssertFalse(plan.restartAudio)
    XCTAssertTrue(ledger.activatedForCurrent)
  }

  /// CallKit activates again with no deactivation in between: the audio unit may
  /// run on what was not an active session, so it is restarted.
  func testASecondActivationWithNoDeactivationRestartsTheAudio() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    let again = ledger.didActivate()
    XCTAssertEqual(again.audioEnabled, true)
    XCTAssertTrue(again.restartAudio)
  }

  /// A configure on a session still marked active (its deactivation owed) starts
  /// the audio there; CallKit's real activation then restarts it, and only from
  /// then may the ringback play.
  func testAConfigureOnAStaleSessionThenTheRealActivation() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    _ = ledger.callEnded(a)

    let configure = ledger.configureForCall(b)
    XCTAssertEqual(configure.audioEnabled, true)
    XCTAssertFalse(ledger.activatedForCurrent)

    let activation = ledger.didActivate()
    XCTAssertTrue(activation.restartAudio)
    XCTAssertEqual(activation.audioEnabled, true)
    XCTAssertTrue(ledger.activatedForCurrent)
  }

  func testADeactivationEndsTheActivationForTheCall() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    _ = ledger.didDeactivate()
    XCTAssertFalse(ledger.activatedForCurrent)
    XCTAssertFalse(ledger.didActivate().restartAudio)
  }

  // MARK: - Hold

  /// Hold & Accept of a phone call over a call JavaScript never prepared: the record
  /// and its route are kept through the hold, the deactivation and the resume.
  func testHoldAndResumeOfAnUnpreparedCallKeepsItsRecord() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    ledger.updateCurrent { $0.desired = .speaker }  // chosen in CallKit's own UI

    XCTAssertEqual(ledger.callHeld(a, true), SessionPlan())
    XCTAssertFalse(ledger.didDeactivate().returnToSystemDefault)
    XCTAssertEqual(ledger.record(a)?.held, true)

    _ = ledger.callHeld(a, false)
    let activation = ledger.didActivate()
    XCTAssertEqual(activation.audioEnabled, true)
    XCTAssertTrue(activation.writeRoute)
    XCTAssertEqual(ledger.record(a)?.desired, .speaker)
  }

  /// An activation while every call is held still belongs to the newest one: CallKit
  /// activates only for a call that is not held, so the resume was missed.
  func testAnActivationWithEveryCallHeldStartsTheNewest() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.callHeld(a, true)
    XCTAssertEqual(ledger.currentID, a)
    XCTAssertEqual(ledger.didActivate().audioEnabled, true)
  }

  /// The current call is the newest one not held.
  func testTheCurrentCallIsTheNewestNotHeld() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.configureForCall(b)
    XCTAssertEqual(ledger.currentID, b)
    _ = ledger.callHeld(b, true)
    XCTAssertEqual(ledger.currentID, a)
  }

  // MARK: - The end of a call

  func testEndThenDeactivateReturnsToTheDefaultAtTheDeactivation() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    let end = ledger.callEnded(a)
    XCTAssertEqual(end, SessionPlan(audioEnabled: false, returnToSystemDefault: false))
    XCTAssertTrue(ledger.didDeactivate().returnToSystemDefault)
  }

  func testDeactivateThenEndReturnsToTheDefaultAtTheEnd() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    XCTAssertFalse(ledger.didDeactivate().returnToSystemDefault)
    XCTAssertTrue(ledger.callEnded(a).returnToSystemDefault)
    XCTAssertTrue(ledger.isEmpty)
  }

  /// End & Accept between two of our calls: the end of the first leaves the second
  /// alone, whichever comes first.
  func testEndingOneCallLeavesTheOther() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    _ = ledger.configureForCall(b)
    XCTAssertEqual(ledger.callEnded(a), SessionPlan())
    XCTAssertEqual(ledger.currentID, b)
    XCTAssertFalse(ledger.didDeactivate().returnToSystemDefault)
  }

  func testAnEndOfAnUnknownCallChangesNothing() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    XCTAssertEqual(ledger.callEnded(b), SessionPlan())
    XCTAssertNotNil(ledger.record(a))
  }

  /// A ring ended natively (declined, superseded, for another account), or a call
  /// ended twice: nothing of the session is touched, which may be a recording's.
  func testAnEndOfAnUnknownCallOnAnEmptyLedgerChangesNothing() {
    var ledger = CallLedger()
    XCTAssertEqual(ledger.callEnded(a), SessionPlan())
    _ = ledger.configureForCall(b)
    _ = ledger.didActivate()
    _ = ledger.callEnded(b)
    _ = ledger.didDeactivate()
    XCTAssertEqual(ledger.callEnded(b), SessionPlan())
  }

  // MARK: - An end that arrives before the start or answer

  /// An outgoing call ended within CallKit's start latency: the end is posted at
  /// once, the start only when CallKit performs it. Nothing is registered or
  /// configured, an activation CallKit may still send starts no audio, and its
  /// deactivation gives the session back to the system default.
  func testAnEndBeforeTheStartRegistersNothing() {
    var ledger = CallLedger()
    XCTAssertEqual(ledger.callEnded(a), SessionPlan())
    XCTAssertEqual(ledger.configureForCall(a), SessionPlan())
    XCTAssertTrue(ledger.isEmpty)
    XCTAssertNil(ledger.record(a))
    XCTAssertEqual(ledger.didActivate(), SessionPlan())
    XCTAssertTrue(ledger.didDeactivate().returnToSystemDefault)
  }

  /// Answer tapped as the caller gives up, on a session still active for the call
  /// before (its deactivation owed): the late answer starts no audio there, and the
  /// owed deactivation gives the session back to the system default.
  func testAnAnswerAfterTheEndLeavesTheSessionToTheDefault() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(b)
    _ = ledger.didActivate()
    XCTAssertEqual(ledger.callEnded(b), SessionPlan(audioEnabled: false, returnToSystemDefault: false))

    XCTAssertEqual(ledger.callEnded(a), SessionPlan())
    XCTAssertEqual(ledger.configureForCall(a), SessionPlan())
    XCTAssertTrue(ledger.isEmpty)
    XCTAssertTrue(ledger.didDeactivate().returnToSystemDefault)
  }

  /// The usual order is unchanged: the start configures, the end removes the call
  /// and stops its audio, and the deactivation gives the session back.
  func testAStartBeforeTheEndIsUnchanged() {
    var ledger = CallLedger()
    XCTAssertEqual(ledger.configureForCall(a), SessionPlan(writeConfiguration: true))
    XCTAssertNotNil(ledger.record(a))
    XCTAssertEqual(ledger.didActivate(), SessionPlan(audioEnabled: true))
    XCTAssertEqual(ledger.callEnded(a), SessionPlan(audioEnabled: false, returnToSystemDefault: false))
    XCTAssertTrue(ledger.hasEnded(a))
    XCTAssertTrue(ledger.didDeactivate().returnToSystemDefault)
  }

  /// What JavaScript says of a call after its end is dropped, not kept aside.
  func testAttributesAfterTheEndAreNotKept() {
    var ledger = CallLedger()
    _ = ledger.callEnded(a)
    XCTAssertFalse(ledger.setType(a, isVideo: true))
    XCTAssertFalse(ledger.setRoute(a, .speaker))
    XCTAssertFalse(ledger.setRingback(a, wanted: true))
    XCTAssertTrue(ledger.early.isEmpty)
  }

  /// Only the latest ends are kept, each once (a call is often ended twice: by
  /// CallKit's own action and by the report from JavaScript).
  func testTheEndedCallsAreBounded() {
    var ledger = CallLedger()
    let ids = (0..<(CallLedger.endedLimit + 2)).map { _ in UUID() }
    ids.forEach { _ = ledger.callEnded($0) }
    _ = ledger.callEnded(ids.last!)
    XCTAssertEqual(ledger.ended, Array(ids.suffix(CallLedger.endedLimit)))
    XCTAssertFalse(ledger.hasEnded(ids[0]))
    XCTAssertTrue(ledger.hasEnded(ids[2]))
  }

  /// A provider reset forgets the calls, not which ones ended.
  func testAResetKeepsTheEndedCalls() {
    var ledger = CallLedger()
    _ = ledger.callEnded(a)
    _ = ledger.providerReset()
    XCTAssertEqual(ledger.configureForCall(a), SessionPlan())
    XCTAssertTrue(ledger.isEmpty)
  }

  func testAResetOnAnEmptyLedgerChangesNothing() {
    var ledger = CallLedger()
    ledger.setRingback(a, wanted: true)
    XCTAssertEqual(ledger.providerReset(), SessionPlan())
    XCTAssertTrue(ledger.early.isEmpty)
  }

  func testAProviderResetForgetsEveryCall() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.configureForCall(b)
    ledger.setRingback(UUID(), wanted: true)
    let plan = ledger.providerReset()
    XCTAssertTrue(ledger.isEmpty)
    XCTAssertTrue(ledger.early.isEmpty)
    XCTAssertEqual(plan, SessionPlan(audioEnabled: false, returnToSystemDefault: true))
  }

  func testAnActivationWithNoCallStartsNoAudio() {
    var ledger = CallLedger()
    XCTAssertEqual(ledger.didActivate(), SessionPlan())
  }

  // MARK: - What JavaScript says

  /// Said before CallKit started the call, it becomes the call's record.
  func testEarlyAttributesBecomeTheRecord() {
    var ledger = CallLedger()
    XCTAssertFalse(ledger.setType(a, isVideo: true))
    XCTAssertFalse(ledger.setRoute(a, .earpiece))
    XCTAssertFalse(ledger.setRingback(a, wanted: true))
    _ = ledger.configureForCall(a)
    let record = ledger.record(a)
    XCTAssertEqual(record?.isVideo, true)
    XCTAssertEqual(record?.desired, .earpiece)
    XCTAssertEqual(record?.ringbackWanted, true)
    XCTAssertTrue(ledger.early.isEmpty)
  }

  func testAnEarlyVideoTypeDefaultsToTheSpeaker() {
    var ledger = CallLedger()
    ledger.setType(a, isVideo: true)
    _ = ledger.configureForCall(a)
    XCTAssertEqual(ledger.record(a)?.desired, .speaker)
  }

  /// A type change resets the route to the type's default; the same type keeps a
  /// route already chosen.
  func testTheTypeResetsTheRouteOnlyWhenItChanges() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    ledger.setRoute(a, .speaker)
    XCTAssertTrue(ledger.setType(a, isVideo: false))
    XCTAssertEqual(ledger.record(a)?.desired, .speaker)
    ledger.setType(a, isVideo: true)
    XCTAssertEqual(ledger.record(a)?.desired, .speaker)
    ledger.setType(a, isVideo: false)
    XCTAssertEqual(ledger.record(a)?.desired, .earpiece)
  }

  func testEarlyAttributesAreBounded() {
    var ledger = CallLedger()
    let ids = (0..<(CallLedger.earlyLimit + 2)).map { _ in UUID() }
    ids.forEach { ledger.setRingback($0, wanted: true) }
    XCTAssertEqual(ledger.early.map(\.id), Array(ids.suffix(CallLedger.earlyLimit)))
  }

  func testAnEndDropsEarlyAttributes() {
    var ledger = CallLedger()
    ledger.setRingback(a, wanted: true)
    ledger.setRingback(b, wanted: true)
    _ = ledger.callEnded(a)
    XCTAssertEqual(ledger.early.map(\.id), [b])
  }

  func testAHeadsetRateBelongsToTheCall() {
    var ledger = CallLedger()
    _ = ledger.configureForCall(a)
    _ = ledger.didActivate()
    ledger.updateCurrent { $0.heldSampleRate = 24_000 }
    _ = ledger.callHeld(a, true)
    _ = ledger.didDeactivate()
    XCTAssertEqual(ledger.record(a)?.heldSampleRate, 24_000)
    _ = ledger.callEnded(a)
    _ = ledger.configureForCall(b)
    XCTAssertNil(ledger.current?.heldSampleRate)
  }
}
