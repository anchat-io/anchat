import Foundation

/// Decides what a page of deposits tells. Pure: it takes the
/// outer layer of each deposit (`tell`, the sender and, for a group message, the group: all
/// UNTRUSTED hints the sender set) and the account's directory, and answers a title and a body
/// or "nothing to tell".
///
/// NEVER ANY TEXT OF A MESSAGE. The extension cannot open one, by design: the words here are
/// the extension's own, a person's name comes from the directory (the name the app draws), and
/// a deposit the directory cannot name is worded without one.
///
/// A HINT, NEVER A FACT. The `tell` is set by the sender and is not covered by the sender
/// certificate until the inner layers open, which only the app does. A contact who lies gets,
/// at worst, one "New message" for a control, which is today's behaviour for everyone. The
/// group id is the same kind of hint: a member who names another group of the account moves one
/// notification's title or mute onto that group, nothing more. What the app stores and what its
/// own teller posts is decided from the opened event, never from this.
///
/// WHO IS HEARD. A GROUP deposit names its group in the clear (the group payload's `group_id`,
/// which the Rust peek reads once the deposit's outer box is open: no group key, no ratchet). A
/// group the directory knows is judged as a conversation of its own: muted on this device, its
/// message and pin are not told; otherwise it is titled with the group's name (a pin and a mention too), and a tap opens
/// it. A room's deposit names the ROOM's own conversation id: the directory lists it as a room, and
/// it is told as its parent group's (that group's name and mute, and a tap opens the room in it).
/// A deposit that names a group the directory does NOT know (left, removed, deleted, or not synced
/// yet) is told without a conversation; see `toldItems`. A deposit that names no group is judged
/// by its sender: a message from a contact whose DIRECT conversation is muted is not told, and a
/// sender who is no contact (a stranger) is told, titled with the sender. A mention and an invitation are told
/// whatever is muted.
enum DepositTeller {
    /// The values of the deposit's `tell` byte (`DEPOSIT_TELL`, `src/data/crypto/v2/deposit.ts`).
    enum Tell: UInt8 {
        case nothing = 0x00
        case message = 0x01
        case request = 0x02
        case accept = 0x03
        case pin = 0x04
        case mention = 0x05
        case invitation = 0x06
    }

    /// The outer layer of one deposit, as far as the decision reads it.
    struct Peeked: Equatable {
        let tell: UInt8
        let senderUserId: String
        /// The group a GROUP deposit names; empty for every other kind. An UNTRUSTED hint.
        let groupId: String

        init(tell: UInt8, senderUserId: String, groupId: String = "") {
            self.tell = tell
            self.senderUserId = senderUserId
            self.groupId = groupId
        }
    }

    /// What a notification about requests or invitations is, for its tap: the requests screen. The
    /// extension writes it into the tap data (`told`), since such a notification names no chat and a
    /// pull lays in no conversation row for a private group's invitation (the follow projects
    /// it later), so the tap could not find its place by pulling.
    enum Told: String, Equatable {
        case request
        case invitation
    }

    enum Decision: Equatable {
        /// Nothing to tell: the extension hands iOS an empty content.
        case nothing
        /// `conversationId` is set when the notification is about ONE conversation the directory
        /// knows (a DIRECT chat, or a group), so a tap can carry it.
        /// `roomConversationId` is set when it is about one ROOM of that group: `conversationId` is
        /// then the room's group, as a server wake names them (a room's deposit
        /// names the room, which the directory's groups never list, and the tap opened the sender's
        /// DIRECT chat).
        /// `told` is set when everything told is a request or an invitation (the tap opens the requests).
        case compose(
            title: String, body: String, conversationId: String?, roomConversationId: String? = nil,
            told: Told? = nil)
    }

    // The extension's own words. A request and an invitation use the shared table's generic
    // wording (`wake-composition.json`), so Android and iOS word them alike.
    static let titleApp = "AnChat"
    static let bodyNewMessage = "New message"
    static let bodyUnnamedAccept = "Your message request was accepted"
    static let bodyUnnamedPin = "A message was pinned"
    static let bodyUnnamedMention = "You were mentioned"
    /// "<sender name>: New message" in a group.
    static let messageFromSuffix = ": New message"
    static let acceptedSuffix = " accepted your request"
    static let pinnedSuffix = " pinned a message"
    static let mentionedSuffix = " mentioned you"
    /// "<inviter's name> invited you to a group": a private group's invitation, when the directory
    /// names the deposit's sender (the group's own name is not knowable before it is opened).
    static let invitedSuffix = " invited you to a group"

