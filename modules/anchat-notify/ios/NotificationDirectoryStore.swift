import CryptoKit
import Foundation
import os
import Security

/// The notification directory of the account signed in on this phone, sealed at rest.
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
/// ONE PLACE, NAMED FOR NO ACCOUNT. A phone holds at most one directory, the signed-in
/// account's: a sign-out erases its own, the launch sweep every other. So the file
/// (`account.bin`) and its key (keychain account `account`) have fixed names, and the account
/// is written INSIDE the seal, first, then a line feed, then the directory. A reader asks for an
/// account and gets nothing when the directory here is another account's.
///
/// - The file lives in the App Group container, protected
///   `completeUntilFirstUserAuthentication` and excluded from backups.
/// - It is sealed with AES-256-GCM under one key held in a SHARED keychain access group,
///   `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`: a locked, push-woken extension can
///   read it after the first unlock since boot, and neither the key nor the file leaves this
///   device. The same key seals the peek share's small records (`PeekShareStore`).
/// - Erasing the directory deletes the file and the key.
///
/// What an earlier build left (a file and a keychain item named by the account) is read as it
/// is until the app next writes the directory, and removed then.
///
/// NO FALLBACK. A file that cannot be opened throws `unreadable` with the reason;
/// the extension names it in its log and shows its generic banner. It is never
/// read as "empty".
public enum NotificationDirectoryStore {
    /// Where the extension and the app find the group ids: Info.plist keys, set by
    /// app.config.js for the app and copied into the extension's own Info.plist.
    public static let appGroupInfoKey = "AnchatNotifyAppGroup"
    public static let keychainGroupInfoKey = "AnchatNotifyKeychainGroup"

    static let formatVersion: UInt8 = 2
    static let directoryName = "notify-directory"
    static let accountFileName = "account.bin"
    static let keychainService = "io.anchat.notify.directory.v1"
    static let keychainAccount = "account"
    static let additionalData = Data("anchat-notify-directory-v2".utf8)
    static let nonceBytes = 12
    static let tagBytes = 16

    /// What an earlier build named by the account: `<userId>.bin`, first byte 0x01, the id as
    /// additional data, its key under keychain account = the id.
    static let retiredFormatVersion: UInt8 = 1
    static let retiredSuffix = ".bin"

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

    /// Seals `json` as `accountId`'s directory: the one this phone holds, whoever held it before.
    public static func write(accountId: String, json: String) throws {
        try requireAccountId(accountId)
        let sealingKey = try directoryKey(create: true)!
        let sealed = try AES.GCM.seal(
            Data("\(accountId)\n\(json)".utf8), using: sealingKey, authenticating: additionalData)
        guard let combined = sealed.combined else { throw StoreError.io("no combined box") }
        var bytes = Data([formatVersion])
        bytes.append(combined)
        let url = try directoryURL(create: true).appendingPathComponent(accountFileName)
        do {
            try bytes.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var excluded = url
            try excluded.setResourceValues(values)
        } catch {
            throw StoreError.io("the directory could not be written")
        }
        // Only once the new file is in place: a write that failed above loses nothing.
        // MUTATION: before the new file — a failed write leaves the phone with no directory.
        removeRetiredLayout()
    }

    /// `accountId`'s directory JSON, or nil when the phone holds none or holds another
    /// account's. Throws `unreadable` when a file exists and does not open.
    public static func read(accountId: String) throws -> String? {
        try requireAccountId(accountId)
        let url = try directoryURL(create: false).appendingPathComponent(accountFileName)
        guard FileManager.default.fileExists(atPath: url.path) else { return try readRetired(accountId) }
        guard let opened = try open(url) else { return nil }
        // MUTATION: the owner not compared — a push for another account is named from this one's.
        return opened.owner == accountId ? opened.json : nil
    }

    /// The directory goes when it is `accountId`'s. Throws when that cannot be told. Idempotent.
    public static func erase(accountId: String) throws {
        try requireAccountId(accountId)
        try eraseRetired { $0 == accountId }
        if try currentGoes({ $0 == accountId }) { try destroyCurrent() }
    }

    /// Everything here that is not `keepAccountId`'s goes; with nil, everything.
    public static func eraseExcept(keepAccountId: String?) throws {
        guard let keepAccountId else {
            // Nothing to keep, so nothing to learn: the directory goes unopened (a keychain that
            // fails a read once would otherwise keep it until another launch).
            // MUTATION: opened to learn its owner first — a failed read keeps the directory.
            try eraseAll()
            return
        }
        try requireAccountId(keepAccountId)
        try eraseRetired { $0 != keepAccountId }
        if try currentGoes({ $0 != keepAccountId }) { try destroyCurrent() }
    }

