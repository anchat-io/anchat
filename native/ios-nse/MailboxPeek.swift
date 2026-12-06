import CryptoKit
import Foundation

/// `mailbox.peek`: the extension reads what waits in its device's mailbox with no session
/// (server `serverless/mailbox-peek`, `oramahost/mailboxpeek.go`).
///
/// The whole credential is a signature by the mailbox's peek key over
/// `canonical("anchat-mailbox-peek-v1", mailbox_id, after_seq, at_min)`. The bytes are the
/// server's `CanonicalBytes` and the app's `canonicalBytes` (`src/data/crypto/v2/canonical.ts`),
/// reproduced byte for byte and held to ONE vector, `tests/vectors/mailbox-peek.json`
/// (`tests/harness/ios-nse-peek`): each field is `len(4, big-endian) ‖ bytes`, a string in
/// UTF-8, an integer as its DECIMAL string.
///
/// The request has a deadline (`deadline`, 8 s by default): the extension has about 30 s in all
/// and `mailbox.pull` took 1.2-4.2 s when measured. A failure is thrown with its code
/// and nothing else (no mailbox id, no body): the caller keeps the placeholder.
enum MailboxPeek {
    static let label = "anchat-mailbox-peek-v1"
    static let defaultDeadline: TimeInterval = 8

    // MARK: - The signed bytes

    static func canonicalBytes(mailboxId: String, afterSeq: Int64, atMin: Int64) -> Data {
        var out = Data()
        for field in [label, mailboxId, String(afterSeq), String(atMin)] {
            let body = Data(field.utf8)
            var length = UInt32(body.count).bigEndian
            out.append(Data(bytes: &length, count: 4))
            out.append(body)
        }
        return out
    }

    /// The signature of the peek key (the 32-byte seed) over the request's bytes. CryptoKit's
    /// Ed25519 signature is not deterministic: it is judged by VERIFYING, never by its bytes.
    static func signature(seed: Data, mailboxId: String, afterSeq: Int64, atMin: Int64) throws -> Data {
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        return try key.signature(for: canonicalBytes(mailboxId: mailboxId, afterSeq: afterSeq, atMin: atMin))
    }