    /// What a deposit that has something to tell is, and who it is from.
    private struct Item {
        let tell: Tell
        let sender: String
        let conversationId: String?
        /// The group's name, when the deposit names a group the directory knows ("<group> · <room>"
        /// for one of its rooms).
        let groupName: String?
        /// The room, when the deposit names one of a known group's rooms.
        var roomConversationId: String? = nil
        /// The deposit names a group the directory does not know: a group's, but of no chat this
        /// device can name or open.
        var unknownGroup = false
    }

    /// The group a deposit's (untrusted) `groupId` hint names: a group the directory knows, or one
    /// of its rooms — a room has a chain of its own and its deposits name the ROOM, never its group.
    private static func groupOf(
        _ hint: String, directory: NotificationDirectory
    ) -> (id: String, group: NotificationDirectory.Group, name: String, room: String?)? {
        if let group = directory.group(hint) { return (hint, group, group.name, nil) }
        guard let room = directory.conversation(hint), room.kind == WakeComposer.kindRoom,
            let parentId = room.parentGroupId, let group = directory.group(parentId)
        else { return nil }
        return (parentId, group, group.name + WakeComposer.table.separator + room.title, hint)
    }

    /// `directory` is read only when a deposit has something to tell: `needsDirectory`.
    static func needsDirectory(_ peeked: [Peeked]) -> Bool {
        peeked.contains { (Tell(rawValue: $0.tell) ?? .nothing) != .nothing }
    }

    static func decide(_ peeked: [Peeked], directory: NotificationDirectory, now: Date) -> Decision {
        let items = toldItems(peeked, directory: directory, now: now)
        guard let first = items.first else { return .nothing }
        if items.count == 1 { return single(first, directory: directory) }
        return several(items, directory: directory)
    }

    /// How many of the page's told deposits the app icon counts (the push carries no
    /// badge, so the extension counts what it tells): a message, a mention, a request and an
    /// invitation. A pin and an accepted request are told but add nothing, and a quiet deposit (a
    /// muted chat, a control) is not told at all. The same judgement as `decide`, from one place.
    static func badgeItems(_ peeked: [Peeked], directory: NotificationDirectory, now: Date) -> Int {
        toldItems(peeked, directory: directory, now: now).filter {
            switch $0.tell {
            case .message, .mention, .request, .invitation: return true
            case .pin, .accept, .nothing: return false
            }
        }.count
    }

    /// The deposits that have something to tell: the quiet ones (a control, a muted chat) left out.
    private static func toldItems(_ peeked: [Peeked], directory: NotificationDirectory, now: Date) -> [Item] {
        var items: [Item] = []
        for deposit in peeked {
            guard let tell = Tell(rawValue: deposit.tell), tell != .nothing else { continue }
            // A group the directory knows is the conversation: its mute, its name, its chat. Its
            // sender's DIRECT conversation (if any) is another chat and says nothing here.
            if let known = groupOf(deposit.groupId, directory: directory) {
                switch tell {
                case .message, .pin:
                    // A room is muted with its group: the directory holds the group's mute.
                    if known.group.isMuted(at: now) { continue }
                default:
                    break
                }
                items.append(
                    Item(
                        tell: tell, sender: deposit.senderUserId, conversationId: known.id, groupName: known.name,
                        roomConversationId: known.room))
                continue
            }
            // A group the directory does not know: the account left it, was removed, it was deleted,
            // or its row has not synced to this device yet. The device cannot tell these apart, and
            // the last is real (a new group's first message can outrun the follow), so it is TOLD,
            // never dropped; but it is a GROUP's, so the sender's DIRECT chat is not its chat and that
            // chat's mute is not its mute (it used to be both: a tap opened the DM, and a muted DM
            // silenced a group). Told without a conversation: the app's title, the tap pulls.
            // MUTATION: the contact consulted here — a group's message opens the sender's DM.
            if !deposit.groupId.isEmpty {
                items.append(
                    Item(
                        tell: tell, sender: deposit.senderUserId, conversationId: nil, groupName: nil,
                        unknownGroup: true))
                continue
            }
            let contact = directory.contact(deposit.senderUserId)
            switch tell {
            case .message, .pin:
                // A DIRECT conversation muted on this device is quiet. A sender who is no contact is
                // a member of a group this directory does not know (or a stranger): told.
                if contact?.isMuted(at: now) == true { continue }
            default:
                break
            }
            items.append(
                Item(tell: tell, sender: deposit.senderUserId, conversationId: contact?.conversationId, groupName: nil))
        }
        return items
    }

    private static func name(_ userId: String, _ directory: NotificationDirectory) -> String? {
        directory.userName(userId).flatMap { $0.isEmpty ? nil : $0 }
    }

