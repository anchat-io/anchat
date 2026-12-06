import Foundation

/// The account's notification directory as a composer reads it:
/// conversationId -> {kind, title, parentGroupId?}, userId -> display name and
/// participantId -> userId for a request not yet accepted (and, for a `deposit`, `contacts` and `groups`). The Swift twin of the
/// Android `WakeDirectory` (modules/anchat-ntfy), reading the same JSON
/// (modules/anchat-notify/FORMAT.md).
///
/// Like `NotificationDirectoryStore`, this file has NO ExpoModulesCore import: it is
/// compiled into the app's pod (the PushKit delegate names an incoming call with it)
/// and into the Notification Service Extension target. It never decrypts a message
/// and never invents a name; the names are the ones the UI draws.
public struct NotificationDirectory {
    /// The directory format this build reads (`v` of the JSON).
    static let supportedVersion = 1

    public struct Conversation {
        public let kind: String
        public let title: String
        public let parentGroupId: String?
        /// This account's own mute of the conversation (`mutedUntil` of FORMAT.md): absent is not
        /// muted, `null` is muted for ever, an instant is muted until then. A room's own mute rides
        /// here; a group's is also in `groups`, with the same meaning.
        public let muted: Bool
        public let mutedUntil: Date?

        /// Muted at `now`: the same rule as `Contact.isMuted(at:)`, the extension's own clock.
        public func isMuted(at now: Date) -> Bool {
            guard muted else { return false }
            guard let mutedUntil else { return true }
            return mutedUntil > now
        }
    }

    /// The DIRECT conversation with a person, and this device's own mute of it: what
    /// the extension judges a `deposit` by, since a deposit names only its sender.
    public struct Contact {
        public let conversationId: String
        public let muted: Bool
        /// The end of the mute as written; nil when not muted or muted for ever.
        public let mutedUntil: Date?

        /// Muted at `now`: the mute's end, if it has one, is compared to the extension's own clock
        /// (an expiry never rewrites the directory), so a mute that ended is not a mute.
        public func isMuted(at now: Date) -> Bool {
            guard muted else { return false }
            guard let mutedUntil else { return true }
            return mutedUntil > now
        }
    }

    /// A group the account is in: its name (what the chat list draws) and this device's own mute of
    /// it, in the same shape and with the same meaning as a contact's. A GROUP deposit names its
    /// group (the payload's `group_id`), so the extension titles and silences it by this entry.
    public struct Group {
        public let name: String
        public let muted: Bool
        /// The end of the mute as written; nil when not muted or muted for ever.
        public let mutedUntil: Date?

        /// Muted at `now`: the same rule as `Contact.isMuted(at:)`, the extension's own clock.
        public func isMuted(at now: Date) -> Bool {
            guard muted else { return false }
            guard let mutedUntil else { return true }
            return mutedUntil > now
        }
    }

    /// The app icon's badge as the app last set it, and when: a `deposit` push carries
    /// no count, so the extension composes the badge as `count` plus what it told since `at`.
    public struct BadgeBase: Equatable {
        /// The unread total the app set on the icon.
        public let count: Int
        /// When the app set it, in milliseconds since the epoch: a different `at` is a new base, and
        /// the extension's own count since the previous one starts over.
        public let at: Int64
    }

    /// A key a ring push is opened with (FORMAT.md `ringKeys`): the peer it was made
    /// for, the 32-byte key, its generation. `RingSeal` (the app's pod) opens with these; the
    /// extension never reads them.
    public struct RingKeyEntry {
        public let peerUserId: String
        public let key: Data
        public let generation: Int
    }

    /// Why a directory could not be used. The text carries the reason, never a name.
    public enum LoadError: Error, CustomStringConvertible {
        case missing
        case unreadable(String)
        case malformed(String)

        public var description: String {
            switch self {
            case .missing: return "no directory written for this account yet"
            case .unreadable(let why): return why
            case .malformed(let why): return "directory is malformed: \(why)"
            }
        }
    }

    private let conversations: [String: Conversation]
    private let users: [String: String]
    private let pendingParticipants: [String: String]
    private let contacts: [String: Contact]
    private let groups: [String: Group]
    /// Absent in a file written before the badge was shared, or for a build that never sets one.
    public let badgeBase: BadgeBase?
    /// The keys a ring is opened with; empty when the file carries none (no ring opens by name).
    public let ringKeys: [RingKeyEntry]
    /// This device's mailbox for the account, which a ring's seal binds; nil when the file names none.
    public let ringMailboxId: String?

