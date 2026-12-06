import Foundation
import UserNotifications
import os

/// Rewrites each alert push from the device's own notification directory. The push is content-free: title
/// "AnChat", a constant placeholder body, and in the custom data no id:
/// a wake about an item carries its position `p` on the account's own topic, which the
/// extension reads first (`FeedPeek`) and merges in as the ids it composes from. iOS
/// runs this extension only for an alert with `aps.mutable-content = 1`.
///
/// The directory is read through `NotificationDirectoryStore`, the same Swift file
/// the app builds: the account is the one the wake's tag `t` maps to through the
/// phone's `PushTagStore` (a deposit's, every wake's: no
/// wake names an account), so a phone with several accounts names each push from the
/// right account's file. The extension
/// decrypts no message. (One wake type is the exception, `deposit`: the extension reads the
/// device's mailbox with the peek key and opens only the outer layer of each deposit, to say
/// what arrived or that nothing did, `DepositTelling`)
///
/// NO NAME, GENERIC WORDING, LOGGED. When the directory cannot name a wake (it is
/// missing, the phone has not been unlocked since boot so the key is out of reach, an
/// id it does not know) the wake's generic wording from the shared table is used,
/// exactly as Android's composer does, and the reason is logged at a level Console
/// shows. A push that cannot be composed at all (no wake data, another version, a
/// type the table does not hold) is delivered unchanged, also logged. A reason never
/// holds a name or an id.
final class NotificationService: UNNotificationServiceExtension {
    private static let log = Logger(subsystem: "io.anchat.notification-service", category: "compose")

    /// The key expo-notifications reads a remote push's data from: the Orama APNs provider
    /// nests the wake there (core/pkg/push/providers/apns/apns.go, `root["body"] = data`).
    private static let wakeKey = "body"

    /// The title of every notification with "Show in notifications: Nothing".
    static let hiddenTitle = "AnChat"

