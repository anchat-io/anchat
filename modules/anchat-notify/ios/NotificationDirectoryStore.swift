import CryptoKit
import Foundation
import Security

/// The notification directory of an account, sealed at rest.
///
/// WHY IT EXISTS. A push carries ids only; the device names the sender and the
/// conversation itself. The Notification Service Extension composes the banner in
/// its own process, with no JS and no database, so the names must be somewhere it
/// can read without decrypting a message: this file. It holds display names, which
/// are personal data, so it is never plaintext at rest.
///
/// This file has NO dependency on ExpoModulesCore, so the same source is compiled
/// into the app (through the pod) and into the Notification Service Extension
/// target. See modules/anchat-notify/FORMAT.md for the file format and the key
/// lookup the extension must follow.
///
/// - The file lives in the App Group container, protected
///   `completeUntilFirstUserAuthentication` and excluded from backups.
/// - It is sealed with AES-256-GCM under a per-account key held in a SHARED
///   keychain access group, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`:
///   a locked, push-woken extension can read it after the first unlock since
///   boot, and neither the key nor the file leaves this device.
/// - Erasing an account deletes the file and the key.
///
/// NO FALLBACK. A file that cannot be opened throws `unreadable` with the reason;
/// the extension names it in its log and shows its generic banner. It is never
/// read as "empty".
public enum NotificationDirectoryStore {
    /// Where the extension and the app find the group ids: Info.plist keys, set by
    /// app.config.js for the app and copied into the extension's own Info.plist.
    public static let appGroupInfoKey = "AnchatNotifyAppGroup"
    public static let keychainGroupInfoKey = "AnchatNotifyKeychainGroup"

    static let formatVersion: UInt8 = 1
    static let directoryName = "notify-directory"
    static let fileSuffix = ".bin"
    static let keychainService = "io.anchat.notify.directory.v1"
    static let nonceBytes = 12
    static let tagBytes = 16

    public enum StoreError: Error, CustomStringConvertible {
        case notConfigured(String)
        case badAccountId
        case unreadable(String)
        case keychain(OSStatus)
        case io(String)

        public var description: String {
            switch self {
            case .notConfigured(let what): return "notification directory is not configured: \(what)"
            case .badAccountId: return "not an account id"
            case .unreadable(let why): return "notification directory unreadable: \(why)"
            case .keychain(let status): return "keychain refused the directory key (OSStatus \(status))"
            case .io(let why): return "notification directory file error: \(why)"
            }
        }
    }

    /// Seals `json` for `accountId` and replaces the account's file atomically.
    public static func write(accountId: String, json: String) throws {
        try requireAccountId(accountId)
        let sealingKey = try keyForWriting(accountId)
        let sealed = try AES.GCM.seal(
            Data(json.utf8), using: sealingKey, authenticating: Data(accountId.utf8))
        guard let combined = sealed.combined else { throw StoreError.io("no combined box") }
        var bytes = Data([formatVersion])
        bytes.append(combined)
        let url = try fileURL(for: accountId, createDirectory: true)
        do {
            try bytes.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var excluded = url
            try excluded.setResourceValues(values)
        } catch {
            throw StoreError.io(error.localizedDescription)
        }
    }

    /// The account's directory JSON, or nil when none was written (or it was
    /// erased). Throws `unreadable` when a file exists and does not open.
    public static func read(accountId: String) throws -> String? {
        try requireAccountId(accountId)
        let url = try fileURL(for: accountId, createDirectory: false)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let bytes: Data
        do { bytes = try Data(contentsOf: url) } catch {
            throw StoreError.unreadable("the file cannot be read: \(error.localizedDescription)")
        }
        guard bytes.count >= 1 + nonceBytes + tagBytes, bytes[bytes.startIndex] == formatVersion else {
            throw StoreError.unreadable("unknown file format (\(bytes.count) bytes)")
        }
        guard let openingKey = try existingKey(for: accountId) else {
            throw StoreError.unreadable("the account's key is gone from the keychain")
        }
        do {
            let box = try AES.GCM.SealedBox(combined: bytes.dropFirst())
            let plain = try AES.GCM.open(box, using: openingKey, authenticating: Data(accountId.utf8))
            guard let text = String(data: plain, encoding: .utf8) else {
                throw StoreError.unreadable("the plaintext is not UTF-8")
            }
            return text
        } catch let error as StoreError {
            throw error
        } catch {
            throw StoreError.unreadable("the file does not open under the account's key")
        }
    }

    /// Deletes the account's file and its keychain key. Idempotent.
    public static func erase(accountId: String) throws {
        try requireAccountId(accountId)
        let url = try fileURL(for: accountId, createDirectory: false)
        if FileManager.default.fileExists(atPath: url.path) {
            do { try FileManager.default.removeItem(at: url) } catch {
                throw StoreError.io(error.localizedDescription)
            }
        }
        let status = SecItemDelete(try keyQuery(for: accountId) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw StoreError.keychain(status) }
    }

    /// Erases every account's directory.
    public static func eraseAll() throws {
        for accountId in try listAccounts() { try erase(accountId: accountId) }
    }

