/**
 * Expo config plugin: injects PushKit + CallKit native bridging into
 * AppDelegate.swift + bridging header for VoIP push notification support.
 *
 * Without these native AppDelegate methods, iOS PushKit credentials are
 * never delivered, CallKit background incoming-call ring fails, and the
 * app cannot wake from killed state on incoming calls — the cold-start
 * VoIP push delivery race the react-native-voip-push-notification README
 * documents.
 *
 * Replaces the manual-edit pattern that was previously hand-applied to
 * `ios/AnChatDev/AppDelegate.swift`. That approach didn't survive
 * `expo prebuild --clean` because `ios/` is gitignored, so every clean
 * prebuild silently broke VoIP push until the dev remembered to re-apply.
 * This plugin makes the edits idempotent across every prebuild.
 *
 * Bridging header reference (SWIFT_OBJC_BRIDGING_HEADER build setting) is
 * already configured by the Expo Swift template — we only need to ensure
 * the header FILE has the PushKit/CallKit Obj-C imports.
 */

/** @typedef {import("@expo/config-plugins").ConfigPlugin} ConfigPlugin */
// Import via `expo/config-plugins` (re-export from the direct `expo` dep), NOT the
// standalone `@expo/config-plugins`: under pnpm the latter is not hoisted to root
// node_modules, so a bare `require` from this /plugins/ file fails when the gradle
// `expo-constants:createExpoConfig` task loads it outside the expo-CLI resolver.
const { withAppDelegate, withDangerousMod } = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");

// =============================================================================
// AppDelegate.swift injections — anchor strings + markers for idempotency
// =============================================================================

// 1. Imports — anchor on the `import Expo` line, append what the delegate needs:
//    PushKit for the registry, AnchatNotify (the notification directory) and os
//    (os.Logger) for naming the caller, CryptoKit for a group ring's CallKit UUID. Each is checked on its own so a project
//    prebuilt with an earlier set gains the new ones.
const IMPORT_ANCHOR = "import Expo\n";
// AnchatNotify is one of our Expo modules: from SDK 57 the generated ExpoModulesProvider.swift, in
// the same target, imports every module `internal`, and Swift refuses two files importing one
// module at different implicit access levels ("ambiguous implicit access level"). So ours says
// `internal` too; a project prebuilt with the bare import has it rewritten below.
const NOTIFY_IMPORT = "internal import AnchatNotify";
const BARE_NOTIFY_IMPORT = "\nimport AnchatNotify\n";
const REQUIRED_IMPORTS = ["import PushKit", NOTIFY_IMPORT, "import os", "import CryptoKit"];

// 2. Class signature — add PKPushRegistryDelegate conformance.
const CLASS_SIG_ANCHOR = "class AppDelegate: ExpoAppDelegate {";
const CLASS_SIG_INJECTION = "class AppDelegate: ExpoAppDelegate, PKPushRegistryDelegate {";
const CLASS_SIG_MARKER = "PKPushRegistryDelegate";

// 3. voipRegistry property — held to keep the registry alive across iOS callbacks.
const PROPERTY_ANCHOR = "var window: UIWindow?\n";
const PROPERTY_INJECTION = `var window: UIWindow?

  // Held so the PushKit registry doesn't get released before iOS delivers
  // credentials / pushes. Without this strong reference iOS silently
  // discards the registration and the \`register\` event never fires.
  private var voipRegistry: PKPushRegistry?
`;
const PROPERTY_MARKER = "private var voipRegistry: PKPushRegistry?";

// 4. PKPushRegistry registration inside didFinishLaunchingWithOptions.
//    Anchor: the `return super.application(...)` line — we inject ABOVE it.
const REGISTRATION_ANCHOR =
  "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)";
