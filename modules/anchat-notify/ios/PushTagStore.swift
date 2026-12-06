import CryptoKit
import Foundation
import Security

/// The phone's push tag table, sealed at rest.
///
/// WHY IT EXISTS. Every push goes to one of the account's topics on this phone and its wake names
/// no account (a deposit, a ring, and the nine account wakes):
/// it carries a tag `t` the phone computed and registered on the account's mailbox row. The
/// Notification Service Extension maps `t` to the account through this table before it reads that
/// account's peek share or directory, and the AppDelegate before it opens a ring. A tag the table does not hold is the named fact `push.tag_unknown`, never
/// "the active account".
///
/// The app writes the whole table (`{"v":1,"tags":{<t>: <accountId>}}`, replaced each time); the
/// extension only reads it. Sealed like the notification directory, in the same App Group
/// directory, with its own key in the same shared keychain access group
/// (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`): a locked, push-woken extension reads it
/// after the first unlock since boot. No ExpoModulesCore import: the extension compiles this file.
///
/// NO FALLBACK. A file that cannot be opened throws `unreadable`; the extension names it and keeps
/// the push as it arrived. It is never read as "no tags".
public enum PushTagStore {
    static let formatVersion: UInt8 = 1
    static let tableVersion = 1
    /// Not `.bin`: the directory's own files end so, and `NotificationDirectoryStore.listAccounts`
    /// reads every `.bin` there as an account (a launch sweep would erase this table as one).
    static let fileName = "push-tags.table"
    static let keychainService = "io.anchat.notify.pushtags.v1"
    static let keychainAccount = "tags"
    static let associatedData = Data("anchat-push-tags-v1".utf8)
    static let nonceBytes = 12
    static let tagBytes = 16

    public enum StoreError: Error, CustomStringConvertible {
        case notConfigured(String)
        case malformed(String)
        case unreadable(String)
        case keychain(OSStatus)
        case io(String)

        public var description: String {
            switch self {
            case .notConfigured(let what): return "push tag table is not configured: \(what)"
            case .malformed(let why): return "push tag table is malformed: \(why)"
            case .unreadable(let why): return "push tag table unreadable: \(why)"
            case .keychain(let status): return "keychain refused the push tag key (OSStatus \(status))"
            case .io(let why): return "push tag table file error: \(why)"
            }
        }
    }

    /// Checks `json` is a tag table and replaces the stored one atomically.
    public static func write(json: String) throws {
        _ = try parse(Data(json.utf8))
        let sealed = try AES.GCM.seal(Data(json.utf8), using: try keyForWriting(), authenticating: associatedData)
        guard let combined = sealed.combined else { throw StoreError.io("no combined box") }
        var bytes = Data([formatVersion])
        bytes.append(combined)
        let url = try fileURL(createDirectory: true)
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

    /// The account `tag` names on this phone, or nil when the table does not hold it (or none was
    /// written). Throws when a table exists and does not open.
    public static func account(forTag tag: String) throws -> String? {
        let url = try fileURL(createDirectory: false)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let bytes: Data
        do { bytes = try Data(contentsOf: url) } catch {
            throw StoreError.unreadable("the file cannot be read")
        }
        guard bytes.count >= 1 + nonceBytes + tagBytes, bytes[bytes.startIndex] == formatVersion else {
            throw StoreError.unreadable("unknown file format")
        }
        guard let key = try existingKey() else { throw StoreError.unreadable("the key is gone from the keychain") }
        let plain: Data
        do {
            let box = try AES.GCM.SealedBox(combined: bytes.dropFirst())
            plain = try AES.GCM.open(box, using: key, authenticating: associatedData)
        } catch {
            throw StoreError.unreadable("the file does not open under its key")
        }
        return try parse(plain)[tag]
    }

    /// Deletes the table and its key. Idempotent.
    public static func erase() throws {
        let url = try fileURL(createDirectory: false)
        if FileManager.default.fileExists(atPath: url.path) {
            do { try FileManager.default.removeItem(at: url) } catch { throw StoreError.io(error.localizedDescription) }
        }
        let status = SecItemDelete(try keyQuery() as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw StoreError.keychain(status) }
    }

    // MARK: - Internals

    /// `{"v":1,"tags":{<16 lowercase hex>: <account id>}}`, or `malformed`.
    static func parse(_ data: Data) throws -> [String: String] {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (object["v"] as? Int) == tableVersion,
              let tags = object["tags"] as? [String: String] else {
            throw StoreError.malformed("not a version \(tableVersion) table")
        }
        for (tag, account) in tags {
            guard tag.count == 16, tag.allSatisfy({ "0123456789abcdef".contains($0) }), !account.isEmpty else {
                throw StoreError.malformed("an entry is not a tag and an account")
            }
        }
        return tags
    }

    private static func infoValue(_ key: String) throws -> String {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else {
            throw StoreError.notConfigured("Info.plist key \(key)")
        }
        return value
    }

    private static func fileURL(createDirectory: Bool) throws -> URL {
        let group = try infoValue(NotificationDirectoryStore.appGroupInfoKey)
        guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            throw StoreError.notConfigured("app group container \(group)")
        }
        let directory = container.appendingPathComponent(NotificationDirectoryStore.directoryName, isDirectory: true)
        if createDirectory {
            do { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) } catch {
                throw StoreError.io(error.localizedDescription)
            }
        }
        return directory.appendingPathComponent(fileName)
    }

    /// The access group is REQUIRED: the extension cannot read the app's default group.
    private static func keyQuery() throws -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessGroup as String: try infoValue(NotificationDirectoryStore.keychainGroupInfoKey),
            kSecAttrSynchronizable as String: false,
        ]
    }

    private static func existingKey() throws -> SymmetricKey? {
        var read = try keyQuery()
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data { return SymmetricKey(data: data) }
        guard status == errSecItemNotFound else { throw StoreError.keychain(status) }
        return nil
    }

    private static func keyForWriting() throws -> SymmetricKey {
        if let existing = try existingKey() { return existing }
        let fresh = SymmetricKey(size: .bits256)
        var add = try keyQuery()
        add[kSecValueData as String] = fresh.withUnsafeBytes { Data($0) }
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw StoreError.keychain(status) }
        return fresh
    }
}