    /// The accounts that have a file, for the launch sweep of accounts no longer on the device.
    public static func listAccounts() throws -> [String] {
        let directory = try directoryURL(create: false)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
            return []
        }
        return names.filter { $0.hasSuffix(fileSuffix) }.map { String($0.dropLast(fileSuffix.count)) }
    }

    // MARK: - Internals

    private static func requireAccountId(_ accountId: String) throws {
        let allowed = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        let scalars = accountId.unicodeScalars
        guard (1...64).contains(scalars.count), scalars.allSatisfy({ allowed.contains($0) }) else {
            throw StoreError.badAccountId
        }
    }

    private static func infoValue(_ key: String) throws -> String {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else {
            throw StoreError.notConfigured("Info.plist key \(key)")
        }
        return value
    }

    private static func directoryURL(create: Bool) throws -> URL {
        let group = try infoValue(appGroupInfoKey)
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: group) else {
            throw StoreError.notConfigured("app group container \(group)")
        }
        let directory = container.appendingPathComponent(directoryName, isDirectory: true)
        if create {
            do {
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            } catch { throw StoreError.io(error.localizedDescription) }
        }
        return directory
    }

    private static func fileURL(for accountId: String, createDirectory: Bool) throws -> URL {
        try directoryURL(create: createDirectory).appendingPathComponent(accountId + fileSuffix)
    }

    /// The keychain query for the account's key. The access group is REQUIRED: a
    /// query without it would use the app's own default group, which the
    /// extension cannot read.
    private static func keyQuery(for accountId: String) throws -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: accountId,
            kSecAttrAccessGroup as String: try infoValue(keychainGroupInfoKey),
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// The account's AES key from the shared keychain group, or nil when none exists.
    private static func existingKey(for accountId: String) throws -> SymmetricKey? {
        var read = try keyQuery(for: accountId)
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data { return SymmetricKey(data: data) }
        guard status == errSecItemNotFound else { throw StoreError.keychain(status) }
        return nil
    }

    /// The account's key, minted and stored on first use.
    private static func keyForWriting(_ accountId: String) throws -> SymmetricKey {
        if let existing = try existingKey(for: accountId) { return existing }
        let fresh = SymmetricKey(size: .bits256)
        var add = try keyQuery(for: accountId)
        add[kSecValueData as String] = fresh.withUnsafeBytes { Data($0) }
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw StoreError.keychain(status) }
        return fresh
    }
}

/// "Show in notifications" (AnChat, forensic finding F7): what a notification
/// shows of who wrote and where, ONE setting for the phone, stored in the App Group's UserDefaults so
/// the Notification Service Extension and the PushKit handler read it before any JavaScript runs (the
/// Android twin is `NotificationShown.kt`, SharedPreferences). Kept in this file because the
/// extension compiles it already.
///
///  - `name` (the DEFAULT, the behaviour before the setting): the sender's or the group's name in
///    the title; never a message's text.
///  - `nothing`: the title is "AnChat" and the body the push's own placeholder, the type's generic
///    line ("New message"): no name, no group, for every type; CallKit's caller is "AnChat".
///
/// What the OS keeps of a notification (its history, the lock screen, a paired watch) is what it
/// showed: this is the one way to keep names out of it.
public enum NotificationShown: String {
    case name
    case nothing

    static let key = "anchat.notify.shown"

    /// The App Group's defaults, shared by the app and the extension.
    private static func defaults() throws -> UserDefaults {
        guard let group = Bundle.main.object(forInfoDictionaryKey: NotificationDirectoryStore.appGroupInfoKey) as? String,
            !group.isEmpty, let defaults = UserDefaults(suiteName: group)
        else { throw NotificationDirectoryStore.StoreError.notConfigured("app group defaults") }
        return defaults
    }

    /// What a stored value means: `.name` when none was ever stored (`raw` nil), the value itself
    /// when it is one of the two, and `.nothing` for any other (a value this build does not know,
    /// from a newer build or damaged defaults), with `unknown` naming it. The private side: an
    /// unknown value never shows a name. The ONE reading of the stored value on the iPhone; Android's
    /// is `NotificationShown.parse` (NotificationShown.kt), JavaScript's `parseNotificationShown`
    /// (anchat-notify/src/index.ts), held alike by notification-shown.test.ts and the harness.
    public static func parse(_ raw: String?) -> (value: NotificationShown, unknown: String?) {
        guard let raw else { return (.name, nil) }
        if let value = NotificationShown(rawValue: raw) { return (value, nil) }
        return (.nothing, raw)
    }

    /// The value as stored, nil when none was: JavaScript parses it itself. Defaults it cannot
    /// open are thrown.
    public static func stored() throws -> String? {
        try defaults().string(forKey: key)
    }

    /// The setting, `parse`d. Defaults it cannot open are thrown: the caller decides (no name).
    public static func read() throws -> (value: NotificationShown, unknown: String?) {
        parse(try stored())
    }

    /// Whether a notification may name anyone. An unknown stored value: no, said through
    /// `onProblem` by name. When the setting cannot be read: no (a name never shown by mistake),
    /// and the caller says why through `onProblem`.
    public static func namesShown(onProblem: (String) -> Void = { _ in }) -> Bool {
        do {
            let read = try read()
            if let unknown = read.unknown {
                onProblem("notify.shown_unknown_value: a stored value this build does not know, read as nothing (\(unknown.count) chars)")
            }
            return read.value == .name
        } catch {
            onProblem("the notification setting could not be read: names hidden")
            return false
        }
    }

    public static func store(_ value: NotificationShown) throws {
        try defaults().set(value.rawValue, forKey: key)
    }
}
