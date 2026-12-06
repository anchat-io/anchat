import Foundation

/// Composes the notification of a content-free wake: the iOS
/// twin of the Android `WakeComposer` (modules/anchat-ntfy). Pure: it takes the
/// wake's custom data and the account's directory and returns the title and body,
/// so the Notification Service Extension only has to apply the result.
///
/// ONE TABLE OF RULES. The titles and texts of every type are NOT written here: they
/// are `modules/anchat-notify/wake-composition.json`, the table the Android composer
/// is held to as well. The plugin embeds it in the extension as
/// `WakeCompositionTable.swift` at prebuild, so the two platforms cannot word a type
/// differently. Only the subscription wording (the table does not carry it; Android
/// spells it inline too) lives here, and tests/specs/notification-service-extension
/// .test.ts holds it to the Android strings.
///
/// NO NAME, GENERIC TEXT, LOGGED. A name the directory does not give (no directory,
/// no entry for the conversation, nobody known for the request or the caller) is not
/// invented and not hidden: the type's generic title or text from the table is used
/// and the outcome says why (`Outcome.generic`), which the extension logs. The reason
/// never holds a name.
enum WakeComposer {
    /// The wake shape version this build understands (`v`).
    static let version = 1
    static let kindDirect = "direct"
    /// A group's room in the directory (`DirectoryConversationKind`, notificationDirectory.ts).
    static let kindRoom = "room"
    static let typeSubscription = "subscription"
    static let genericSubscriptionTitle = "AnChat"
    static let genericSubscriptionText = "Your subscription changed."
    static let planVip = "VIP"
    static let planPremium = "Premium"

    /// What the extension does with a wake.
    enum Outcome: Equatable {
        case composed(title: String, body: String)
        /// Composed, but with the type's generic title or text where a name was missing.
        case generic(title: String, body: String, reason: String)
        /// Leave the push as it arrived; `reason` is for the log and never holds a name.
        case keepPlaceholder(reason: String)
        /// Nothing to tell: a message or a pin of a chat this account muted. The extension hands iOS
        /// an EMPTY content, as for a quiet deposit page; `reason` is for the log.
        case quiet(reason: String)
    }

    /// The server wakes a mute silences: a message and a pin of one, as `main` (`MUTABLE_PUSH_TYPES`
    /// in src/services/pushMute.ts, Android's `TYPE_MESSAGE` / `TYPE_MESSAGE_PINNED`).
    static let mutableTypes: Set<String> = ["message.new", "message.pinned"]

    /// The server wakes the app icon counts when told, the kinds the deposit teller counts
    /// (`DepositTeller.badgeItems`: a message, a request, an invitation; a server wake carries no
    /// mention). A pin, a join request, a Space, a missed call and the rest add nothing.
    static let badgeTypes: Set<String> = ["message.new", "message_request", "group_invitation"]

    /// How many items a server wake's outcome adds to the icon: one for a told message, request or
    /// invitation; nothing for a quiet one or one left as it arrived.
    static func badgeItems(wake: [String: Any], outcome: Outcome) -> Int {
        switch outcome {
        case .composed, .generic:
            return badgeTypes.contains(wake["type"] as? String ?? "") ? 1 : 0
        case .keepPlaceholder, .quiet:
            return 0
        }
    }

    /// One type of the table. `title` and `text` are a source or a literal (see `Source`).
    struct Rule {
        let title: String
        let text: String
        let genericTitle: String
        let genericText: String
    }

    /// Where a title or a text comes from.
    private enum Source {
        case conversation
        case participant(suffix: String)
        case literal(String)

        static func parse(_ raw: String, isTitle: Bool) -> Source {
            if isTitle && raw == "conv" { return .conversation }
            let participantPrefix = "participant + \""
            if !isTitle, raw.hasPrefix(participantPrefix), raw.hasSuffix("\"") {
                return .participant(suffix: String(raw.dropFirst(participantPrefix.count).dropLast()))
            }
            return .literal(raw)
        }
    }

    /// The table, parsed once. A table that does not parse is a build defect (the
    /// plugin embeds a file the spec validates): it stops the extension, and iOS then
    /// shows the push as it arrived.
    static let table: (separator: String, rules: [String: Rule]) = {
        guard let root = (try? JSONSerialization.jsonObject(with: Data(WakeCompositionTable.json.utf8)))
            as? [String: Any],
            let separator = root["separator"] as? String,
            let types = root["types"] as? [String: [String: String]]
        else { fatalError("wake-composition table is not the expected JSON") }
        var rules: [String: Rule] = [:]
        for (type, entry) in types {
            guard let title = entry["title"], let text = entry["text"],
                let genericTitle = entry["genericTitle"], let genericText = entry["genericText"]
            else { fatalError("wake-composition table: incomplete rule for \(type)") }
            rules[type] = Rule(title: title, text: text, genericTitle: genericTitle, genericText: genericText)
        }
        return (separator, rules)
    }()

    /// Whether composing `type` reads the directory.
    static func needsDirectory(_ type: String) -> Bool {
        guard let rule = table.rules[type] else { return false }
        if case .literal = Source.parse(rule.title, isTitle: true), case .literal = Source.parse(rule.text, isTitle: false) {
            return false
        }
        return true
    }