    /// The request body: `{ mailbox_id, after_seq, at_min, sig }`, `sig` the standard base64.
    static func body(seed: Data, mailboxId: String, afterSeq: Int64, atMin: Int64) throws -> Data {
        let sig = try signature(seed: seed, mailboxId: mailboxId, afterSeq: afterSeq, atMin: atMin)
        let object: [String: Any] = [
            "mailbox_id": mailboxId,
            "after_seq": afterSeq,
            "at_min": atMin,
            "sig": sig.base64EncodedString(),
        ]
        return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    /// The signer's clock as a unix minute, the unit the server judges `at_min` in.
    static func minute(of date: Date) -> Int64 { Int64((date.timeIntervalSince1970 / 60).rounded(.down)) }

    // MARK: - The answer

    struct Deposit: Equatable {
        let seq: Int64
        let blob: Data
    }

    /// The page, as `mailbox.pull` gives it (the fields the extension uses).
    struct Page: Equatable {
        let deposits: [Deposit]
        let more: Bool
    }

    enum PeekError: Error, CustomStringConvertible, Equatable {
        /// The server answered `ok: false`: its code (AUTH_FORBIDDEN, RATE_LIMITED, ...).
        case refused(code: String)
        case http(status: Int)
        case transport(String)
        case shape(String)

        var description: String {
            switch self {
            case .refused(let code): return "the server refused the peek (\(code))"
            case .http(let status): return "the peek answered HTTP \(status)"
            case .transport(let why): return "the peek could not be sent: \(why)"
            case .shape(let why): return "the peek answered a page of another shape: \(why)"
            }
        }
    }

    /// The page in an answer's body: `{ ok: true, result: { deposits: [{ seq, blob (base64) }], more } }`,
    /// or `{ ok: false, error: { code } }`.
    static func parsePage(_ data: Data, httpStatus: Int) throws -> Page {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let ok = root["ok"] as? Bool
        else {
            if httpStatus != 200 { throw PeekError.http(status: httpStatus) }
            throw PeekError.shape("not a JSON envelope")
        }
        guard ok else {
            let code = ((root["error"] as? [String: Any])?["code"] as? String) ?? "UNNAMED"
            throw PeekError.refused(code: code)
        }
        guard let result = root["result"] as? [String: Any],
            let more = result["more"] as? Bool,
            let rows = result["deposits"] as? [[String: Any]]
        else { throw PeekError.shape("no deposits or more") }
        var deposits: [Deposit] = []
        for row in rows {
            guard let seq = (row["seq"] as? NSNumber)?.int64Value, seq >= 1,
                let text = row["blob"] as? String, let blob = Data(base64Encoded: text)
            else { throw PeekError.shape("a deposit lacks a position or a blob") }
            deposits.append(Deposit(seq: seq, blob: blob))
        }
        return Page(deposits: deposits, more: more)
    }

    // MARK: - The request

    /// Asks the mailbox for what lies after `afterSeq`. HTTPS only (the share is refused with another
    /// scheme), no cookies, no cache, `deadline` seconds for the whole of it.
    static func fetch(
        share: PeekShare, afterSeq: Int64, now: Date, deadline: TimeInterval = defaultDeadline
    ) async throws -> Page {
        var request = URLRequest(url: share.peekUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: deadline)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try body(
            seed: share.peekSeed, mailboxId: share.mailboxId, afterSeq: afterSeq, atMin: minute(of: now))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = deadline
        configuration.timeoutIntervalForResource = deadline
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) } catch {
            throw PeekError.transport((error as? URLError).map { "URLError \($0.code.rawValue)" } ?? "an error")
        }
        guard let http = response as? HTTPURLResponse else { throw PeekError.shape("not an HTTP response") }
        return try parsePage(data, httpStatus: http.statusCode)
    }
}

/// A POSITION READ: an account wake names no id, only `p`, the seq of the
/// event it is about on the account's own topic (`user/<uid>/feed`, or `/account` for a security
/// alert). The extension reads that one event from `mailbox-peek` under the same peek key and no
/// session, signed under a label of its own (`anchat-feed-peek-v1`: a page's signature never reads a
/// position, nor the reverse) over `canonical(label, mailbox_id, topic, feed_seq, at_min)`, and is
/// answered the ids a notification is composed from (`oh.FeedItemOf`), nothing else. Held to ONE
/// vector, `tests/vectors/feed-peek.json` (`tests/harness/ios-nse-peek`).
enum FeedPeek {
    static let label = "anchat-feed-peek-v1"

    /// The wake types that carry a position, and the topic it is on.
    static let positionTypes: Set<String> = [
        "message.new", "message.pinned", "group_invitation", "space_started", "badge.sync", "security_alert",
    ]
    static func topic(ofType type: String) -> String { type == "security_alert" ? "account" : "feed" }

    static func canonicalBytes(mailboxId: String, topic: String, feedSeq: Int64, atMin: Int64) -> Data {
        var out = Data()
        for field in [label, mailboxId, topic, String(feedSeq), String(atMin)] {
            let body = Data(field.utf8)
            var length = UInt32(body.count).bigEndian
            out.append(Data(bytes: &length, count: 4))
            out.append(body)
        }
        return out
    }

    static func signature(seed: Data, mailboxId: String, topic: String, feedSeq: Int64, atMin: Int64) throws -> Data {
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        return try key.signature(for: canonicalBytes(mailboxId: mailboxId, topic: topic, feedSeq: feedSeq, atMin: atMin))
    }