    /// The DIRECT conversation with `userId` and its mute; nil for a person the account has no
    /// DIRECT conversation with (a group's member, a stranger).
    public func contact(_ userId: String) -> Contact? { userId.isEmpty ? nil : contacts[userId] }

    /// The group with this conversation id and its mute; nil when the account is not in it (or the
    /// id is empty: a deposit that names no group).
    public func group(_ id: String) -> Group? { id.isEmpty ? nil : groups[id] }

    public func conversation(_ id: String) -> Conversation? { id.isEmpty ? nil : conversations[id] }

    public func userName(_ id: String) -> String? { id.isEmpty ? nil : users[id] }

    /// Whether a server wake's `message.new` / `message.pinned` for `conversationId` (and, for a
    /// room, `roomConversationId`) is muted at `now`: the rule the server applied while it held DMs and
    /// that Android's `WakeDirectory.isMuted` and the app's `pushIsMuted` apply now. A ROOM is muted
    /// when the room OR its parent group is: a wake names a room's group in `conversationId`, and a
    /// room entry's `parentGroupId` covers one that names the room by itself. A group's mute is read
    /// from `groups` (the entry the deposit teller judges a group by) and from its conversation
    /// entry, which the app writes from the same mute row.
    public func isMuted(conversationId: String, roomConversationId: String, at now: Date) -> Bool {
        func mutedId(_ id: String) -> Bool {
            group(id)?.isMuted(at: now) == true || conversation(id)?.isMuted(at: now) == true
        }
        for id in [conversationId, roomConversationId] where !id.isEmpty {
            if mutedId(id) { return true }
            if let parent = conversation(id)?.parentGroupId, mutedId(parent) { return true }
        }
        return false
    }

    /// The name of whoever `participantId` (a request to join) belongs to.
    public func participantName(_ participantId: String) -> String? {
        pendingParticipants[participantId].flatMap { userName($0) }
    }

    /// The account's directory. A missing or unreadable one is a FACT, thrown with its
    /// reason, not an empty directory: the caller shows its generic notification and
    /// logs why.
    public static func load(accountId: String) throws -> NotificationDirectory {
        let json: String?
        do { json = try NotificationDirectoryStore.read(accountId: accountId) } catch {
            throw LoadError.unreadable(String(describing: error))
        }
        guard let json else { throw LoadError.missing }
        return try parse(json)
    }