    /// The outcome for `wake` (the push's custom data). `directory` is nil when none could
    /// be read; `directoryProblem` then says why (for the log), and every name is generic.
    static func compose(
        wake: [String: Any], directory: NotificationDirectory?, directoryProblem: String? = nil,
        now: Date = Date()
    ) -> Outcome {
        let type = wake["type"] as? String ?? ""
        if type == typeSubscription { return composeSubscription(wake) }
        guard let rule = table.rules[type] else {
            return .keepPlaceholder(reason: "type \(type) is not composed by the extension")
        }
        // A muted conversation never rings from a server wake (the server reads no
        // mute since, the device decides). Only the app's foreground handler applied it
        // (`pushIsMuted`), so a muted PUBLIC group and its rooms rang in the background. A room is
        // muted with its group (`isMuted`). A mention does NOT ring past it here: a server wake names
        // ids only and deciding a mention needs the opened message, as Android's
        // composer decides a server wake (`fromOpenedRow` false) and the app's `pushIsMuted`. A
        // private group's mention is a `deposit`, decided by the deposit teller. With no directory
        // no mute is known, and the generic wording names nothing.
        // MUTATION: the room id not read — a muted group's room keeps ringing.
        if mutableTypes.contains(type), let directory,
            directory.isMuted(
                conversationId: wake["conversationId"] as? String ?? "",
                roomConversationId: wake["roomConversationId"] as? String ?? "", at: now)
        {
            return .quiet(reason: "the conversation is muted")
        }
        var notes: [String] = []
        if needsDirectory(type), directory == nil { notes.append(directoryProblem ?? "no directory") }

        let title: String
        var titleIsGeneric = false
        switch Source.parse(rule.title, isTitle: true) {
        case .conversation:
            // No wake names a conversation; the extension merges the one it read at
            // the wake's position (`FeedPeek`). None read (no position, nothing there, the read
            // failed), or a type that never carries one (a join request): the generic wording,
            // said why, never the placeholder as if nothing could be composed.
            // MUTATION: kept as the placeholder — a public group's message is never composed by the
            // extension when its item was not read, and a join request never composes at all.
            let conversationId = wake["conversationId"] as? String ?? ""
            if conversationId.isEmpty {
                title = rule.genericTitle
                titleIsGeneric = true
                notes.append("no item was read at the wake's position")
            } else if let entry = directory?.conversation(conversationId) {
                title = titleOf(entry, wake: wake, directory: directory, notes: &notes)
            } else {
                title = rule.genericTitle
                titleIsGeneric = true
                if directory != nil { notes.append("no directory entry for the conversation") }
            }
        default:
            title = rule.title
        }

        let text: String
        switch Source.parse(rule.text, isTitle: false) {
        case .participant(let suffix):
            if let name = directory?.participantName(wake["participantId"] as? String ?? "") {
                text = name + suffix
            } else {
                text = rule.genericText
                if directory != nil { notes.append("the directory does not know who asked") }
            }
        default:
            // A text that reads wrongly beside a generic title (a request "wants to chat
            // with you" under no name) has its own generic wording in the table.
            text = titleIsGeneric ? rule.genericText : rule.text
        }
        return notes.isEmpty
            ? .composed(title: title, body: text)
            : .generic(title: title, body: text, reason: notes.joined(separator: "; "))
    }

    /// A conversation's title; a room is titled "<group> · <room>", a room the directory
    /// does not know by the group alone.
    private static func titleOf(
        _ entry: NotificationDirectory.Conversation, wake: [String: Any],
        directory: NotificationDirectory?, notes: inout [String]
    ) -> String {
        let roomId = wake["roomConversationId"] as? String ?? ""
        guard !roomId.isEmpty, entry.kind != kindDirect else { return entry.title }
        guard let room = directory?.conversation(roomId) else {
            notes.append("no directory entry for the room")
            return entry.title
        }
        return entry.title + table.separator + room.title
    }

    /// The wording of a subscription event; the tier names the plan. The wake carries no
    /// date, so a reminder says it is ending soon rather than in how many days.
    private static func composeSubscription(_ wake: [String: Any]) -> Outcome {
        let tier = (wake["tier"] as? String ?? "").uppercased()
        let plan = tier == "VIP" ? planVip : planPremium
        let tierNote = (tier == "VIP" || tier == "PREMIUM") ? nil : "a tier this build does not know"
        let composed: (String, String)
        switch wake["event"] as? String ?? "" {
        case "activated":
            composed = ("Welcome to \(plan)", "Your \(plan) features are now unlocked.")
        case "reactivated":
            composed = ("\(plan) reactivated", "Welcome back — your \(plan) features are unlocked again.")
        case "renewed":
            composed = ("\(plan) renewed", "Your \(plan) has been extended.")
        case "expiring":
            composed = ("\(plan) ending soon", "Your \(plan) is about to expire — renew to keep your features.")
        case "expired":
            composed = ("\(plan) expired", "Your \(plan) has expired — renew to restore your features.")
        default:
            return .generic(
                title: genericSubscriptionTitle, body: genericSubscriptionText,
                reason: "a subscription event this build does not know")
        }
        if let tierNote { return .generic(title: composed.0, body: composed.1, reason: tierNote) }
        return .composed(title: composed.0, body: composed.1)
    }
}