    /// The request body: `{ mailbox_id, topic, feed_seq, at_min, sig }`.
    static func body(seed: Data, mailboxId: String, topic: String, feedSeq: Int64, atMin: Int64) throws -> Data {
        let sig = try signature(seed: seed, mailboxId: mailboxId, topic: topic, feedSeq: feedSeq, atMin: atMin)
        let object: [String: Any] = [
            "mailbox_id": mailboxId, "topic": topic, "feed_seq": feedSeq, "at_min": atMin,
            "sig": sig.base64EncodedString(),
        ]
        return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    /// What a position read answers. `absent` (nothing at that seq) and `other` (an event a
    /// notification takes nothing from) are two facts, never one.
    enum Item: Equatable {
        case found(keys: [String: String])
        case absent
        case other(kind: String)
    }

    /// The answer's ids under the keys the extension and the app composed from before
    /// `conversationId`, `roomConversationId`, `messageId`, `spaceId`, `deviceId`.
    static let wakeKeys: [(answer: String, wake: String)] = [
        ("conversation_id", "conversationId"), ("room_conversation_id", "roomConversationId"),
        ("message_id", "messageId"), ("space_id", "spaceId"), ("device_id", "deviceId"),
    ]

    static func parseItem(_ data: Data, httpStatus: Int) throws -> Item {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let ok = root["ok"] as? Bool
        else {
            if httpStatus != 200 { throw MailboxPeek.PeekError.http(status: httpStatus) }
            throw MailboxPeek.PeekError.shape("not a JSON envelope")
        }
        guard ok else {
            let code = ((root["error"] as? [String: Any])?["code"] as? String) ?? "UNNAMED"
            throw MailboxPeek.PeekError.refused(code: code)
        }
        guard let result = root["result"] as? [String: Any] else { throw MailboxPeek.PeekError.shape("no kind") }
        return try item(of: result)
    }

    /// One item of an answer (a single read's result, or an entry of a range's): `kind` and the ids.
    static func item(of result: [String: Any]) throws -> Item {
        guard let kind = result["kind"] as? String else { throw MailboxPeek.PeekError.shape("no kind") }
        if kind == "absent" { return .absent }
        if kind == "other" { return .other(kind: kind) }
        var keys: [String: String] = [:]
        for (answer, wake) in wakeKeys {
            if let value = result[answer] as? String, !value.isEmpty { keys[wake] = value }
        }
        return keys.isEmpty ? .other(kind: kind) : .found(keys: keys)
    }

    /// The wake with the found ids merged in under their keys: what the composer reads, and what the
    /// app reads from the delivered notification (its tap and foreground handler).
    static func merged(_ wake: [String: Any], _ keys: [String: String]) -> [String: Any] {
        var out = wake
        for (key, value) in keys { out[key] = value }
        return out
    }

    /// Reads the event at `feedSeq` of the share's account's `topic`. HTTPS, no cookies, no cache,
    /// `deadline` seconds for the whole of it (the page's own rules).
    static func fetch(
        share: PeekShare, topic: String, feedSeq: Int64, now: Date,
        deadline: TimeInterval = MailboxPeek.defaultDeadline
    ) async throws -> Item {
        var request = URLRequest(url: share.peekUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: deadline)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try body(
            seed: share.peekSeed, mailboxId: share.mailboxId, topic: topic, feedSeq: feedSeq,
            atMin: MailboxPeek.minute(of: now))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = deadline
        configuration.timeoutIntervalForResource = deadline
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) } catch {
            throw MailboxPeek.PeekError.transport((error as? URLError).map { "URLError \($0.code.rawValue)" } ?? "an error")
        }
        guard let http = response as? HTTPURLResponse else { throw MailboxPeek.PeekError.shape("not an HTTP response") }
        return try parseItem(data, httpStatus: http.statusCode)
    }
}