    /// Whether the phone holds `accountId`'s directory. Throws when that cannot be told.
    public static func holds(accountId: String) throws -> Bool {
        try requireAccountId(accountId)
        if try retiredAccounts().contains(accountId) { return true }
        if case .account(let owner) = try owner() { return owner == accountId }
        return false
    }

    /// Whether nothing here belongs to another account than `accountId`.
    public static func holdsOnly(accountId: String) throws -> Bool {
        try requireAccountId(accountId)
        if try retiredAccounts().contains(where: { $0 != accountId }) { return false }
        if case .account(let owner) = try owner() { return owner == accountId }
        return true
    }

    /// Whether any directory is on the phone. Uses no key.
    public static func any() throws -> Bool {
        let url = try directoryURL(create: false).appendingPathComponent(accountFileName)
        if FileManager.default.fileExists(atPath: url.path) { return true }
        return try !retiredAccounts().isEmpty
    }

    /// Erases every directory and every key of this store, whatever layout wrote them.
    public static func eraseAll() throws {
        try eraseRetired { _ in true }
        try destroyCurrent()
    }

    // MARK: - The key, for the peek share's small records too

    private static let heldLock = NSLock()
    private static var held: SymmetricKey?

    /// The directory's key, read from the keychain once per process and held (`fresh` reads it
    /// again: another process may have made it anew). With `create`, made when there is none.
    static func directoryKey(create: Bool, fresh: Bool = false) throws -> SymmetricKey? {
        heldLock.lock()
        defer { heldLock.unlock() }
        if !fresh, let held { return held }
        held = try existingKey(account: keychainAccount)
        if held == nil, create { held = try addKey(account: keychainAccount) }
        return held
    }

    // MARK: - Internals

    private enum Owner {
        case none
        case account(String)
        /// Its key is gone or its bytes are altered: it opens for nobody, ever.
        case nobody
    }

    /// Who `account.bin` belongs to. A keychain that fails this once is thrown.
    private static func owner() throws -> Owner {
        let url = try directoryURL(create: false).appendingPathComponent(accountFileName)
        guard FileManager.default.fileExists(atPath: url.path) else { return .none }
        do {
            guard let opened = try open(url) else { return .none }
            return .account(opened.owner)
        } catch StoreError.unreadable {
            return .nobody
        }
    }

    private static func currentGoes(_ goes: (String) -> Bool) throws -> Bool {
        switch try owner() {
        case .none: return false
        case .nobody: return true
        case .account(let id): return goes(id)
        }
    }

    /// The key first: what a failed delete leaves is a file no key opens.
    private static func destroyCurrent() throws {
        try deleteKey(account: keychainAccount)
        heldLock.lock()
        held = nil
        heldLock.unlock()
        let url = try directoryURL(create: false).appendingPathComponent(accountFileName)
        if FileManager.default.fileExists(atPath: url.path) {
            do { try FileManager.default.removeItem(at: url) } catch {
                throw StoreError.io("the directory could not be deleted")
            }
        }
    }

    /// `account.bin` opened: its owner and its JSON. `unreadable` when it never opens; a
    /// keychain that fails this once is thrown as such.
    private static func open(_ url: URL) throws -> (owner: String, json: String)? {
        let bytes: Data
        do { bytes = try Data(contentsOf: url) } catch {
            throw StoreError.io("the directory cannot be read")
        }
        guard bytes.count >= 1 + nonceBytes + tagBytes, bytes[bytes.startIndex] == formatVersion else {
            throw StoreError.unreadable("unknown file format (\(bytes.count) bytes)")
        }
        guard let openingKey = try existingKey(account: keychainAccount) else {
            throw StoreError.unreadable("the directory's key is gone from the keychain")
        }
        let plain: Data
        do {
            let box = try AES.GCM.SealedBox(combined: bytes.dropFirst())
            plain = try AES.GCM.open(box, using: openingKey, authenticating: additionalData)
        } catch {
            throw StoreError.unreadable("the file does not open under its key")
        }
        guard let text = String(data: plain, encoding: .utf8), let cut = text.firstIndex(of: "\n") else {
            throw StoreError.unreadable("the sealed text names no account")
        }
        let owner = String(text[..<cut])
        guard isAccountId(owner) else { throw StoreError.unreadable("the sealed text names no account") }
        return (owner, String(text[text.index(after: cut)...]))
    }