const REGISTRATION_INJECTION = `    // VoIP / PushKit registration — performed natively here (not from JS) so
    // that the PushKit credentials delivery callback is wired before iOS
    // tries to deliver them. Doing it from JS is too slow on cold-start
    // and the \`register\` event never fires, leaving the device unregisterable
    // for VoIP push (which is what makes background incoming-call ring work
    // via CallKit). See react-native-voip-push-notification README.
    // The CallKit module, made now. Under the new architecture
    // RNCallKeep is created only when JS first reaches it, seconds after a cold
    // launch from a VoIP push: until then the CXProvider has no delegate, so an
    // Answer tapped meanwhile reaches nobody, and the report of the ring is
    // dropped (its event queue does not exist yet). RNCallKeep is a singleton
    // (allocWithZone), so the bridge's module later is this same object, and its
    // init keeps the queued events.
    _ = RNCallKeep()

    let registry = PKPushRegistry(queue: DispatchQueue.main)
    registry.delegate = self
    registry.desiredPushTypes = [.voIP]
    self.voipRegistry = registry
    RNVoipPushNotificationManager.voipRegistration()

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)`;
const REGISTRATION_MARKER = "RNVoipPushNotificationManager.voipRegistration()";

// 5. The 3 PKPushRegistryDelegate methods — appended before the AppDelegate
//    class's closing brace. We locate the brace by finding the closing `}`
//    immediately before `class ReactNativeDelegate` (the next top-level class
//    in the Expo template).
const DELEGATE_METHODS = `
  // MARK: - PKPushRegistryDelegate (VoIP / PushKit)

  // Called when PushKit hands us the device's VoIP token. Forward to RN
  // bridge — RNVoipPushNotificationManager caches the token and emits a
  // \`register\` event when the JS bridge is ready, which CallKeepService
  // listens for in src/calling/native/CallKeepService.ts.
  public func pushRegistry(
    _ registry: PKPushRegistry,
    didUpdate pushCredentials: PKPushCredentials,
    for type: PKPushType
  ) {
    // Swift bridges +[RNVoipPushNotificationManager
    // didUpdatePushCredentials:forType:] as \`didUpdate(_:forType:)\` —
    // Swift importer drops the redundant "PushCredentials" label since
    // the parameter type is already PKPushCredentials.
    RNVoipPushNotificationManager.didUpdate(pushCredentials, forType: type.rawValue)
  }

  // Apple invalidated the token. Nothing to do natively — the next push
  // attempt will fail with HTTP 410 which the server's PushSendV2 cleanup
  // already DELETEs from the push_devices table.
  public func pushRegistry(
    _ registry: PKPushRegistry,
    didInvalidatePushTokenFor type: PKPushType
  ) {
    NSLog("[AppDelegate] PushKit token invalidated for type=%@", type.rawValue)
  }

  // Called when a VoIP push arrives. iOS 13+ HARD
  // REQUIREMENT: every VoIP push MUST be reported to CallKit
  // (RNCallKeep.reportNewIncomingCall) before the completion handler fires, or
  // iOS terminates the app. So every branch below reports, and the ones that
  // must not ring end the call again inside the report's completion.
  //
  // The push is a topic wake: \`{v, type: "ring", t, r}\`.
  // It names no account and no call. The tag \`t\` names the account on this phone
  // (PushTagStore, the table the app writes); \`r\` is the call, sealed for THIS
  // device under a ring key the account handed the caller with its doors, opened
  // here with the account's ring keys and this device's mailbox from its
  // notification directory (RingSeal, CryptoKit ChaCha20-Poly1305; JS may not be
  // running). Four outcomes, each logged by name, never with an id or a name:
  //   - opened: reported at once under the call's CallKit UUID with the caller's
  //     name from the directory; the opened fields ride to JS in the payload;
  //   - opened but older than STALE_INVITE_MS: reported and ended (unanswered),
  //     \`ring.stale\`: it never rings; the app records the missed call when it pulls;
  //   - the tag table or the directory cannot be read and protected data is not
  //     available (no unlock since boot): reported with no name (lockedCaller) under the
  //     ring's locked UUID, \`ring.unopened_locked\`; after the unlock the app
  //     pulls, finds the \`call.ring\` whose r_hash matches and names the call;
  //   - anything else (an unknown tag, no key opens it, a malformed seal):
  //     reported and ended at once (failed), \`ring.unopened\`.
  //
  // Each outcome is also traced (RingTrace, the last 20, names only) before the report, for the
  // app to log at its next start or foreground: a ring ended here unseen looks to the app like
  // a push that never came. The trace never holds up the report.
  //
  // The raw push also goes to RNVoipPushNotificationManager, so a running JS
  // sees \`t\` and \`r\` (the in-app path opens \`r\` itself, ringSeal.ts).
  public func pushRegistry(
    _ registry: PKPushRegistry,
    didReceiveIncomingPushWith payload: PKPushPayload,
    for type: PKPushType,
    completion: @escaping () -> Void
  ) {
    // Swift bridges +[RNVoipPushNotificationManager
    // didReceiveIncomingPushWithPayload:forType:] as
    // \`didReceiveIncomingPush(with:forType:)\` — Swift importer renames
    // \`WithPayload\` → \`with\` label following the modern "with:" convention.
    RNVoipPushNotificationManager.didReceiveIncomingPush(with: payload, forType: type.rawValue)

    let dict = payload.dictionaryPayload
    let tag = (dict["t"] as? String) ?? ""
    let rText = (dict["r"] as? String) ?? ""
    guard (dict["type"] as? String) == "ring",
      let r = Data(base64Encoded: rText), r.count == RingSeal.sealedBytes
    else {
      AppDelegate.pushKitLog.error("ring.unopened: the VoIP push is not a ring with a 797-byte seal")
      RingTrace.append("ring.unopened", reason: "no_seal")
      reportUnringable(reason: 1, completion: completion)
      return
    }

    let ring: RingOpening = openRing(tag: tag, r: r)
    switch ring {
    case .locked(let why):
      AppDelegate.pushKitLog.error("ring.unopened_locked: \\(why, privacy: .public)")
      RingTrace.append("ring.unopened_locked")
      var info = dict
      info["ringState"] = "unopened_locked"
      info["callKind"] = "p2p"
      info["hasVideo"] = false
      let lockedUUID = RingSeal.lockedCallUUID(r: r)
      info["callId"] = lockedUUID
      RNCallKeep.reportNewIncomingCall(
        lockedUUID,
        handle: lockedUUID,
        handleType: "generic",
        hasVideo: false,
        localizedCallerName: AppDelegate.lockedCaller,
        supportsHolding: true,
        supportsDTMF: true,
        supportsGrouping: true,
        supportsUngrouping: true,
        fromPushKit: true,
        payload: info,
        withCompletionHandler: completion
      )
    case .unopened(let why, let code):
      AppDelegate.pushKitLog.error("ring.unopened: \\(why, privacy: .public)")
      if code == "push.tag_unknown" {
        RingTrace.append(code)
      } else {
        RingTrace.append("ring.unopened", reason: code)
      }
      reportUnringable(reason: 1, completion: completion)
    case .opened(let opened, let account, let directory):
      let callId = opened.callId
      let callerUserId = opened.callerUserId
      let mesh = opened.callKind == "mesh"
      // A ring into a group call: the one who added this person, "with"
      // the others already in the call ("A · with B", "A · with B +1"), named from
      // the same directory.
      let adderName = callerDisplayName(directory: directory, userId: callerUserId)
      let callerName: String = {
        // With names hidden the others go unnamed too: the app alone.
        guard mesh, adderName != AppDelegate.hiddenCaller else { return adderName }
        let others = opened.partyUserIds.filter { $0 != callerUserId && $0 != account }
        guard let first = others.first else { return adderName }
        let firstName = callerDisplayName(directory: directory, userId: first)
        let more = others.count > 1 ? " +\\(others.count - 1)" : ""
        return "\\(adderName) · with \\(firstName)\\(more)"
      }()
      // Which ring this is. A 1:1 call's CallKit UUID is its call
      // id. A group call keeps its id across re-invitations and CallKit remembers a
      // UUID the user declined, so each ring of one is reported under its own:
      // derived from the call id and the invitation (the seal's ring_id).
      let ringId = mesh ? opened.ringId : ""
      let callUUID = ringId.isEmpty ? callId : AppDelegate.meshRingCallUUID(callId: callId, ringId: ringId)
      // The opened fields, in the names the app has always read a call push by.
      // \`recipientUserId\` is the account the tag mapped to HERE, on this phone: no wake
      // carries an account (every wake by tag), and none is ever read from one.
      var info = dict
      info["callId"] = callId
      info["callerUserId"] = callerUserId
      info["callerDeviceId"] = opened.callerDeviceId
      info["recipientUserId"] = account
      info["hasVideo"] = opened.hasVideo
      info["callKind"] = opened.callKind
      info["timestamp"] = NSNumber(value: opened.startedAtMs)
      info["startedAt"] = mesh ? opened.ringId : AppDelegate.isoMillis(opened.startedAtMs)
      if !opened.partyUserIds.isEmpty { info["partyUserIds"] = opened.partyUserIds.joined(separator: ",") }
      info["ringDepositId"] = opened.ringDepositId
      info["ringState"] = "opened"
      // A ring opened after the stale window never rings. ONE rule on both
      // platforms (Android's CallNotifications.ringStaleness): the seal's start
      // against the server's second the wake was sent at (\`ts\`), with a bound into the future
      // (a start stamped ahead of the send is no ring either), and this phone's clock as a bound
      // on how old the push is. A wake with no \`ts\` is judged stale.
      let sentS: Int64? = (dict["ts"] as? NSNumber).map { $0.int64Value }
      let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
      let staleness = AppDelegate.ringStaleness(startedAtMs: opened.startedAtMs, sentS: sentS, nowMs: nowMs)
      let stale = staleness != nil
      if let why = staleness {
        // \`ring.clock_skew\`: the server's second says fresh, this phone's clock says too old.
        // A notice, not info: a device log capture shows it.
        AppDelegate.pushKitLog.notice("\\(why, privacy: .public): reported and ended unanswered")
      }
      RingTrace.append(staleness ?? "rang")
      let reported: () -> Void = stale
        ? {
          // 3 = CXCallEndedReason.unanswered (RNCallKeep's numbering).
          RNCallKeep.endCall(withUUID: callUUID, reason: 3)
          completion()
        }
        : completion
      // "Show in notifications: Nothing": the handle names nobody either, the call's own id
      // (the app's \`callKitIdentity\` gives CallKit the same).
      let namesShown = NotificationShown.namesShown(onProblem: { reason in AppDelegate.pushKitLog.fault("\\(reason, privacy: .public)") })
      RNCallKeep.reportNewIncomingCall(
        callUUID,
        // The stable id, not a display string: CallKit keeps recents by handle.
        handle: (callerUserId.isEmpty || !namesShown) ? callId : callerUserId,
        handleType: "generic",
        hasVideo: opened.hasVideo,
        localizedCallerName: callerName,
        supportsHolding: true,
        supportsDTMF: true,
        supportsGrouping: true,
        supportsUngrouping: true,
        fromPushKit: true,
        payload: info,
        withCompletionHandler: reported
      )
    }
  }

  // What a ring push opened to. Not opened is two facts: the phone has not been
  // unlocked since boot (the stores are protected until then), or it did not open (why, for
  // the log; a fixed word, for the trace).
  private enum RingOpening {
    case opened(RingSeal.Opened, account: String, directory: NotificationDirectory)
    case locked(String)
    case unopened(String, code: String)
  }

  private func openRing(tag: String, r: Data) -> RingOpening {
    // Before the first unlock since boot the tag table, the directory and their
    // keychain keys (AfterFirstUnlock) cannot be read: protected data is not
    // available. A read that fails while it IS available is a failure, not a lock.
    let lockedNow = !UIApplication.shared.isProtectedDataAvailable
    guard !tag.isEmpty else { return .unopened("the ring carries no tag", code: "no_tag") }
    let account: String
    do {
      guard let found = try PushTagStore.account(forTag: tag) else {
        return .unopened(
          "push.tag_unknown: the ring's tag names no account on this phone", code: "push.tag_unknown")
      }
      account = found
    } catch {
      let why = "push.tag_store_unreadable: \\(String(describing: error))"
      return lockedNow ? .locked(why) : .unopened(why, code: "tag_store_unreadable")
    }
    let directory: NotificationDirectory
    do {
      directory = try NotificationDirectory.load(accountId: account)
    } catch {
      let why = "directory: \\(String(describing: error))"
      return lockedNow ? .locked(why) : .unopened(why, code: "directory_unreadable")
    }
    guard let mailboxId = directory.ringMailboxId, !directory.ringKeys.isEmpty else {
      return .unopened("the directory holds no ring keys or no mailbox", code: "no_ring_keys")
    }
    let keys = directory.ringKeys.map {
      RingSeal.Key(peerUserId: $0.peerUserId, key: $0.key, generation: $0.generation)
    }
    do {
      let opened = try RingSeal.open(r: r, mailboxId: mailboxId, keys: keys)
      guard opened.phase == "start" else {
        return .unopened("a VoIP push carries a seal of phase end", code: "phase_end")
      }
      // A ring START under the account's own ring key names the account as its caller: the own
      // key carries only the ring's end between this account's devices (\`call.taken\`). It never
      // rings (the JS rule: CallManager drops an invite the active user authored).
      // MUTATION: taken — this account's own device rings itself.
      guard opened.callerUserId != account else {
        return .unopened(
          "ring.own_account_start: a ring start under the account's own key", code: "own_account_start")
      }
      return .opened(opened, account: account, directory: directory)
    } catch {
      return .unopened(String(describing: error), code: "not_opened")
    }
  }

  // A VoIP push that must not ring is still reported (the iOS rule), under a fresh
  // UUID with no name, and ended inside the report's completion.
  private func reportUnringable(reason: Int32, completion: @escaping () -> Void) {
    let uuid = UUID().uuidString.lowercased()
    RNCallKeep.reportNewIncomingCall(
      uuid,
      handle: uuid,
      handleType: "generic",
      hasVideo: false,
      localizedCallerName: AppDelegate.unnamedCaller,
      supportsHolding: false,
      supportsDTMF: false,
      supportsGrouping: false,
      supportsUngrouping: false,
      fromPushKit: true,
      payload: nil,
      withCompletionHandler: {
        // 1 = CXCallEndedReason.failed (RNCallKeep's numbering).
        RNCallKeep.endCall(withUUID: uuid, reason: reason)
        completion()
      }
    )
  }

  // Mirrors STALE_INVITE_MS (src/calling/managers/constants.ts).
  private static let staleInviteMs: Int64 = 60_000
  // How far ahead of the server's send a ring's start may be stamped (the caller's clock runs
  // ahead): past it the ring is refused as stale.
  private static let ringFutureBoundMs: Int64 = 60_000

  // Why a ring must not ring, or nil when it may: the same rule, the same
  // names, as Android's \`CallNotifications.ringStaleness\`.
  static func ringStaleness(startedAtMs: Int64, sentS: Int64?, nowMs: Int64) -> String? {
    guard let sentS = sentS else { return "ring.stale_no_server_second" }
    let sentMs = sentS * 1000
    let ageMs = sentMs - startedAtMs
    if ageMs > staleInviteMs { return "ring.stale" }
    if ageMs < -ringFutureBoundMs { return "ring.stale_future" }
    if nowMs - sentMs > staleInviteMs { return "ring.clock_skew" }
    return nil
  }

  private static func isoMillis(_ ms: Int64) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))
  }

  // The caller's name for CallKit, from the notification directory of the account
  // the ring is for: read HERE, natively and synchronously, because the call must
  // be reported before the push handler returns and JS may not be running. No name
  // (an unknown caller) is not an error to hide: the call still rings, as "AnChat
  // call", and the reason is logged (never a name). CallManager later puts the
  // profile name on CallKit (CallKeepService.updateDisplay).
  private func callerDisplayName(directory: NotificationDirectory, userId: String) -> String {
    // "Show in notifications: Nothing": CallKit names the app, never the caller.
    guard NotificationShown.namesShown(onProblem: { reason in AppDelegate.pushKitLog.fault("\\(reason, privacy: .public)") }) else {
      return AppDelegate.hiddenCaller
    }
    if let name = directory.userName(userId) { return name }
    AppDelegate.pushKitLog.error("call unnamed: the directory has no name for the caller")
    return AppDelegate.unnamedCaller
  }

  // The CallKit UUID of one ring of a group call: the first 16 bytes of
  // SHA-256(label || 0x00 || lower-case call id || 0x00 || ring id), version 8 and
  // the RFC 9562 variant, lower case. Mirrors meshRingUuid in
  // src/calling/native/callKitRing.ts; tests/vectors/callkit-mesh-ring-uuid.json
  // holds both to the same answers. Never change one without the other.
  static func meshRingCallUUID(callId: String, ringId: String) -> String {
    var input = Data("anchat-callkit-mesh-ring-v1".utf8)
    input.append(0)
    input.append(Data(callId.lowercased().utf8))
    input.append(0)
    input.append(Data(ringId.utf8))
    var b = Array(SHA256.hash(data: input).prefix(16))
    b[6] = (b[6] & 0x0f) | 0x80
    b[8] = (b[8] & 0x3f) | 0x80
    let uuid = UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                           b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    return uuid.uuidString.lowercased()
  }

  private static let pushKitLog = os.Logger(subsystem: "io.anchat.pushkit", category: "call")
  private static let unnamedCaller = "AnChat call"
  // The caller CallKit shows with "Show in notifications: Nothing".
  private static let hiddenCaller = "AnChat"
  // A ring the phone could not open before its first unlock since boot.
  private static let lockedCaller = "Incoming call"
`;
const DELEGATE_METHODS_MARKER = "// MARK: - PKPushRegistryDelegate (VoIP / PushKit)";