/// A RANGE READ: the iPhone's catch-up. APNs keeps only the LAST notification it holds for a device
/// it cannot reach, so a phone back from a while offline is handed one `message.new` of many and
/// every other chat goes untold. The extension keeps the newest feed position it told
/// (`PeekShareStore.feedToldThrough`) and, on a wake whose `p` is past the next one, reads what
/// lies between in ONE request to `mailbox-peek`, signed under a third label
/// (`anchat-feed-peek-range-v1`: a single read's or a page's signature never reads a range, nor the
/// reverse) over `canonical(label, mailbox_id, topic, after_seq, through_seq, limit, at_min)`. The
/// answer is every position of the window it covers (the newest `limit` of the asked one, `clipped`
/// when longer): the single read's item, `absent` named, and for a message's notice the two of the
/// server's push gates the directory cannot judge (`own`, `notifications_off`). Held to the vectors'
/// `range_cases` (`tests/vectors/feed-peek.json`, `tests/harness/ios-nse-peek`).
enum FeedPeekRange {
    static let label = "anchat-feed-peek-range-v1"
    /// The most positions one read answers (`oh.FeedPeekRangeMax`, the Android `CATCH_UP_WINDOW`).
    static let maxPositions: Int64 = 200

    static func canonicalBytes(
        mailboxId: String, topic: String, afterSeq: Int64, throughSeq: Int64, limit: Int64, atMin: Int64
    ) -> Data {
        var out = Data()
        for field in [label, mailboxId, topic, String(afterSeq), String(throughSeq), String(limit), String(atMin)] {
            let body = Data(field.utf8)
            var length = UInt32(body.count).bigEndian
            out.append(Data(bytes: &length, count: 4))
            out.append(body)
        }
        return out
    }

    static func signature(
        seed: Data, mailboxId: String, topic: String, afterSeq: Int64, throughSeq: Int64, limit: Int64, atMin: Int64
    ) throws -> Data {
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
        return try key.signature(
            for: canonicalBytes(
                mailboxId: mailboxId, topic: topic, afterSeq: afterSeq, throughSeq: throughSeq, limit: limit, atMin: atMin))
    }

    /// The request body: `{ mailbox_id, topic, after_seq, through_seq, limit, at_min, sig }`.
    static func body(
        seed: Data, mailboxId: String, topic: String, afterSeq: Int64, throughSeq: Int64, limit: Int64, atMin: Int64
    ) throws -> Data {
        let sig = try signature(
            seed: seed, mailboxId: mailboxId, topic: topic, afterSeq: afterSeq, throughSeq: throughSeq, limit: limit,
            atMin: atMin)
        let object: [String: Any] = [
            "mailbox_id": mailboxId, "topic": topic, "after_seq": afterSeq, "through_seq": throughSeq,
            "limit": limit, "at_min": atMin, "sig": sig.base64EncodedString(),
        ]
        return try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    }

    /// One position of the window.
    struct Entry: Equatable {
        let seq: Int64
        /// The event's type, `absent` or `other` (the server's `kind`).
        let kind: String
        let item: FeedPeek.Item
        /// A message the account wrote itself (another of its devices).
        let own: Bool
        /// A message of a conversation whose notifications the account turned off, or all of them.
        let notificationsOff: Bool
    }

    /// The window the server covered: every position of (fromSeq, throughSeq], oldest first.
    struct Window: Equatable {
        let fromSeq: Int64
        let throughSeq: Int64
        let clipped: Bool
        let entries: [Entry]

        func entry(at seq: Int64) -> Entry? {
            guard seq > fromSeq, seq <= throughSeq else { return nil }
            return entries[Int(seq - fromSeq - 1)]
        }
    }

