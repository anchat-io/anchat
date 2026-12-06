import Foundation

/// What the extension does for a `deposit` push, as one function over
/// injected steps so every failure can be run on a Mac (`tests/harness/ios-nse-peek`).
///
///  1. the account's share (keys, mailbox, peek URL) and `told_through`;
///  2. `mailbox.peek` after `told_through`;
///  3. the outer layer of each deposit in the Rust core (a refusal is skipped and counted);
///  4. the decision over the page (`DepositTeller`);
///  5. `told_through` moved to the page's last position, and the outcome.
///
/// FAIL OPEN. Every failure before the page is read (no share, a phone not unlocked since boot,
/// the network, the server's refusal) is `keepPlaceholder` with its reason: the push iOS got is
/// shown. A failure never hides a push. Only a page that was read and judged can be `nothing`.
/// The extension steps no ratchet, writes no message row and acknowledges nothing: it only reads.
///
/// LOGGING. A reason is a fixed text per step and case (`why`), never an error's own description: an
/// unreadable file's carries its path, and the path carries the account id, and the log is public.
/// The counts are numbers.
enum DepositTelling {
    enum Outcome: Equatable {
        case keepPlaceholder(reason: String)
        /// Nothing to tell: empty content, so iOS shows nothing once the filtering entitlement is held
        /// and the push as it arrived until then (one code path).
        case nothing(Counts)
        /// `badge` is the number for the icon (the app's base plus what the extension told since), or
        /// nil when it cannot be composed: no base in the directory, or the counter could not be
        /// written. Nil leaves the badge as the push arrived. A quiet page (`nothing`) never sets one.
        /// `told` is the decision's: a notification of requests or invitations, for its tap.
        case compose(
            title: String, body: String, conversationId: String?, counts: Counts, badge: Int? = nil,
            roomConversationId: String? = nil, told: DepositTeller.Told? = nil)
    }

    /// Numbers only.
    struct Counts: Equatable {
        var deposits = 0
        /// Deposits the core refused (a key the ring does not hold, malformed, ...).
        var refused = 0
        /// Deposits that had something to tell.
        var told = 0
        /// More than a page waits: the rest is told by the next push.
        var more = false
    }

    /// The steps, injected. The production ones are in `NotificationService`.
    struct Steps {
        var loadShare: (String) throws -> PeekShare?
        var toldThrough: (String, String) throws -> Int64
        var fetch: (PeekShare, Int64, Date) async throws -> MailboxPeek.Page
        var peekDeposit: (Data, String, [PeekShare.RingKey]) throws -> DepositTeller.Peeked
        var loadDirectory: (String) throws -> NotificationDirectory
        var advanceToldThrough: (String, String, Int64) throws -> Void
        /// (account, the base's write time, how many badge items this page told) -> the total the
        /// extension told since that base. A different base time starts the count over.
        var addToldSinceBase: (String, Int64, Int) throws -> Int
        var now: () -> Date
    }

    /// `accountId` is the account the wake's tag maps to on this phone
    /// (`NotificationService.wakeAccount`), nil when it maps to none. `onNote` receives a reason that does
    /// not change the outcome (a failed `told_through` write).
    static func run(
        accountId: String?, steps: Steps, onNote: (String) -> Void
    ) async -> Outcome {
        guard let account = accountId, !account.isEmpty else {
            return .keepPlaceholder(reason: "the wake's tag names no account on this phone")
        }
        let share: PeekShare
        do {
            guard let loaded = try steps.loadShare(account) else {
                return .keepPlaceholder(reason: "no peek share written for this account")
            }
            share = loaded
        } catch { return .keepPlaceholder(reason: "the peek share cannot be read: \(why(error))") }

        let after: Int64
        do { after = try steps.toldThrough(account, share.mailboxId) } catch {
            return .keepPlaceholder(reason: "told_through cannot be read: \(why(error))")
        }

        let page: MailboxPeek.Page
        do { page = try await steps.fetch(share, after, steps.now()) } catch {
            return .keepPlaceholder(reason: "the peek failed: \(why(error))")
        }

        var counts = Counts(deposits: page.deposits.count, more: page.more)
        var peeked: [DepositTeller.Peeked] = []
        for deposit in page.deposits {
            do { peeked.append(try steps.peekDeposit(deposit.blob, share.mailboxId, share.ring)) } catch {
                counts.refused += 1
            }
        }
        counts.told = peeked.filter { (DepositTeller.Tell(rawValue: $0.tell) ?? .nothing) != .nothing }.count

        let decision: DepositTeller.Decision
        var badgeBase: NotificationDirectory.BadgeBase?
        var badgeItems = 0
        if DepositTeller.needsDirectory(peeked) {
            let directory: NotificationDirectory
            do { directory = try steps.loadDirectory(account) } catch {
                // Not judged, so not marked told: the next push judges them again.
                return .keepPlaceholder(reason: "the directory cannot be read: \(why(error))")
            }
            decision = DepositTeller.decide(peeked, directory: directory, now: steps.now())
            badgeBase = directory.badgeBase
            badgeItems = DepositTeller.badgeItems(peeked, directory: directory, now: steps.now())
        } else {
            decision = .nothing
        }

        // The page is judged: its last position is told. A failed write is said and does not stop the push.
        if let last = page.deposits.map({ $0.seq }).max() {
            do { try steps.advanceToldThrough(account, share.mailboxId, last) } catch {
                onNote("told_through was not written: \(why(error))")
            }
        }
        switch decision {
        case .nothing: return .nothing(counts)
        case .compose(let title, let body, let conversationId, let roomConversationId, let told):
            // The icon: the app's base plus everything the extension told since that base was
            // written. Only a composed notification sets it; a counter that cannot be written is
            // said and leaves the badge as it arrived (never a wrong number).
            var badge: Int?
            if let base = badgeBase {
                do { badge = base.count + (try steps.addToldSinceBase(account, base.at, badgeItems)) } catch {
                    onNote("the badge counter was not written: \(why(error))")
                }
            }
            return .compose(
                title: title, body: body, conversationId: conversationId, counts: counts, badge: badge,
                roomConversationId: roomConversationId, told: told)
        }
    }

    /// Why a judged page told nothing (a locked iPhone got no alert for an invitation, and
    /// the log could not say which of these it was). A fixed text per case, from the counts alone.
    static func nothingReason(_ counts: Counts) -> String {
        if counts.deposits == 0 { return "empty page: nothing waits after told_through" }
        if counts.refused == counts.deposits { return "every deposit refused by the core's peek" }
        if counts.told == 0 { return "no deposit had anything to tell" }
        return "the directory quieted what was told"
    }

    /// Why a step failed, as a fixed text per case. Never the error's own description (see the header).
    static func why(_ error: Error) -> String {
        switch error {
        case let error as PeekShareStore.StoreError:
            switch error {
            case .notConfigured: return "the app group or keychain group is not configured"
            case .badAccountId: return "not an account id"
            case .keychain(let status): return "the keychain refused (OSStatus \(status))"
            case .io: return "a file error"
            case .unreadable: return "unreadable (not unlocked since boot, or erased)"
            }
        case is PeekShare.ParseError: return "the share is malformed"
        case let error as NotificationDirectory.LoadError:
            switch error {
            case .missing: return "no directory written for this account yet"
            case .unreadable: return "the directory could not be read"
            case .malformed: return "the directory is malformed"
            }
        case let error as MailboxPeek.PeekError: return error.description
        default: return "an error of another kind"
        }
    }
}