// =============================================================================
// Bridging header — PushKit/CallKit Obj-C imports
// =============================================================================

const BRIDGING_HEADER_IMPORTS = `//
// PushKit + CallKit native bridges so AppDelegate.swift can wire VoIP push
// reception and CallKit incoming-call display in killed/background state.
// Required because react-native-voip-push-notification + react-native-callkeep
// expect AppDelegate-level delegate methods that the JS bridge cannot install
// before iOS calls them (cold-start VoIP push delivery race).

#import <RNVoipPushNotification/RNVoipPushNotificationManager.h>
#import <RNCallKeep/RNCallKeep.h>
`;
const BRIDGING_HEADER_MARKER = "RNVoipPushNotification/RNVoipPushNotificationManager.h";

// =============================================================================
// AppDelegate.swift mutation
// =============================================================================

/**
 * Apply all five AppDelegate.swift injections idempotently. Each injection is
 * guarded by a marker check — running this on an already-modified file is a
 * no-op.
 *
 * @param {string} contents - current AppDelegate.swift contents
 * @returns {string} modified contents
 */
function modifyAppDelegate(contents) {
  let result = contents;

  // 1. imports (a bare import of our module first becomes `internal`, see NOTIFY_IMPORT)
  // MUTATION: the bare import kept — the SDK 57 build fails on an ambiguous access level.
  result = result.replace(BARE_NOTIFY_IMPORT, "\n" + NOTIFY_IMPORT + "\n");
  const missingImports = REQUIRED_IMPORTS.filter(line => !result.includes(line + "\n"));
  if (missingImports.length > 0) {
    if (!result.includes(IMPORT_ANCHOR)) {
      throw new Error(
        "[withPushKitAppDelegate] anchor not found: 'import Expo' — Expo template changed?",
      );
    }
    result = result.replace(IMPORT_ANCHOR, IMPORT_ANCHOR + missingImports.join("\n") + "\n");
  }

  // 2. PKPushRegistryDelegate conformance
  if (!result.includes(CLASS_SIG_MARKER)) {
    if (!result.includes(CLASS_SIG_ANCHOR)) {
      throw new Error(
        "[withPushKitAppDelegate] anchor not found: AppDelegate class signature — Expo template changed?",
      );
    }
    result = result.replace(CLASS_SIG_ANCHOR, CLASS_SIG_INJECTION);
  }

  // 3. voipRegistry property
  if (!result.includes(PROPERTY_MARKER)) {
    if (!result.includes(PROPERTY_ANCHOR)) {
      throw new Error(
        "[withPushKitAppDelegate] anchor not found: 'var window: UIWindow?' — Expo template changed?",
      );
    }
    result = result.replace(PROPERTY_ANCHOR, PROPERTY_INJECTION);
  }

  // 4. PKPushRegistry registration in didFinishLaunchingWithOptions
  if (!result.includes(REGISTRATION_MARKER)) {
    if (!result.includes(REGISTRATION_ANCHOR)) {
      throw new Error(
        "[withPushKitAppDelegate] anchor not found: 'return super.application(application, didFinishLaunchingWithOptions: launchOptions)' — Expo template changed?",
      );
    }
    result = result.replace(REGISTRATION_ANCHOR, REGISTRATION_INJECTION);
  }

  // 5. Delegate methods — appended before AppDelegate's closing brace, which
  //    is the last `}` before `class ReactNativeDelegate` (the next top-level
  //    class in the Expo template).
  //    A file that already holds the delegate, in an older version, is not
  //    rewritten by a marker check: it would build the old delegate without a
  //    word (a group ring's CallKit UUID lives in it). Said instead.
  if (result.includes(DELEGATE_METHODS_MARKER) && !result.includes(DELEGATE_METHODS)) {
    throw new Error(
      "[withPushKitAppDelegate] AppDelegate.swift holds an older PushKit delegate — run `expo prebuild --clean -p ios`",
    );
  }
  if (!result.includes(DELEGATE_METHODS_MARKER)) {
    const reactNativeDelegateMarker = "class ReactNativeDelegate:";
    const reactNativeDelegateIdx = result.indexOf(reactNativeDelegateMarker);
    if (reactNativeDelegateIdx === -1) {
      throw new Error(
        "[withPushKitAppDelegate] anchor not found: 'class ReactNativeDelegate' — Expo template changed?",
      );
    }
    const beforeMarker = result.slice(0, reactNativeDelegateIdx);
    const lastBraceIdx = beforeMarker.lastIndexOf("}");
    if (lastBraceIdx === -1) {
      throw new Error("[withPushKitAppDelegate] cannot locate AppDelegate class closing brace");
    }
    result = result.slice(0, lastBraceIdx) + DELEGATE_METHODS + result.slice(lastBraceIdx);
  }

  return result;
}

