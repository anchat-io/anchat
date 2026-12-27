import ExpoModulesCore
import os

/// AnchatNotifyModule: the JS side of the notification directory.
/// JS writes the account's names; the Notification Service Extension reads them
/// through `NotificationDirectoryStore`, so there is no `read` here: the names
/// never travel back into JS.
public final class AnchatNotifyModule: Module {
    static let log = os.Logger(subsystem: "io.anchat.notify", category: "log-tag")

    public func definition() -> ModuleDefinition {
        Name("AnchatNotify")

        AsyncFunction("write") { (accountId: String, json: String) in
            try NotificationDirectoryStore.write(accountId: accountId, json: json)
        }

        // The account's erase covers what the extension is shared with it (the peek share):
        // every path that erases the names erases the keys beside them.
        AsyncFunction("erase") { (accountId: String) in
            try NotificationDirectoryStore.erase(accountId: accountId)
            try PeekShareStore.erase(accountId: accountId)
        }

        AsyncFunction("eraseAll") { () in
            try NotificationDirectoryStore.eraseAll()
            try PeekShareStore.eraseAll()
            try PushTagStore.erase()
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

        AsyncFunction("listAccounts") { () -> [String] in
            try NotificationDirectoryStore.listAccounts()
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