    private let lock = NSLock()
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        lock.lock()
        self.contentHandler = contentHandler
        self.bestAttempt = request.content
        lock.unlock()
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent else {
            Self.log.error("kept placeholder: the content is not mutable")
            deliver()
            return
        }
        if Self.wakeType(content.userInfo) == Self.depositType {
            // The peek reads the network: the content handler is called when it ends (or when the
            // system is about to kill the extension, with the placeholder: `deliver` runs once).
            Task { [self] in
                await tellDeposit(for: content)
                deliver()
            }
            return
        }
        // A server wake's badge is not this device's number: the server counts only what it still
        // sees (its public groups), not the DMs and private groups the device opens.
        // It is dropped before anything is delivered (a timeout included), and composed below the
        // deposit way, or left unset: never a wrong number. Nothing here waits for the server to
        // stop sending one.
        content.badge = nil
        setBestAttempt(content)
        // A wake about an item names no id, only its position `p` on the account's own
        // topic. The item is read first (`FeedPeek`, the network: the content handler is called when
        // it ends, or at the system's timeout with the best attempt), merged into the wake under the
        // keys composed from, and only then composed.
        if let position = Self.position(of: content.userInfo) {
            let started = Date()
            Task { [self] in
                if position.type == FeedCatchUp.messageType {
                    // A `message.new` catches the feed up: APNs keeps only the last notification for a
                    // device it cannot reach, so this wake may stand for several messages.
                    switch await catchUpFeed(position, into: content, started: started) {
                    case .toldBefore:
                        setBestAttempt(UNMutableNotificationContent())
                        Self.log.notice("catch_up.told_before: the wake's position was told already")
                    case .told:
                        composeServerWake(content)
                    }
                } else {
                    await resolvePosition(position, into: content)
                    composeServerWake(content)
                }
                deliver()
            }
            return
        }
        composeServerWake(content)
        deliver()
    }

    /// Composes a server wake from the push's data (with the ids a position read merged in) and the
    /// account's directory, and makes it the best attempt.
    private func composeServerWake(_ content: UNMutableNotificationContent) {
        let read = Self.serverWake(content.userInfo, now: Date())
        switch read.outcome {
        case .composed(let title, let body):
            content.badge = Self.badge(of: read, onNote: Self.noteBadge)
            apply(title: title, body: body, thread: Self.conversationId(content.userInfo), to: content)
            Self.log.notice("composed from the directory")
        case .generic(let title, let body, let reason):
            content.badge = Self.badge(of: read, onNote: Self.noteBadge)
            apply(title: title, body: body, thread: Self.conversationId(content.userInfo), to: content)
            Self.log.error("used the generic wording: \(reason, privacy: .public)")
        case .quiet(let reason):
            // Nothing to tell: an EMPTY content, the one code path a quiet deposit page takes.
            setBestAttempt(UNMutableNotificationContent())
            Self.log.notice("nothing to tell: \(reason, privacy: .public)")
        case .keepPlaceholder(let reason):
            Self.log.error("kept placeholder: \(reason, privacy: .public)")
        }
    }

    // MARK: - A position

    /// A wake's position: its type carries one (`FeedPeek.positionTypes`) and `p` is a seq.
    struct Position: Equatable {
        let type: String
        let seq: Int64
    }

    static func position(of userInfo: [AnyHashable: Any]) -> Position? {
        guard let wake = userInfo[wakeKey] as? [String: Any], let type = wake["type"] as? String,
            FeedPeek.positionTypes.contains(type),
            let seq = (wake["p"] as? NSNumber)?.int64Value, seq >= 1
        else { return nil }
        return Position(type: type, seq: seq)
    }

    /// Reads the item at the position and merges its ids into the wake, in `userInfo["body"]`, which
    /// the composer, the app's foreground handler and its tap read. What could not be read leaves the
    /// wake as it came (the generic wording), said by name; a reason holds no id and no account.
    @discardableResult
    private func resolvePosition(_ position: Position, into content: UNMutableNotificationContent) async -> Bool {
        let wake = content.userInfo[Self.wakeKey] as? [String: Any]
        let note: (String) -> Void = { reason in Self.log.error("feed_peek: \(reason, privacy: .public)") }
        guard let account = Self.wakeAccount(wake, onNote: note), wake != nil else { return false }
        guard let share = Self.share(of: account, onNote: note) else { return false }
        return await readPosition(position, share: share, into: content)
    }

    /// The account's peek share, or nil, said why.
    private static func share(of account: String, onNote note: (String) -> Void) -> PeekShare? {
        do {
            guard let share = try PeekShare.load(accountId: account) else {
                note("no peek share for the account: none was written")
                return nil
            }
            return share
        } catch {
            note("no peek share for the account: \(DepositTelling.why(error))")
            return nil
        }
    }

    /// Reads the one item at the position and merges it in. True when the position was READ (an
    /// item, `absent` or `other`): what moves the told feed position; false when the read failed.
    private func readPosition(_ position: Position, share: PeekShare, into content: UNMutableNotificationContent) async -> Bool {
        let note: (String) -> Void = { reason in Self.log.error("feed_peek: \(reason, privacy: .public)") }
        let item: FeedPeek.Item
        do {
            item = try await FeedPeek.fetch(
                share: share, topic: FeedPeek.topic(ofType: position.type), feedSeq: position.seq, now: Date())
        } catch {
            note("the position was not read: \(error)")
            return false
        }
        merge(item, into: content)
        return true
    }

    /// Merges a read item into the wake (`userInfo["body"]`); an absent or other one is said by name
    /// and leaves the wake as it came (the generic wording).
    private func merge(_ item: FeedPeek.Item, into content: UNMutableNotificationContent) {
        let note: (String) -> Void = { reason in Self.log.error("feed_peek: \(reason, privacy: .public)") }
        guard let wake = content.userInfo[Self.wakeKey] as? [String: Any] else { return }
        switch item {
        case .absent:
            note("feed_peek.absent: the topic holds nothing at the position")
        case .other(let kind):
            note("feed_peek.other: the event there is a \(kind)")
        case .found(let keys):
            var userInfo = content.userInfo
            userInfo[Self.wakeKey] = FeedPeek.merged(wake, keys)
            content.userInfo = userInfo
            setBestAttempt(content)
            Self.log.notice("feed_peek: read the wake's item")
        }
    }

    // MARK: - The feed caught up (APNs keeps one notification for a device it cannot reach)

    enum CatchUpResult: Equatable {
        /// The wake's position is at or under the one told: nothing is shown again.
        case toldBefore
        /// The wake is composed as usual (its item merged in when read).
        case told
    }

    /// The extension's whole budget is about 30 s (`serviceExtensionTimeWillExpire` then): the range
    /// read gets at most this deadline, and nothing more is posted past `postBy` (the wake's own
    /// content is still delivered).
    static let rangeReadDeadline: TimeInterval = 10
    static let postBy: TimeInterval = 24

    /// One account's catch-ups run one at a time: two wakes read and move one told position.
    private static let turns = FeedTurns()

    /// The twin of Android's `runFeedCatchUp` (wakePositionTask.ts): reads the account's feed from
    /// the newest position told to the wake's, posts the gap's messages (`FeedCatchUp.plan`), merges
    /// the wake's own item, and moves the told position to the wake's only when everything was read
    /// and posted. Every way out is said by name (`catch_up.*`); never an id, an account or a count
    /// of anything but notifications.
    private func catchUpFeed(_ position: Position, into content: UNMutableNotificationContent, started: Date) async -> CatchUpResult {
        let note: (String) -> Void = { reason in Self.log.error("catch_up: \(reason, privacy: .public)") }
        let wake = content.userInfo[Self.wakeKey] as? [String: Any]
        guard let account = Self.wakeAccount(wake, onNote: note), let wake else { return .told }
        guard let share = Self.share(of: account, onNote: note) else { return .told }
        return await Self.turns.run(account) { [self] in
            let p = position.seq
            var told: Int64?
            do { told = try PeekShareStore.feedToldThrough(accountId: account) } catch {
                // The record cannot be read: the wake alone, as before any catch-up (a gap is not told,
                // a told message is not told twice), said by name; the record is left as it is.
                note("catch_up.told_unreadable: \(DepositTelling.why(error))")
                _ = await readPosition(position, share: share, into: content)
                return .told
            }
            // MUTATION: a told wake shown again — a redelivered or overtaken wake rings twice.
            if let told, told >= p { return .toldBefore }
            guard let told, told < p - 1 else {
                // Nothing between: the wake's own item, the single read.
                if await readPosition(position, share: share, into: content) { advance(account, to: p, onNote: note) }
                return .told
            }
            let window: FeedPeekRange.Window
            do {
                let remaining = Self.postBy - Date().timeIntervalSince(started)
                guard remaining > 2 else {
                    note("catch_up.out_of_time: no time left to read the range")
                    return .told
                }
                window = try await FeedPeekRange.fetch(
                    share: share, topic: FeedPeek.topic(ofType: position.type), afterSeq: told, throughSeq: p,
                    limit: FeedPeekRange.maxPositions, now: Date(), deadline: min(Self.rangeReadDeadline, remaining))
            } catch {
                // MUTATION: moved after a failed read — the gap below this wake is never told.
                note("catch_up.unread: the range was not read: \(error)")
                return .told
            }
            if window.clipped { note("catch_up.clipped: the gap is longer than one read; its older part is not told") }
            if let own = window.entry(at: p) { merge(own.item, into: content) }
            let merged = content.userInfo[Self.wakeKey] as? [String: Any] ?? wake
            let directory: NotificationDirectory?
            var directoryProblem: String?
            do { directory = try NotificationDirectory.load(accountId: account) } catch {
                directory = nil
                directoryProblem = Self.directoryProblem(error)
            }
            let ownShown: Bool
            switch WakeComposer.compose(wake: merged, directory: directory, directoryProblem: directoryProblem, now: Date()) {
            case .composed, .generic: ownShown = true
            case .quiet, .keepPlaceholder: ownShown = false
            }
            let plan = FeedCatchUp.plan(
                wake: wake, p: p, window: window, directory: directory, directoryProblem: directoryProblem,
                ownShown: ownShown, now: Date())
            let posted = await post(plan, account: account, tag: wake["t"] as? String ?? "", started: started, onNote: note)
            Self.log.notice(
                "catch_up: gap=\(window.entries.count - 1, privacy: .public) posted=\(posted.posted, privacy: .public) summarized=\(posted.summarized, privacy: .public) own=\(plan.skipped.own, privacy: .public) off=\(plan.skipped.off, privacy: .public) muted=\(plan.skipped.muted, privacy: .public) other=\(plan.skipped.other, privacy: .public) clipped=\(window.clipped, privacy: .public)")
            // Moved only past what was read AND posted: a catch-up cut short is done again by the next
            // wake, each position replacing itself (its identifier).
            if posted.complete { advance(account, to: p, onNote: note) }
            // What it told counts on the icon: added to the extension's counter, which the wake's own
            // badge (base + told since) then reads, or the next told wake's when this one is quiet.
            if posted.posted + posted.summarized > 0, let base = directory?.badgeBase {
                do {
                    _ = try PeekShareStore.addToldSinceBase(
                        accountId: account, baseAt: base.at, adding: posted.posted + posted.summarized)
                } catch { Self.noteBadge("the badge counter was not written: \(DepositTelling.why(error))") }
            }
            return .told
        }
    }

    private func advance(_ account: String, to seq: Int64, onNote note: (String) -> Void) {
        do { try PeekShareStore.advanceFeedToldThrough(accountId: account, seq: seq) } catch {
            note("catch_up.told_unwritten: \(DepositTelling.why(error))")
        }
    }

    /// Posts a plan: the summary first (oldest), then each message oldest first, so the newest is on
    /// top below the wake's own. Each is a request of its own (`UNUserNotificationCenter.add` from the
    /// extension), keyed by position; a delivered generic one at a position posted is taken down first.
    /// Stops by name past `postBy`.
    private func post(
        _ plan: FeedCatchUp.Plan, account: String, tag: String, started: Date, onNote note: (String) -> Void
    ) async -> (posted: Int, summarized: Int, complete: Bool) {
        if plan.posted.isEmpty && plan.summarized == 0 { return (0, 0, true) }
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications().map { note in
            (id: note.request.identifier, wake: note.request.content.userInfo[Self.wakeKey] as? [String: Any])
        }
        let stale = FeedCatchUp.replaced(delivered: delivered, tag: tag, positions: Set(plan.posted.map(\.seq)))
        if !stale.isEmpty { center.removeDeliveredNotifications(withIdentifiers: stale) }
        let namesShown = NotificationShown.namesShown(onProblem: { reason in Self.log.error("\(reason, privacy: .public)") })
        let generic = WakeComposer.table.rules[FeedCatchUp.messageType]?.genericText ?? FeedCatchUp.summaryOne
        // The summary first (it stands for the oldest), then each message oldest first.
        var requests: [(request: UNNotificationRequest, isSummary: Bool)] = []
        if plan.summarized > 0 {
            let content = UNMutableNotificationContent()
            content.title = Self.hiddenTitle
            content.body = FeedCatchUp.summaryText(plan.summarized)
            let request = UNNotificationRequest(
                identifier: FeedCatchUp.summaryIdentifier(account: account), content: content, trigger: nil)
            requests.append((request, true))
        }
        for shown in plan.posted {
            let content = UNMutableNotificationContent()
            // "Show in notifications: Nothing": the app's name, the type's generic line, no thread.
            content.title = namesShown ? shown.title : Self.hiddenTitle
            content.body = namesShown ? shown.body : generic
            if namesShown, let thread = shown.thread { content.threadIdentifier = thread }
            // The tap reads the wake under "body", as on the wake's own notification. No sound: only
            // the newest of a burst makes one (the wake's own).
            content.userInfo = [Self.wakeKey: shown.wake]
            if let reason = shown.genericReason { note("catch_up.generic: \(reason)") }
            let request = UNNotificationRequest(
                identifier: FeedCatchUp.identifier(account: account, seq: shown.seq), content: content, trigger: nil)
            requests.append((request, false))
        }
        var messagesPosted = 0
        var summaryPosted = false
        var complete = true
        for (index, entry) in requests.enumerated() {
            // MUTATION: posted past the budget — the system kills the extension and the wake's own is lost.
            guard Date().timeIntervalSince(started) < Self.postBy else {
                note("catch_up.out_of_time: posted \(index) of \(requests.count)")
                complete = false
                break
            }
            do {
                try await center.add(entry.request)
                if entry.isSummary { summaryPosted = true } else { messagesPosted += 1 }
            } catch {
                note("catch_up.post_failed: \(error.localizedDescription)")
                complete = false
            }
        }
        return (messagesPosted, summaryPosted ? plan.summarized : 0, complete)
    }

    /// The system is about to kill the extension: deliver what there is (the
    /// composed content once it exists, else the push as it arrived).
    override func serviceExtensionTimeWillExpire() {
        Self.log.error("kept best attempt: the extension ran out of time")
        deliver()
    }

    // MARK: - A deposit

    /// The wake type of a deposit push (`mailbox-push-handler`): `{ v, type: "deposit", t }` (
    /// the device's tag, never an account).
    static let depositType = "deposit"

    /// The account a wake's tag `t` names on this phone, or nil: no tag, a tag the table does not
    /// hold (`push.tag_unknown`, never "the active account"), or a table that does not open. The
    /// reason is logged; it holds neither the tag nor an account. Every wake is read this way; a `recipientUserId` a wake might still carry is never read.
    static func wakeAccount(_ wake: [String: Any]?, onNote: (String) -> Void) -> String? {
        guard let tag = wake?["t"] as? String, !tag.isEmpty else {
            onNote("the wake carries no tag")
            return nil
        }
        do {
            guard let account = try PushTagStore.account(forTag: tag) else {
                onNote("push.tag_unknown: the tag names no account on this phone")
                return nil
            }
            return account
        } catch {
            onNote("push.tag_store_unreadable: the tag table could not be read")
            return nil
        }
    }

    static func wakeType(_ userInfo: [AnyHashable: Any]) -> String? {
        (userInfo[wakeKey] as? [String: Any])?["type"] as? String
    }

    /// The production steps of `DepositTelling`.
    private static let depositSteps = DepositTelling.Steps(
        loadShare: { try PeekShare.load(accountId: $0) },
        toldThrough: { try PeekShareStore.toldThrough(accountId: $0, mailboxId: $1) },
        fetch: { share, after, now in try await MailboxPeek.fetch(share: share, afterSeq: after, now: now) },
        peekDeposit: { try CoreDepositPeek.peek(deposit: $0, mailboxId: $1, ring: $2) },
        loadDirectory: { try NotificationDirectory.load(accountId: $0) },
        advanceToldThrough: { try PeekShareStore.advanceToldThrough(accountId: $0, mailboxId: $1, seq: $2) },
        addToldSinceBase: { try PeekShareStore.addToldSinceBase(accountId: $0, baseAt: $1, adding: $2) },
        now: { Date() })

    /// Says what the deposits of a `deposit` push tell and hands the result to the best attempt.
    /// A page with nothing to tell is an EMPTY content: iOS shows nothing once the extension holds
    /// `com.apple.developer.usernotifications.filtering`, and the push as it arrived until then. One
    /// code path; nothing here knows which of the two the phone is in.
    private func tellDeposit(for content: UNMutableNotificationContent) async {
        let wake = content.userInfo[Self.wakeKey] as? [String: Any]
        let note: (String) -> Void = { reason in Self.log.error("deposit: \(reason, privacy: .public)") }
        let outcome = await DepositTelling.run(
            accountId: Self.wakeAccount(wake, onNote: note), steps: Self.depositSteps, onNote: note)
        switch outcome {
        case .keepPlaceholder(let reason):
            Self.log.error("kept placeholder: \(reason, privacy: .public)")
        case .nothing(let counts):
            setBestAttempt(UNMutableNotificationContent())
            let reason = DepositTelling.nothingReason(counts)
            Self.log.notice("deposit: nothing to tell (\(reason, privacy: .public)) \(Self.said(counts), privacy: .public)")
        case .compose(let title, let body, let conversationId, let counts, let badge, let roomConversationId, let told):
            // The chat's thread: a room's own, else the chat's (apply drops it under "Nothing").
            apply(title: title, body: body, thread: conversationId.map { roomConversationId ?? $0 }, to: content)
            // A deposit push carries no badge (the server sends no count): the icon shows the app's
            // base plus what this extension told since. Left as it arrived when it cannot be composed.
            if let badge { content.badge = NSNumber(value: badge) }
            if conversationId != nil || told != nil {
                // The tap: the wake data the app reads (`depositTapHintRoute`) carries the chat, and
                // for a room the room inside it, as a server wake does (`roomConversationId`); or,
                // for requests and invitations, that the requests screen is the place (`told`): an
                // invitation lays in no conversation row a pull could find.
                var carried = wake ?? [:]
                if let conversationId {
                    carried["conversationId"] = conversationId
                    carried["roomConversationId"] = roomConversationId ?? ""
                }
                if let told { carried["told"] = told.rawValue }
                var userInfo = content.userInfo
                userInfo[Self.wakeKey] = carried
                content.userInfo = userInfo
            }
            setBestAttempt(content)
            Self.log.notice("deposit: told \(Self.said(counts), privacy: .public)")
        }
    }

    private static func said(_ counts: DepositTelling.Counts) -> String {
        "deposits=\(counts.deposits) told=\(counts.told) refused=\(counts.refused) more=\(counts.more)"
    }

    // MARK: - Composition

    /// Makes the composed text the best attempt, with `thread` (the chat it belongs to) as its
    /// thread: iOS groups a chat's notifications by it. Under "Nothing" neither a name nor a thread:
    /// a thread per chat groups the lock screen by chat, which tells who is who as a name would.
    private func apply(title: String, body: String, thread: String?, to content: UNMutableNotificationContent) {
        // "Show in notifications: Nothing": the push's own title and placeholder stay, the
        // type's generic line, and no thread names a chat. The mute, the badge and the tap's data
        // are decided as composed: only what is SHOWN changes.
        // MUTATION: the setting not read — "Nothing" still titles a notification with a name.
        guard NotificationShown.namesShown(onProblem: { reason in Self.log.error("\(reason, privacy: .public)") }) else {
            content.title = Self.hiddenTitle
            // MUTATION: a thread kept under "Nothing" — the lock screen stacks each chat apart.
            content.threadIdentifier = ""
            Self.log.notice("names hidden by the setting")
            setBestAttempt(content)
            return
        }
        content.title = title
        content.body = body
        // userInfo and sound stay as they arrived: the tap routing and the quiet banner are
        // the server's decisions. The badge is the device's (`badge(of:)` for a server wake,
        // `tellDeposit` for a deposit), never the count a push arrived with.
        if let thread { content.threadIdentifier = thread }
        setBestAttempt(content)
    }

    /// A server wake as the extension read it: what to show, and what the badge is composed from.
    struct ServerWake {
        let outcome: WakeComposer.Outcome
        /// The account the wake is for; nil when it names none.
        let recipient: String?
        /// The app's badge base from that account's directory; nil when none could be read.
        let badgeBase: NotificationDirectory.BadgeBase?
        /// What the outcome adds to the icon (`WakeComposer.badgeItems`).
        let badgeItems: Int
    }

    static func serverWake(_ userInfo: [AnyHashable: Any], now: Date) -> ServerWake {
        guard let wake = userInfo[wakeKey] as? [String: Any] else {
            return ServerWake(
                outcome: .keepPlaceholder(reason: "the push carries no wake data under \"\(wakeKey)\""),
                recipient: nil, badgeBase: nil, badgeItems: 0)
        }
        guard (wake["v"] as? Int) == WakeComposer.version else {
            return ServerWake(
                outcome: .keepPlaceholder(reason: "the wake is not version \(WakeComposer.version)"),
                recipient: nil, badgeBase: nil, badgeItems: 0)
        }
        // No directory to read is not a reason to hide the push: the type's generic
        // wording is used and the reason logged (the rule Android's composer follows).
        // The directory is read for every type: the badge's base is in it. The account is
        // the tag's.
        // MUTATION: the account read from a `recipientUserId` key — a wake naming one is believed.
        var tagProblem = "the wake's tag names no account on this phone"
        guard let recipient = wakeAccount(wake, onNote: { tagProblem = $0 }) else {
            let outcome = WakeComposer.compose(
                wake: wake, directory: nil, directoryProblem: tagProblem, now: now)
            return ServerWake(outcome: outcome, recipient: nil, badgeBase: nil, badgeItems: 0)
        }
        let outcome: WakeComposer.Outcome
        let directory: NotificationDirectory?
        do {
            let loaded = try NotificationDirectory.load(accountId: recipient)
            directory = loaded
            outcome = WakeComposer.compose(wake: wake, directory: loaded, now: now)
        } catch {
            directory = nil
            outcome = WakeComposer.compose(
                wake: wake, directory: nil, directoryProblem: Self.directoryProblem(error), now: now)
        }
        return ServerWake(
            outcome: outcome, recipient: recipient, badgeBase: directory?.badgeBase,
            badgeItems: WakeComposer.badgeItems(wake: wake, outcome: outcome))
    }

    private static func noteBadge(_ reason: String) {
        log.error("badge: \(reason, privacy: .public)")
    }

    /// A told server wake's badge, the deposit way (`DepositTelling`): the app's base plus everything
    /// the extension told since that base was written, this wake included. Nil (the badge left
    /// unset) when there is no base or the counter cannot be written: never a wrong number.
    static func badge(of read: ServerWake, onNote: (String) -> Void) -> NSNumber? {
        guard let recipient = read.recipient, let base = read.badgeBase else { return nil }
        do {
            let told = try PeekShareStore.addToldSinceBase(accountId: recipient, baseAt: base.at, adding: read.badgeItems)
            return NSNumber(value: base.count + told)
        } catch {
            onNote("the badge counter was not written: \(DepositTelling.why(error))")
            return nil
        }
    }

    /// Why the directory could not be read, as a fixed text per case. The error's
    /// own description is never logged: an unreadable file's carries its path,
    /// and the path carries the account id (the log is `.public`).
    static func directoryProblem(_ error: Error) -> String {
        switch error as? NotificationDirectory.LoadError {
        case .missing: return "no directory written for this account yet"
        case .unreadable: return "the directory could not be read"
        case .malformed: return "the directory is malformed"
        case nil: return "the directory could not be loaded"
        }
    }

    private static func conversationId(_ userInfo: [AnyHashable: Any]) -> String? {
        let wake = userInfo[wakeKey] as? [String: Any]
        return (wake?["conversationId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    // MARK: - Delivery

    private func setBestAttempt(_ content: UNNotificationContent) {
        lock.lock()
        bestAttempt = content
        lock.unlock()
    }

    /// Hands the best attempt to the system exactly once: the handler must not be
    /// called twice, and the timeout can race the normal path.
    private func deliver() {
        lock.lock()
        let handler = contentHandler
        let content = bestAttempt
        contentHandler = nil
        lock.unlock()
        guard let handler, let content else { return }
        handler(content)
    }
}

/// One account's catch-ups, one at a time within the extension's process (iOS may run two
/// `didReceive` at once): each waits for the one before it, whatever that one's outcome.
actor FeedTurns {
    private var tails: [String: Task<Void, Never>] = [:]

    func run<T: Sendable>(_ account: String, _ work: @escaping @Sendable () async -> T) async -> T {
        let before = tails[account]
        let task = Task<T, Never> {
            await before?.value
            return await work()
        }
        let tail = Task<Void, Never> { _ = await task.value }
        tails[account] = tail
        let value = await task.value
        if tails[account] == tail { tails[account] = nil }
        return value
    }
}