    /// The answer, held to the request: the top asked, a floor at or above the one asked, and one
    /// entry for every position in between, in order. Anything else is a broken answer (thrown),
    /// never a shorter window read as "nothing there".
    static func parseWindow(_ data: Data, httpStatus: Int, afterSeq: Int64, throughSeq: Int64) throws -> Window {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
            let ok = root["ok"] as? Bool
        else {
            if httpStatus != 200 { throw MailboxPeek.PeekError.http(status: httpStatus) }
            throw MailboxPeek.PeekError.shape("not a JSON envelope")
        }
        guard ok else {
            let code = ((root["error"] as? [String: Any])?["code"] as? String) ?? "UNNAMED"
            throw MailboxPeek.PeekError.refused(code: code)
        }
        guard let result = root["result"] as? [String: Any],
            let from = (result["from_seq"] as? NSNumber)?.int64Value,
            let through = (result["through_seq"] as? NSNumber)?.int64Value,
            let clipped = result["clipped"] as? Bool,
            let rows = result["items"] as? [[String: Any]]
        else { throw MailboxPeek.PeekError.shape("no window") }
        guard through == throughSeq, from >= afterSeq, from < through, through - from <= maxPositions,
            Int64(rows.count) == through - from
        else { throw MailboxPeek.PeekError.shape("a window other than the one asked") }
        var entries: [Entry] = []
        entries.reserveCapacity(rows.count)
        for (index, row) in rows.enumerated() {
            guard let seq = (row["seq"] as? NSNumber)?.int64Value, seq == from + Int64(index) + 1,
                let kind = row["kind"] as? String
            else { throw MailboxPeek.PeekError.shape("the window's positions are not in order") }
            entries.append(
                Entry(
                    seq: seq, kind: kind, item: try FeedPeek.item(of: row),
                    own: row["own"] as? Bool ?? false, notificationsOff: row["notifications_off"] as? Bool ?? false))
        }
        return Window(fromSeq: from, throughSeq: through, clipped: clipped, entries: entries)
    }

    /// Reads (afterSeq, throughSeq] of the share's account's `topic`, at most `limit` positions.
    /// HTTPS, no cookies, no cache, `deadline` seconds for the whole of it.
    static func fetch(
        share: PeekShare, topic: String, afterSeq: Int64, throughSeq: Int64, limit: Int64, now: Date,
        deadline: TimeInterval
    ) async throws -> Window {
        var request = URLRequest(url: share.peekUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: deadline)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try body(
            seed: share.peekSeed, mailboxId: share.mailboxId, topic: topic, afterSeq: afterSeq, throughSeq: throughSeq,
            limit: limit, atMin: MailboxPeek.minute(of: now))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = deadline
        configuration.timeoutIntervalForResource = deadline
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: request) } catch {
            throw MailboxPeek.PeekError.transport((error as? URLError).map { "URLError \($0.code.rawValue)" } ?? "an error")
        }
        guard let http = response as? HTTPURLResponse else { throw MailboxPeek.PeekError.shape("not an HTTP response") }
        return try parseWindow(data, httpStatus: http.statusCode, afterSeq: afterSeq, throughSeq: throughSeq)
    }
}

/// THE FEED CAUGHT UP ON AN IPHONE: the twin of Android's `catchUpFeed` (wakePosition.ts) and
/// `WakeComposer.postFeedWakes`. Pure: the window read, the wake and the account's directory in;
/// the notifications to post out.
///
/// Every `message.notice` of the gap (after the position told last, before the wake's) is a message
/// this phone was not told of. What the server would not have woken for is left out as it left it
/// out: the account's own messages (`own`), a conversation whose notifications it turned off or all
/// of them (`notificationsOff`; a mention past a conversation's switch cannot be seen from a notice,
/// so it is not caught up either, as on Android). Each other is composed as the server wake it would
/// have been (`WakeComposer.compose`: the directory's names, the mute, the generic wording when a
/// name is missing); a muted one is left out. Of those shown, the newest are posted one by one —
/// `postedMax` in all with the wake's own, which the extension delivers itself — each quiet (only
/// the newest makes a sound, the server's rule); the older rest are ONE summary naming
/// nobody ("N new messages").
enum FeedCatchUp {
    /// At most this many caught-up messages are shown one by one (the newest, the wake's own
    /// included); every other shown one is counted in ONE summary. Five (was 20): a
    /// phone back from a sleep showed a wall of notifications that buried the newest; five are what
    /// the shade shows at a glance, and the summary says how many more there are. Android's twin is
    /// `CATCH_UP_POSTED_MAX` (src/infrastructure/notify/wakePosition.ts).
    static let postedMax = 5
    static let summaryOne = "1 new message"
    static let summaryManySuffix = " new messages"
    static let messageType = "message.new"