    private static func single(_ item: Item, directory: NotificationDirectory) -> Decision {
        let who = name(item.sender, directory)
        switch item.tell {
        case .message:
            // An unknown group's message: no chat, and not titled by its sender as a DM would be.
            if item.unknownGroup { return .compose(title: titleApp, body: bodyNewMessage, conversationId: nil) }
            if let group = item.groupName {
                // The group's name, and who wrote when the directory names them.
                return .compose(
                    title: group, body: who.map { $0 + messageFromSuffix } ?? bodyNewMessage,
                    conversationId: item.conversationId, roomConversationId: item.roomConversationId)
            }
            return .compose(title: who ?? titleApp, body: bodyNewMessage, conversationId: item.conversationId, roomConversationId: item.roomConversationId)
        case .request:
            // The requester by name when the directory names the deposit's sender (a person this
            // account already knows: a group's co-member, a contact of before), as Android names an
            // opened request: "<name>" / "wants to chat with you". A stranger's profile is not on
            // this device before the app opens the request, and then the generic wording stands.
            let rule = WakeComposer.table.rules["message_request"]
            if let who = who {
                return .compose(
                    title: who, body: rule?.text ?? "wants to chat with you", conversationId: nil, told: .request)
            }
            return .compose(
                title: rule?.genericTitle ?? "Message request", body: rule?.genericText ?? "New message request",
                conversationId: nil, told: .request)
        case .invitation:
            let rule = WakeComposer.table.rules["group_invitation"]
            return .compose(
                title: rule?.genericTitle ?? "Group invitation",
                body: who.map { $0 + invitedSuffix } ?? rule?.genericText ?? "You were invited to this group",
                conversationId: nil, told: .invitation)
        case .accept:
            return .compose(
                title: titleApp, body: who.map { $0 + acceptedSuffix } ?? bodyUnnamedAccept,
                conversationId: item.conversationId, roomConversationId: item.roomConversationId)
        case .pin:
            return .compose(
                title: item.groupName ?? titleApp, body: who.map { $0 + pinnedSuffix } ?? bodyUnnamedPin,
                conversationId: item.conversationId, roomConversationId: item.roomConversationId)
        case .mention:
            return .compose(
                title: item.groupName ?? titleApp, body: who.map { $0 + mentionedSuffix } ?? bodyUnnamedMention,
                conversationId: item.conversationId, roomConversationId: item.roomConversationId)
        case .nothing:
            return .nothing
        }
    }

    /// Several things at once: one notification with a count. Messages all from ONE known group are
    /// that group's ("Club", "3 new messages"); messages from ONE named person (and no group) are
    /// that person's ("Maria", "3 new messages"); anything else is the app's ("AnChat", "N new
    /// messages"), or "N new notifications" when not all of them are messages (titled by the group when
    /// they all come from one known group).
    private static func several(_ items: [Item], directory: NotificationDirectory) -> Decision {
        let allMessages = items.allSatisfy { $0.tell == .message }
        if allMessages {
            let conversations = Set(items.map { $0.groupName == nil ? "" : ($0.roomConversationId ?? $0.conversationId ?? "") })
            if conversations.count == 1, let group = items[0].groupName {
                return .compose(
                    title: group, body: "\(items.count) new messages", conversationId: items[0].conversationId,
                    roomConversationId: items[0].roomConversationId)
            }
            // A mix of a group and anything else, or of two groups, is not one conversation's; nor is a
            // group the directory does not know a person's.
            if items.contains(where: { $0.groupName != nil || $0.unknownGroup }) {
                return .compose(title: titleApp, body: "\(items.count) new messages", conversationId: nil)
            }
            let senders = Set(items.map { $0.sender })
            if senders.count == 1, let who = name(items[0].sender, directory) {
                return .compose(
                    title: who, body: "\(items.count) new messages", conversationId: items[0].conversationId)
            }
            return .compose(title: titleApp, body: "\(items.count) new messages", conversationId: nil)
        }
        // Mixed kinds that all belong to ONE known group are that group's too.
        if items.allSatisfy({ $0.groupName != nil }),
            Set(items.map { $0.roomConversationId ?? $0.conversationId ?? "" }).count == 1
        {
            return .compose(
                title: items[0].groupName!, body: "\(items.count) new notifications",
                conversationId: items[0].conversationId, roomConversationId: items[0].roomConversationId)
        }
        // Requests and invitations only: the requests screen holds them all.
        if items.allSatisfy({ $0.tell == .request || $0.tell == .invitation }) {
            let told: Told = items.allSatisfy({ $0.tell == .invitation }) ? .invitation : .request
            return .compose(title: titleApp, body: "\(items.count) new notifications", conversationId: nil, told: told)
        }
        return .compose(title: titleApp, body: "\(items.count) new notifications", conversationId: nil)
    }
}
