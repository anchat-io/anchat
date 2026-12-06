import Foundation

// Runs the shared wake-compose table (tests/fixtures/wake-compose-table.json) against
// the REAL native/ios-nse/WakeComposer.swift. Built and run by run.sh on a Mac; the
// Jest spec tests/specs/notification-service-extension.test.ts holds the same table
// against the Android composer's wording and rules.

guard CommandLine.arguments.count == 2,
    let data = FileManager.default.contents(atPath: CommandLine.arguments[1]),
    let table = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let rows = table["rows"] as? [[String: Any]],
    let directoryObject = table["directory"]
else {
    print("usage: wake-composer-table <wake-compose-table.json>")
    exit(2)
}

let directoryJson = String(
    data: try JSONSerialization.data(withJSONObject: directoryObject), encoding: .utf8)!
let directory = try NotificationDirectory.parse(directoryJson)

var failures = 0
for row in rows {
    let name = row["name"] as! String
    let wake = row["wake"] as! [String: Any]
    let expected = row["ios"] as! [String: Any]
    let used: NotificationDirectory? = (row["directory"] as? String) == "main" ? directory : nil
    let actual = WakeComposer.compose(wake: wake, directory: used)
    let wantsGeneric = row["generic"] as? Bool == true
    if wantsGeneric, case .composed = actual {
        failures += 1
        print("FAIL \(name)\n  want the generic wording to be reported, got a plain composition")
        continue
    }
    let want: WakeComposer.Outcome
    if expected["keep"] as? Bool == true {
        // Only the fact that the placeholder is kept is compared: the reason is for the log.
        if case .keepPlaceholder = actual { continue }
        want = .keepPlaceholder(reason: "")
    } else {
        want = .composed(title: expected["title"] as! String, body: expected["body"] as! String)
    }
    var comparable = actual
    if case .generic(let title, let body, _) = actual { comparable = .composed(title: title, body: body) }
    if comparable != want {
        failures += 1
        print("FAIL \(name)\n  want \(want)\n  got  \(actual)")
    }
}
print("\(rows.count - failures)/\(rows.count) rows passed")

// A muted conversation never rings from a server wake: a muted PUBLIC group, a room of a muted
// group, a room muted by itself; a mention does not pass (a server wake cannot see one); a mute that
// ended mutes nothing; with no directory no mute is known. And what a wake adds to the badge.
var muteFailures = 0
func expectMute(_ ok: Bool, _ what: String) {
    if !ok {
        muteFailures += 1
        print("FAIL \(what)")
    }
}
let muteNow = ISO8601DateFormatter().date(from: "2026-11-13T12:00:00Z")!
let muteDirectory = try NotificationDirectory.parse("""
    {"v":1,
     "conversations":{
       "g-quiet":{"kind":"group","title":"Quiet","mutedUntil":null},
       "g-loud":{"kind":"group","title":"Loud"},
       "g-ended":{"kind":"group","title":"Ended","mutedUntil":"2026-11-13T11:59:59.000Z"},
       "r-quiet":{"kind":"room","title":"Dev","parentGroupId":"g-quiet"},
       "r-loud":{"kind":"room","title":"Ops","parentGroupId":"g-loud"},
       "r-self":{"kind":"room","title":"Self","parentGroupId":"g-loud","mutedUntil":"2026-11-13T12:00:01Z"},
       "r-odd":{"kind":"room","title":"Odd","parentGroupId":"g-loud","mutedUntil":"soon"}},
     "groups":{
       "g-quiet":{"name":"Quiet","muted":true},
       "g-loud":{"name":"Loud","muted":false},
       "g-ended":{"name":"Ended","muted":false},
       "g-only":{"name":"Only","muted":true}},
     "users":{},"pendingParticipants":{}}
    """)