    static func summaryText(_ count: Int) -> String { count == 1 ? summaryOne : "\(count)\(summaryManySuffix)" }

    /// A caught-up message to post: its position, the wake it would have been (`p` its own, the
    /// ids merged in: what the app's tap reads) and what it says.
    struct Shown {
        let seq: Int64
        let wake: [String: Any]
        let title: String
        let body: String
        /// The thread: the chat's (the group's for a room's message, as a server wake's).
        let thread: String?
        /// Why a name is generic, for the log (never a name); nil when composed from the directory.
        let genericReason: String?
    }

    struct Skipped: Equatable {
        var own = 0
        var off = 0
        var muted = 0
        /// A notice the server answered with no ids (`other`), or one the composer would not compose.
        var other = 0
    }

    struct Plan {
        /// Posted one by one, oldest first.
        let posted: [Shown]
        /// How many older ones the summary stands for (0: no summary).
        let summarized: Int
        let skipped: Skipped
        /// What the plan adds to the icon: every message it tells, the summary's included.
        var badgeItems: Int { posted.count + summarized }
    }

    /// The plan for the gap of `window` below `p`. `ownShown`: whether the wake's own notification
    /// is shown (it takes one of the `postedMax`).
    static func plan(
        wake: [String: Any], p: Int64, window: FeedPeekRange.Window, directory: NotificationDirectory?,
        directoryProblem: String?, ownShown: Bool, now: Date
    ) -> Plan {
        var skipped = Skipped()
        var shown: [Shown] = []
        for entry in window.entries where entry.seq < p && entry.kind == "message.notice" {
            // MUTATION: the account's own messages caught up — a phone tells its owner what they wrote.
            if entry.own {
                skipped.own += 1
                continue
            }
            // MUTATION: the switch not read — a conversation turned off rings for every missed message.
            if entry.notificationsOff {
                skipped.off += 1
                continue
            }
            guard case .found(let keys) = entry.item else {
                skipped.other += 1
                continue
            }
            var gapWake = FeedPeek.merged(wake, keys)
            gapWake["p"] = entry.seq
            gapWake["silent"] = true
            switch WakeComposer.compose(wake: gapWake, directory: directory, directoryProblem: directoryProblem, now: now) {
            case .composed(let title, let body):
                shown.append(Shown(seq: entry.seq, wake: gapWake, title: title, body: body, thread: keys["conversationId"], genericReason: nil))
            case .generic(let title, let body, let reason):
                shown.append(Shown(seq: entry.seq, wake: gapWake, title: title, body: body, thread: keys["conversationId"], genericReason: reason))
            case .quiet:
                // MUTATION: the mute not judged — a muted public group rings for every missed message.
                skipped.muted += 1
            case .keepPlaceholder:
                skipped.other += 1
            }
        }
        let room = max(0, postedMax - (ownShown ? 1 : 0))
        // MUTATION: every caught-up message posted — a phone back from a day asleep posts hundreds.
        let summarized = max(0, shown.count - room)
        return Plan(posted: Array(shown.dropFirst(summarized)), summarized: summarized, skipped: skipped)
    }

    /// A caught-up notification's identifier: by account and position, so a position posted again
    /// (a catch-up cut short, then done by the next wake) replaces itself.
    static func identifier(account: String, seq: Int64) -> String { "feed:\(account):\(seq)" }
    static func summaryIdentifier(account: String) -> String { "feed-summary:\(account)" }

    /// The delivered notifications a catch-up replaces: a `message.new` of this account's tag at a
    /// position the catch-up posts, delivered earlier with the generic wording (its wake's position
    /// was not read then, and the told position did not move past it).
    static func replaced(delivered: [(id: String, wake: [String: Any]?)], tag: String, positions: Set<Int64>) -> [String] {
        delivered.compactMap { note in
            guard let wake = note.wake, wake["type"] as? String == messageType, wake["t"] as? String == tag,
                let p = (wake["p"] as? NSNumber)?.int64Value, positions.contains(p)
            else { return nil }
            return note.id
        }
    }
}