    static func parse(_ json: String) throws -> NotificationDirectory {
        guard let root = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else {
            throw LoadError.malformed("not a JSON object")
        }
        guard let version = root["v"] as? Int, version == supportedVersion else {
            throw LoadError.malformed("version is not \(supportedVersion)")
        }
        var conversations: [String: Conversation] = [:]
        for (id, value) in root["conversations"] as? [String: Any] ?? [:] {
            guard let entry = value as? [String: Any],
                let kind = entry["kind"] as? String,
                let title = entry["title"] as? String
            else { throw LoadError.malformed("a conversation entry lacks kind or title") }
            let parent = (entry["parentGroupId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let mute = try conversationMute(entry)
            conversations[id] = Conversation(
                kind: kind, title: title, parentGroupId: parent, muted: mute.muted, mutedUntil: mute.until)
        }
        return NotificationDirectory(
            conversations: conversations,
            users: try stringMap(root["users"], "users"),
            pendingParticipants: try stringMap(root["pendingParticipants"], "pendingParticipants"),
            contacts: try contactMap(root["contacts"]),
            groups: try groupMap(root["groups"]),
            badgeBase: try badgeBase(root["badgeBase"]),
            ringKeys: try ringKeyList(root["ringKeys"]),
            ringMailboxId: try ringMailbox(root["ringMailboxId"]))
    }

    /// `ringKeys` is optional (a file written by an older build has none); one that is present and malformed
    /// is an error, never an empty list.
    private static func ringKeyList(_ raw: Any?) throws -> [RingKeyEntry] {
        guard let raw else { return [] }
        guard let list = raw as? [Any] else { throw LoadError.malformed("ringKeys is not a list") }
        return try list.map { value in
            guard let entry = value as? [String: Any],
                let peer = entry["peer_user_id"] as? String, !peer.isEmpty,
                let text = entry["key"] as? String, let key = Data(base64Encoded: text), key.count == 32,
                let generation = (entry["generation"] as? NSNumber)?.intValue, generation >= 0
            else { throw LoadError.malformed("a ring key lacks its peer, a 32-byte key or a generation") }
            return RingKeyEntry(peerUserId: peer, key: key, generation: generation)
        }
    }

    /// `ringMailboxId` is optional; present, it is 32 lowercase hex or the file is malformed.
    private static func ringMailbox(_ raw: Any?) throws -> String? {
        guard let raw else { return nil }
        guard let id = raw as? String, id.count == 32,
            id.utf8.allSatisfy({ (0x30...0x39).contains($0) || (0x61...0x66).contains($0) })
        else { throw LoadError.malformed("ringMailboxId is not 32 lowercase hex") }
        return id
    }

    /// `badgeBase` is optional; one that is present and malformed is an error, never "no base".
    private static func badgeBase(_ raw: Any?) throws -> BadgeBase? {
        guard let raw else { return nil }
        guard let entry = raw as? [String: Any],
            let count = (entry["count"] as? NSNumber)?.intValue, count >= 0,
            let at = (entry["at"] as? NSNumber)?.int64Value, at >= 0
        else { throw LoadError.malformed("badgeBase lacks a count or a time") }
        return BadgeBase(count: count, at: at)
    }

    /// `contacts` is optional (a file written by an older build has none: nobody is a contact); one that is
    /// present and malformed is an error, never an empty map.
    private static func contactMap(_ raw: Any?) throws -> [String: Contact] {
        guard let raw else { return [:] }
        guard let map = raw as? [String: Any] else { throw LoadError.malformed("contacts is not an object") }
        var contacts: [String: Contact] = [:]
        for (userId, value) in map {
            guard let entry = value as? [String: Any],
                let conversationId = entry["conversationId"] as? String, !conversationId.isEmpty,
                let muted = entry["muted"] as? Bool
            else { throw LoadError.malformed("a contact entry lacks conversationId or muted") }
            let until = try mutedUntil(entry, "a contact's")
            contacts[userId] = Contact(conversationId: conversationId, muted: muted, mutedUntil: until)
        }
        return contacts
    }

    /// `groups` is optional like `contacts` (a file written before this has none: no group is known,
    /// so a group deposit is worded as before); one that is present and malformed is an error.
    private static func groupMap(_ raw: Any?) throws -> [String: Group] {
        guard let raw else { return [:] }
        guard let map = raw as? [String: Any] else { throw LoadError.malformed("groups is not an object") }
        var groups: [String: Group] = [:]
        for (conversationId, value) in map {
            guard let entry = value as? [String: Any],
                let name = entry["name"] as? String, !name.isEmpty,
                let muted = entry["muted"] as? Bool
            else { throw LoadError.malformed("a group entry lacks name or muted") }
            groups[conversationId] = Group(
                name: name, muted: muted, mutedUntil: try mutedUntil(entry, "a group's"))
        }
        return groups
    }

    /// A conversation entry's `mutedUntil`: ABSENT is not muted and `null` is muted for ever (unlike a
    /// contact's or a group's, where `muted` says it), an instant is muted until then. The app writes a
    /// ROOM's mute row here as it holds it (`buildNotificationDirectory`), unchecked: an end that is a
    /// string but no instant is still a mute the account set, so it stays silent, the reading
    /// Android's `WakeDirectory.mutedAt` and the app's `pushIsMuted` give it (one rule on every
    /// platform). A value that is not a string at all is a malformed file.
    private static func conversationMute(_ entry: [String: Any]) throws -> (muted: Bool, until: Date?) {
        guard let raw = entry["mutedUntil"] else { return (false, nil) }
        if raw is NSNull { return (true, nil) }
        guard let string = raw as? String else {
            throw LoadError.malformed("a conversation's mutedUntil is neither null nor a string")
        }
        return (true, parseInstant(string))
    }

    /// The end of a mute as written: absent is nil; present and not a time is an error.
    private static func mutedUntil(_ entry: [String: Any], _ owner: String) throws -> Date? {
        guard let text = entry["mutedUntil"] else { return nil }
        guard let string = text as? String, let date = parseInstant(string) else {
            throw LoadError.malformed("\(owner) mutedUntil is not a time")
        }
        return date
    }

    /// An ISO-8601 instant, with or without fractional seconds (JS writes `.000Z`).
    private static func parseInstant(_ text: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }

    private static func stringMap(_ raw: Any?, _ name: String) throws -> [String: String] {
        guard let raw else { return [:] }
        guard let map = raw as? [String: String] else { throw LoadError.malformed("\(name) is not a string map") }
        return map
    }
}
