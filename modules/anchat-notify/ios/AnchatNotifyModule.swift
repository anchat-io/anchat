import ExpoModulesCore
import os

/// AnchatNotifyModule: the JS side of the notification directory.
/// JS writes the account's names; the Notification Service Extension reads them
/// through `NotificationDirectoryStore`, so there is no `read` here: the names
/// never travel back into JS.
public final class AnchatNotifyModule: Module {
    /// One lock for the directory handlers of every instance (a reload makes a new module).
    static let directoryLock = NSLock()
    static let log = os.Logger(subsystem: "io.anchat.notify", category: "log-tag")

    /// Every step of an erase runs, whatever an earlier one threw; the first failure is thrown
    /// after: one store that fails never keeps another's secrets on the phone until the next launch.
    static func eachThenThrow(_ steps: [() throws -> Void]) throws {
        var failure: Error?
        for step in steps {
            do { try step() } catch { if failure == nil { failure = error } }
        }
        if let failure { throw failure }
    }

    public func definition() -> ModuleDefinition {
        Name("AnchatNotify")

        // The log tag's key lives while some account's directory does (LogTag): made with a
        // directory, destroyed with the last one. One lock over these handlers, so a write and an
        // erase or a sweep never interleave.
        AsyncFunction("write") { (accountId: String, json: String) in
            AnchatNotifyModule.directoryLock.lock()
            defer { AnchatNotifyModule.directoryLock.unlock() }
            try NotificationDirectoryStore.write(accountId: accountId, json: json)
            // The tag is a diagnostic: a key that could not be made never fails the directory's
            // write. Said by name.
            do {
                try LogTag.ensureKey()
            } catch {
                AnchatNotifyModule.log.error("log_tag.key_not_made")
            }
        }

        // The account's erase covers what the extension is shared with it (the peek share):
        // every path that erases the names erases the keys beside them. The last account's
        // directory takes the log tag's key with it, key first; a failure of the key's erase is
        // thrown once the directory's erase has run. When it cannot be told whether this is the
        // last one, the key stays: the launch sweep takes it when none is left.
        AsyncFunction("erase") { (accountId: String) in
            AnchatNotifyModule.directoryLock.lock()
            defer { AnchatNotifyModule.directoryLock.unlock() }
            let last = (try? NotificationDirectoryStore.holdsOnly(accountId: accountId)) ?? false
            try AnchatNotifyModule.eachThenThrow([
                { if last { try LogTag.erase() } },
                { try NotificationDirectoryStore.erase(accountId: accountId) },
                { try PeekShareStore.erase(accountId: accountId) },
            ])
        }

        // The launch sweep: every directory and share but `keepAccountId`'s goes (nil: all). None
        // left: no account is signed in, and a log tag key that an erase cut short goes now.
        AsyncFunction("eraseExcept") { (keepAccountId: String?) in
            AnchatNotifyModule.directoryLock.lock()
            defer { AnchatNotifyModule.directoryLock.unlock() }
            try AnchatNotifyModule.eachThenThrow([
                { try NotificationDirectoryStore.eraseExcept(keepAccountId: keepAccountId) },
                { try PeekShareStore.eraseExcept(keepAccountId: keepAccountId) },
                { if try !NotificationDirectoryStore.any() { try LogTag.erase() } },
            ])
        }

        // Whether the phone holds `accountId`'s directory: an erase that left it is still owed.
        AsyncFunction("holds") { (accountId: String) -> Bool in
            AnchatNotifyModule.directoryLock.lock()
            defer { AnchatNotifyModule.directoryLock.unlock() }
            return try NotificationDirectoryStore.holds(accountId: accountId)
        }

        AsyncFunction("eraseAll") { () in
            AnchatNotifyModule.directoryLock.lock()
            defer { AnchatNotifyModule.directoryLock.unlock() }
            try AnchatNotifyModule.eachThenThrow([
                { try LogTag.erase() },
                { try NotificationDirectoryStore.eraseAll() },
                { try PeekShareStore.eraseAll() },
                { try PushTagStore.erase() },
            ])
        }

        // The phone's push tag table: replaced whole; the extension maps a deposit's `t`.
        AsyncFunction("writePushTags") { (json: String) in
            try PushTagStore.write(json: json)
        }

        AsyncFunction("writePeekShare") { (accountId: String, publicJson: String, secretsJson: String) in
            try PeekShareStore.write(accountId: accountId, publicJson: publicJson, secretsJson: secretsJson)
        }

        AsyncFunction("advanceToldThrough") { (accountId: String, mailboxId: String, seq: Double) in
            guard seq >= 0, seq == seq.rounded(), seq <= 9_007_199_254_740_991 else {
                throw PeekShareStore.StoreError.io("a position that is not a whole number")
            }
            try PeekShareStore.advanceToldThrough(accountId: accountId, mailboxId: mailboxId, seq: Int64(seq))
        }

        // "Show in notifications": the phone's one setting, read natively by the extension and
        // the PushKit handler. The value as stored (nil: never stored); JavaScript parses it
        // (`parseNotificationShown`).
        Function("getStoredNotificationShown") { () throws -> String? in
            try NotificationShown.stored()
        }
        Function("setNotificationShown") { (value: String) throws in
            guard let shown = NotificationShown(rawValue: value) else {
                throw NotificationDirectoryStore.StoreError.notConfigured("a shown value this build does not know")
            }
            try NotificationShown.store(shown)
        }

        // The tag this phone writes `id` as in its logs (LogTag): "#" and 10 hex, or a fixed word
        // when there is none. Synchronous: a log line asks once per id. Never makes a key.
        Function("logTag") { (id: String) -> String in
            LogTag.of(id)
        }

        // What the last ring pushes came to (RingTrace): taken, the trace is emptied.
        AsyncFunction("takeRingOutcomes") { () -> [[String: Any]] in
            RingTrace.take()
        }

        // The ring seal's AEAD: the app seals and opens `r` with the same CryptoKit code the
        // PushKit handler opens it with (RingSeal.swift). Standard base64 in and out.
        AsyncFunction("ringAeadSeal") { (key: String, nonce: String, aad: String, plain: String) -> String in
            guard let k = Data(base64Encoded: key), let n = Data(base64Encoded: nonce),
                let a = Data(base64Encoded: aad), let p = Data(base64Encoded: plain)
            else { throw RingSeal.Failure.badEnvelope("an argument is not base64") }
            return try RingSeal.aeadSeal(key: k, nonce: n, aad: a, plain: p).base64EncodedString()
        }

        AsyncFunction("ringAeadOpen") { (key: String, nonce: String, aad: String, sealed: String) -> String? in
            guard let k = Data(base64Encoded: key), let n = Data(base64Encoded: nonce),
                let a = Data(base64Encoded: aad), let s = Data(base64Encoded: sealed)
            else { throw RingSeal.Failure.badEnvelope("an argument is not base64") }
            return RingSeal.aeadOpen(key: k, nonce: n, aad: a, sealed: s)?.base64EncodedString()
        }

        // A debug build proves the ring seal on this phone at once: CryptoKit
        // opens and re-seals the vectors' case 0. A release build does not run it.
        OnCreate {
            #if DEBUG
            let log = os.Logger(subsystem: "io.anchat.notify", category: "ring")
            switch RingSealSelfTest.run() {
            case .passed:
                log.info("ring.selftest_ok")
            case .failed(let step):
                log.fault("ring.selftest_failed step=\(step, privacy: .public)")
            }
            // And the log tag: this phone's HMAC gives the vectors' case 0.
            if LogTag.selfTest() {
                AnchatNotifyModule.log.info("log_tag.selftest_ok")
            } else {
                AnchatNotifyModule.log.fault("log_tag.selftest_failed")
            }
            #endif
        }
    }
}