    // MARK: - What an earlier build left (read and removed, never written)

    /// The accounts an old directory file is named by.
    private static func retiredAccounts() throws -> [String] {
        let directory = try directoryURL(create: false)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
            return []
        }
        return names.filter { $0.hasSuffix(retiredSuffix) && $0 != accountFileName }
            .map { String($0.dropLast(retiredSuffix.count)) }
            .filter(isAccountId)
    }

    /// `accountId`'s old directory, read as it is (a push after the update, before the app runs).
    private static func readRetired(_ accountId: String) throws -> String? {
        let url = try directoryURL(create: false).appendingPathComponent(accountId + retiredSuffix)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let bytes: Data
        do { bytes = try Data(contentsOf: url) } catch {
            throw StoreError.io("the directory cannot be read")
        }
        guard bytes.count >= 1 + nonceBytes + tagBytes, bytes[bytes.startIndex] == retiredFormatVersion else {
            throw StoreError.unreadable("unknown file format (\(bytes.count) bytes)")
        }
        guard let openingKey = try existingKey(account: accountId) else {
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

    /// The old files and keys of the accounts `goes` names go, keys first. Throws when they cannot.
    private static func eraseRetired(_ goes: (String) -> Bool) throws {
        let directory = try directoryURL(create: false)
        var accounts = Set(try retiredAccounts())
        accounts.formUnion(try keychainAccounts().filter { $0 != keychainAccount })
        for account in accounts where goes(account) {
            try deleteKey(account: account)
            let url = directory.appendingPathComponent(account + retiredSuffix)
            if FileManager.default.fileExists(atPath: url.path) {
                do { try FileManager.default.removeItem(at: url) } catch {
                    throw StoreError.io("an earlier directory could not be deleted")
                }
            }
        }
    }

    /// After a write: every old file and key goes. A failure is said and tried again at the next
    /// write; it never fails the write, whose file is already the truth.
    private static func removeRetiredLayout() {
        do { try eraseRetired { _ in true } } catch {
            os_log("directory.retired_layout_kept", log: storeLog, type: .error)
        }
    }

    private static let storeLog = OSLog(subsystem: "io.anchat.notify", category: "directory")

    // MARK: - Names, places and keys

    static func isAccountId(_ accountId: String) -> Bool {
        let allowed = CharacterSet(
            charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")
        let scalars = accountId.unicodeScalars
        return (1...64).contains(scalars.count) && scalars.allSatisfy({ allowed.contains($0) })
    }

    private static func requireAccountId(_ accountId: String) throws {
        guard isAccountId(accountId) else { throw StoreError.badAccountId }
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
            } catch { throw StoreError.io("the directory's folder could not be made") }
        }
        return directory
    }

    /// The keychain query for one key of this store. The access group is REQUIRED: a query
    /// without it would use the app's own default group, which the extension cannot read.
    private static func keyQuery(account: String) throws -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: try infoValue(keychainGroupInfoKey),
            kSecAttrSynchronizable as String: false,
        ]
    }

    /// The key stored under `account`, or nil when none exists.
    private static func existingKey(account: String) throws -> SymmetricKey? {
        var read = try keyQuery(account: account)
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data { return SymmetricKey(data: data) }
        guard status == errSecItemNotFound else { throw StoreError.keychain(status) }
        return nil
    }

    /// A new key under `account`. One another process added first is the one used.
    private static func addKey(account: String) throws -> SymmetricKey {
        let fresh = SymmetricKey(size: .bits256)
        var add = try keyQuery(account: account)
        add[kSecValueData as String] = fresh.withUnsafeBytes { Data($0) }
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecDuplicateItem, let existing = try existingKey(account: account) { return existing }
        guard status == errSecSuccess else { throw StoreError.keychain(status) }
        return fresh
    }

    private static func deleteKey(account: String) throws {
        let status = SecItemDelete(try keyQuery(account: account) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw StoreError.keychain(status) }
    }

    /// The keychain accounts this store's service holds: `account`, and any an earlier build named.
    private static func keychainAccounts() throws -> [String] {
        var query = try keyQuery(account: keychainAccount)
        query.removeValue(forKey: kSecAttrAccount as String)
        query[kSecReturnAttributes as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitAll
        var items: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &items)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let found = items as? [[String: Any]] else {
            throw StoreError.keychain(status)
        }
        return found.compactMap { $0[kSecAttrAccount as String] as? String }
    }
}

/// "Show in notifications" (AnChat): what a notification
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