func wake(_ type: String, _ conversationId: String, _ room: String = "", mention: Bool = false) -> [String: Any] {
    var w: [String: Any] = ["v": 1, "recipientUserId": "me", "type": type, "conversationId": conversationId,
        "roomConversationId": room]
    if mention { w["mention"] = true }
    return w
}
func isQuiet(_ outcome: WakeComposer.Outcome) -> Bool {
    if case .quiet = outcome { return true }
    return false
}
func composeAt(_ w: [String: Any], _ d: NotificationDirectory? = muteDirectory) -> WakeComposer.Outcome {
    WakeComposer.compose(wake: w, directory: d, now: muteNow)
}
// MUTATION: no mute read in `compose` — every one of these rings.
expectMute(isQuiet(composeAt(wake("message.new", "g-quiet"))), "a muted public group's message is quiet")
expectMute(isQuiet(composeAt(wake("message.pinned", "g-quiet"))), "a muted group's pin is quiet")
expectMute(isQuiet(composeAt(wake("message.new", "g-only"))), "a group muted in `groups` alone is quiet")
// MUTATION: the room id not read — a muted group's room rings, or a room muted by itself does.
expectMute(isQuiet(composeAt(wake("message.new", "g-loud", "r-self"))), "a room muted by itself is quiet")
expectMute(isQuiet(composeAt(wake("message.new", "", "r-quiet"))), "a room named alone is muted by its parent group")
expectMute(isQuiet(composeAt(wake("message.new", "g-quiet", "r-quiet"))), "a muted group's room is quiet")
expectMute(isQuiet(composeAt(wake("message.new", "g-loud", "r-odd"))), "a room mute whose end does not read is a mute")
expectMute(isQuiet(composeAt(wake("message.new", "g-quiet", mention: true))), "a mention does not ring past a mute on a server wake")
expectMute(composeAt(wake("message.new", "g-loud", "r-loud")) == .composed(title: "Loud · Ops", body: "New message"),
    "an unmuted group's room rings")
expectMute(composeAt(wake("message.new", "g-ended")) == .composed(title: "Ended", body: "New message"),
    "a mute that ended rings")
expectMute(!isQuiet(composeAt(wake("message.new", "g-quiet"), nil)), "no directory: no mute is known")
expectMute(!isQuiet(composeAt(wake("join_request", "g-quiet"))), "a join request is no message: a mute does not silence it")
expectMute((try? NotificationDirectory.parse(
    "{\"v\":1,\"conversations\":{\"c\":{\"kind\":\"group\",\"title\":\"T\",\"mutedUntil\":7}}}")) == nil,
    "a conversation mutedUntil that is neither null nor a string is refused")

// The badge items of a server wake: a told message, request or invitation adds one, nothing else.
// MUTATION: a quiet wake counted — a muted group's message moves the icon.
expectMute(WakeComposer.badgeItems(wake: wake("message.new", "g-loud"), outcome: composeAt(wake("message.new", "g-loud"))) == 1,
    "a told message adds one")
expectMute(WakeComposer.badgeItems(wake: wake("message.new", "g-quiet"), outcome: composeAt(wake("message.new", "g-quiet"))) == 0,
    "a quiet message adds nothing")
expectMute(WakeComposer.badgeItems(wake: wake("message.pinned", "g-loud"), outcome: composeAt(wake("message.pinned", "g-loud"))) == 0,
    "a pin adds nothing")
expectMute(WakeComposer.badgeItems(wake: wake("message.new", "g-loud"), outcome: .keepPlaceholder(reason: "")) == 0,
    "a push left as it arrived adds nothing")
print(muteFailures == 0 ? "mute and badge checks passed" : "\(muteFailures) mute and badge checks failed")

// "Show in notifications": the ONE reading of the stored value, the rule Kotlin's and
// JavaScript's parse share (notification-shown.test.ts holds those).
var shownFailures = 0
func expectShown(_ ok: Bool, _ what: String) {
    if !ok { shownFailures += 1; print("FAIL shown: \(what)") }
}
// MUTATION: the default flipped — every phone hides names it showed before.
expectShown(NotificationShown.parse(nil) == (.name, nil), "never stored is Name")
expectShown(NotificationShown.parse("name") == (.name, nil), "name is Name")
expectShown(NotificationShown.parse("nothing") == (.nothing, nil), "nothing is Nothing")
// MUTATION: an unknown value read as Name — a newer build's value shows names here.
expectShown(NotificationShown.parse("everything") == (.nothing, "everything"), "an unknown value is Nothing, named")
expectShown(NotificationShown.parse("") == (.nothing, ""), "an empty value is unknown")
print(shownFailures == 0 ? "shown setting checks passed" : "\(shownFailures) shown setting checks failed")
exit(failures == 0 && muteFailures == 0 && shownFailures == 0 ? 0 : 1)