// =============================================================================
// Bridging header mutation (via dangerousMod — file write)
// =============================================================================

/**
 * Ensure the bridging header file contains our PushKit/CallKit imports.
 * Idempotent — checked via marker.
 *
 * @type {ConfigPlugin}
 */
function withBridgingHeader(config) {
  return withDangerousMod(config, [
    "ios",
    async innerConfig => {
      const iosProjectRoot = innerConfig.modRequest.platformProjectRoot;
      const projectName = innerConfig.modRequest.projectName;
      if (!projectName) {
        throw new Error("[withPushKitAppDelegate] projectName missing from modRequest");
      }
      const bridgingHeaderPath = path.join(
        iosProjectRoot,
        projectName,
        `${projectName}-Bridging-Header.h`,
      );

      // The Expo Swift template creates the header and names it in the target's
      // SWIFT_OBJC_BRIDGING_HEADER. A file seeded here would be named by nothing,
      // and the imports would silently not exist: fail the prebuild instead.
      if (!fs.existsSync(bridgingHeaderPath)) {
        throw new Error(
          `[withPushKitAppDelegate] bridging header not found at ${bridgingHeaderPath} — Expo template changed?`,
        );
      }
      const existing = fs.readFileSync(bridgingHeaderPath, "utf8");

      if (existing.includes(BRIDGING_HEADER_MARKER)) {
        // Already injected — no-op.
        return innerConfig;
      }

      const newContents = existing.trimEnd() + "\n\n" + BRIDGING_HEADER_IMPORTS;
      fs.writeFileSync(bridgingHeaderPath, newContents, "utf8");
      console.log(
        `[withPushKitAppDelegate] Wrote bridging header imports to ${bridgingHeaderPath}`,
      );
      return innerConfig;
    },
  ]);
}

// =============================================================================
// Plugin entry
// =============================================================================

/** @type {ConfigPlugin} */
const withPushKitAppDelegate = config => {
  // 1. AppDelegate.swift mods (via withAppDelegate — Expo's high-level mod)
  config = withAppDelegate(config, innerConfig => {
    if (innerConfig.modResults.language !== "swift") {
      throw new Error(
        "[withPushKitAppDelegate] AppDelegate is not Swift: the PushKit/CallKit bridge cannot be injected.",
      );
    }
    innerConfig.modResults.contents = modifyAppDelegate(innerConfig.modResults.contents);
    return innerConfig;
  });

  // 2. Bridging header (via withDangerousMod — direct file write)
  config = withBridgingHeader(config);

  return config;
};

module.exports = withPushKitAppDelegate;
module.exports.modifyAppDelegate = modifyAppDelegate;
