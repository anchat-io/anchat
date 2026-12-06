import Foundation
import Security

/// What the app shares with the Notification Service Extension so the extension can
/// say what a `deposit` push carries (format in modules/anchat-notify/FORMAT.md,
/// "The peek share").
///
/// Like `NotificationDirectoryStore` this file has NO ExpoModulesCore import: the app
/// compiles it through the pod and the extension target compiles the same file.
///
/// THREE ITEMS PER ACCOUNT, by what they are:
///
///  - the SECRETS (the delivery key ring and the peek signing seed) in the shared
///    keychain group, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`:
///    a push-woken, locked extension reads them after the first unlock since
///    boot, and they never leave this device;
///  - the NON-SECRETS (the mailbox id, the peek function's URL) in a file in the App
///    Group container, protected `completeUntilFirstUserAuthentication`, excluded from
///    backup;
///  - `told_through`, the position up to which a deposit was told: ONE fact, written by
///    the app after each pull and by the extension after it told. A file of its own,
///    updated under an exclusive lock, because two processes write it.
///  - the badge counter, `<account>.badge.json`: how many things the extension told since the
///    badge base the app last wrote into the directory. Only the extension writes it; a file of
///    its own beside `told_through`, under the same kind of lock (two pushes can run at once).
///  - the told FEED position, `<account>.feed`: the newest position of the account's own feed
///    (`user/<id>/feed`) the extension told a `message.new` of, as decimal digits (a number, not a
///    name). The extension catches the feed up from it (APNs keeps one notification for a device it
///    cannot reach). Only the extension writes it, forward only, under the same kind of lock.
///
/// The app writes the secrets and the non-secrets in the afterCommit of whatever changed
/// them (`PeekShareWriter`); this file only stores what it is given. NO FALLBACK: a read
/// that fails throws with its reason; the extension then keeps the placeholder, says why
/// and never hides a push.
public enum PeekShareStore {
    static let directoryName = "notify-peek"
    static let publicSuffix = ".json"
    static let toldSuffix = ".told.json"
    static let badgeSuffix = ".badge.json"
    static let feedSuffix = ".feed"
    static let keychainService = "io.anchat.notify.peek.v1"

    public enum StoreError: Error, CustomStringConvertible {
        case notConfigured(String)
        case badAccountId
        case keychain(OSStatus)
        case io(String)
        case unreadable(String)

        public var description: String {
            switch self {
            case .notConfigured(let what): return "peek share is not configured: \(what)"
            case .badAccountId: return "not an account id"
            case .keychain(let status): return "keychain refused the peek share (OSStatus \(status))"
            case .io(let why): return "peek share file error: \(why)"
            case .unreadable(let why): return "peek share unreadable: \(why)"
            }
        }
    }

    /// What the extension reads: the two halves as JSON text, parsed by `PeekShare`.
    public struct Items {
        public let publicJson: String
        public let secretsJson: String
    }

    // MARK: - Write (the app)

    /// Replaces the account's share. The secrets go first: a reader that finds the new
    /// public half finds the secrets it belongs with.
    public static func write(accountId: String, publicJson: String, secretsJson: String) throws {
        try requireAccountId(accountId)
        try writeSecrets(accountId: accountId, secretsJson: secretsJson)
        let url = try fileURL(accountId, suffix: publicSuffix, createDirectory: true)
        try writeProtected(Data(publicJson.utf8), to: url)
    }

    /// Deletes everything shared for the account. Idempotent.
    public static func erase(accountId: String) throws {
        try requireAccountId(accountId)
        for suffix in [publicSuffix, toldSuffix, badgeSuffix, feedSuffix] {
            let url = try fileURL(accountId, suffix: suffix, createDirectory: false)
            if FileManager.default.fileExists(atPath: url.path) {
                do { try FileManager.default.removeItem(at: url) } catch {
                    throw StoreError.io(error.localizedDescription)
                }
            }
        }
        let status = SecItemDelete(try keyQuery(accountId) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw StoreError.keychain(status) }
    }

    /// Erases every account's share.
    public static func eraseAll() throws {
        for accountId in try listAccounts() { try erase(accountId: accountId) }
    }

    /// The accounts that have a public file.
    public static func listAccounts() throws -> [String] {
        let directory = try directoryURL(create: false)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: directory.path) else {
            return []
        }
        return names
            .filter { $0.hasSuffix(publicSuffix) && !$0.hasSuffix(toldSuffix) && !$0.hasSuffix(badgeSuffix) }
            .map { String($0.dropLast(publicSuffix.count)) }
    }

    // MARK: - Read (the extension)

    /// The account's share, or nil when none was written. Throws `unreadable` when one
    /// exists and cannot be read (the phone was not unlocked since boot: the keychain
    /// answers errSecInteractionNotAllowed).
    public static func read(accountId: String) throws -> Items? {
        try requireAccountId(accountId)
        let url = try fileURL(accountId, suffix: publicSuffix, createDirectory: false)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let publicData: Data
        do { publicData = try Data(contentsOf: url) } catch {
            throw StoreError.unreadable("the public file cannot be read: \(error.localizedDescription)")
        }
        var query = try keyQuery(accountId)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { throw StoreError.unreadable("the secrets are gone from the keychain") }
        guard status == errSecSuccess, let secretsData = item as? Data else { throw StoreError.keychain(status) }
        guard let publicJson = String(data: publicData, encoding: .utf8),
            let secretsJson = String(data: secretsData, encoding: .utf8)
        else { throw StoreError.unreadable("not UTF-8") }
        return Items(publicJson: publicJson, secretsJson: secretsJson)
    }

    // MARK: - told_through (the app AND the extension)

    /// The position through which deposits were told for `mailboxId`; 0 when nothing was
    /// told, or when the record is of another mailbox (its positions say nothing of this one's).
    public static func toldThrough(accountId: String, mailboxId: String) throws -> Int64 {
        try requireAccountId(accountId)
        return try toldThrough(at: try fileURL(accountId, suffix: toldSuffix, createDirectory: false), mailboxId: mailboxId)
    }

    static func toldThrough(at url: URL, mailboxId: String) throws -> Int64 {
        guard FileManager.default.fileExists(atPath: url.path) else { return 0 }
        let data: Data
        do { data = try Data(contentsOf: url) } catch { throw StoreError.io(error.localizedDescription) }
        return try ToldRecord.parse(data).seq(for: mailboxId)
    }

    /// Moves `told_through` of `mailboxId` forward to `seq` (never back), or replaces the
    /// record of another mailbox. Under an exclusive lock: the app and the extension both
    /// write it.
    public static func advanceToldThrough(accountId: String, mailboxId: String, seq: Int64) throws {
        try requireAccountId(accountId)
        try advanceToldThrough(
            at: try fileURL(accountId, suffix: toldSuffix, createDirectory: true), mailboxId: mailboxId, seq: seq)
    }

    static func advanceToldThrough(at url: URL, mailboxId: String, seq: Int64) throws {
        let fd = open(url.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw StoreError.io("cannot open the told_through file (errno \(errno))") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw StoreError.io("cannot lock the told_through file") }
        defer { flock(fd, LOCK_UN) }
        let size = Int(lseek(fd, 0, SEEK_END))
        var existing = Data()
        if size > 0 {
            var buffer = [UInt8](repeating: 0, count: size)
            let read = pread(fd, &buffer, size, 0)
            guard read == size else { throw StoreError.io("short read of the told_through file") }
            existing = Data(buffer)
        }
        let current = existing.isEmpty ? 0 : try ToldRecord.parse(existing).seq(for: mailboxId)
        let record = try ToldRecord.encode(mailboxId: mailboxId, seq: max(current, seq))
        guard ftruncate(fd, 0) == 0 else { throw StoreError.io("cannot truncate the told_through file") }
        let written = record.withUnsafeBytes { pwrite(fd, $0.baseAddress, record.count, 0) }
        guard written == record.count else { throw StoreError.io("short write of the told_through file") }
        do {
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path)
        } catch { throw StoreError.io(error.localizedDescription) }
    }

    // MARK: - The told feed position (the extension)

    /// The newest feed position the extension told a `message.new` of for the account, or nil when
    /// none was ever recorded. A file that does not hold a position throws (never read as "none").
    public static func feedToldThrough(accountId: String) throws -> Int64? {
        try requireAccountId(accountId)
        return try feedToldThrough(at: try fileURL(accountId, suffix: feedSuffix, createDirectory: false))
    }

    static func feedToldThrough(at url: URL) throws -> Int64? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let data: Data
        do { data = try Data(contentsOf: url) } catch { throw StoreError.io(error.localizedDescription) }
        return try parseFeedPosition(data)
    }

    static func parseFeedPosition(_ data: Data) throws -> Int64 {
        guard let text = String(data: data, encoding: .utf8), !text.isEmpty,
            text.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }), let seq = Int64(text), seq >= 1
        else { throw StoreError.unreadable("the told feed position file does not hold a position (\(data.count) bytes)") }
        return seq
    }

    /// Moves the account's told feed position forward to `seq` (never back). Under an exclusive
    /// lock: two pushes can run at once.
    public static func advanceFeedToldThrough(accountId: String, seq: Int64) throws {
        try requireAccountId(accountId)
        try advanceFeedToldThrough(at: try fileURL(accountId, suffix: feedSuffix, createDirectory: true), seq: seq)
    }

    static func advanceFeedToldThrough(at url: URL, seq: Int64) throws {
        guard seq >= 1 else { throw StoreError.io("not a feed position") }
        let fd = open(url.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw StoreError.io("cannot open the told feed position file (errno \(errno))") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw StoreError.io("cannot lock the told feed position file") }
        defer { flock(fd, LOCK_UN) }
        let size = Int(lseek(fd, 0, SEEK_END))
        if size > 0 {
            var buffer = [UInt8](repeating: 0, count: size)
            guard pread(fd, &buffer, size, 0) == size else { throw StoreError.io("short read of the told feed position file") }
            if try parseFeedPosition(Data(buffer)) >= seq { return }
        }
        let record = Data(String(seq).utf8)
        guard ftruncate(fd, 0) == 0 else { throw StoreError.io("cannot truncate the told feed position file") }
        let written = record.withUnsafeBytes { pwrite(fd, $0.baseAddress, record.count, 0) }
        guard written == record.count else { throw StoreError.io("short write of the told feed position file") }
        do {
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var excluded = url
            try excluded.setResourceValues(values)
        } catch { throw StoreError.io(error.localizedDescription) }
    }

    // MARK: - The badge counter (the extension)

    /// Adds `adding` to what the extension told since the badge base written at `baseAt` and
    /// returns the total. A base with another `at` than the record's is a NEW base (the app set the
    /// badge since): the count starts over from `adding`. Under an exclusive lock: two pushes can
    /// run at once.
    public static func addToldSinceBase(accountId: String, baseAt: Int64, adding: Int) throws -> Int {
        try requireAccountId(accountId)
        return try addToldSinceBase(
            at: try fileURL(accountId, suffix: badgeSuffix, createDirectory: true), baseAt: baseAt, adding: adding)
    }

    static func addToldSinceBase(at url: URL, baseAt: Int64, adding: Int) throws -> Int {
        guard adding >= 0 else { throw StoreError.io("a negative count") }
        let fd = open(url.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw StoreError.io("cannot open the badge counter file (errno \(errno))") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw StoreError.io("cannot lock the badge counter file") }
        defer { flock(fd, LOCK_UN) }
        let size = Int(lseek(fd, 0, SEEK_END))
        var told = 0
        if size > 0 {
            var buffer = [UInt8](repeating: 0, count: size)
            guard pread(fd, &buffer, size, 0) == size else { throw StoreError.io("short read of the badge counter file") }
            let record = try BadgeRecord.parse(Data(buffer))
            if record.baseAt == baseAt { told = record.told }
        }
        told += adding
        let data = try BadgeRecord.encode(baseAt: baseAt, told: told)
        guard ftruncate(fd, 0) == 0 else { throw StoreError.io("cannot truncate the badge counter file") }
        let written = data.withUnsafeBytes { pwrite(fd, $0.baseAddress, data.count, 0) }
        guard written == data.count else { throw StoreError.io("short write of the badge counter file") }
        do {
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path)
        } catch { throw StoreError.io(error.localizedDescription) }
        return told
    }

    /// `{"baseAt":N,"told":M}`: the base the count belongs to, so a count of an older base is
    /// never added to a newer one.
    struct BadgeRecord {
        let baseAt: Int64
        let told: Int

        static func parse(_ data: Data) throws -> BadgeRecord {
            guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                let baseAt = (object["baseAt"] as? NSNumber)?.int64Value,
                let told = (object["told"] as? NSNumber)?.intValue, told >= 0
            else { throw StoreError.unreadable("the badge counter record is malformed") }
            return BadgeRecord(baseAt: baseAt, told: told)
        }

        static func encode(baseAt: Int64, told: Int) throws -> Data {
            do {
                return try JSONSerialization.data(
                    withJSONObject: ["baseAt": baseAt, "told": told], options: [.sortedKeys])
            } catch { throw StoreError.io(error.localizedDescription) }
        }
    }

    // MARK: - Internals

    /// `{"mailboxId":"…","seq":N}`: the mailbox the position belongs to, so a position of a
    /// mailbox the account has left is never read as the new one's.
    struct ToldRecord {
        let mailboxId: String
        let seq: Int64

        static func parse(_ data: Data) throws -> ToldRecord {
            guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                let mailboxId = object["mailboxId"] as? String,
                let seq = (object["seq"] as? NSNumber)?.int64Value, seq >= 0
            else { throw StoreError.unreadable("the told_through record is malformed") }
            return ToldRecord(mailboxId: mailboxId, seq: seq)
        }

        func seq(for mailbox: String) -> Int64 { mailbox == mailboxId ? seq : 0 }

        static func encode(mailboxId: String, seq: Int64) throws -> Data {
            guard seq >= 0 else { throw StoreError.io("a negative position") }
            do {
                return try JSONSerialization.data(
                    withJSONObject: ["mailboxId": mailboxId, "seq": seq], options: [.sortedKeys])
            } catch { throw StoreError.io(error.localizedDescription) }
        }
    }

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
        let group = try infoValue(NotificationDirectoryStore.appGroupInfoKey)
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

    private static func fileURL(_ accountId: String, suffix: String, createDirectory: Bool) throws -> URL {
        try directoryURL(create: createDirectory).appendingPathComponent(accountId + suffix)
    }

    private static func writeProtected(_ data: Data, to url: URL) throws {
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var excluded = url
            try excluded.setResourceValues(values)
        } catch { throw StoreError.io(error.localizedDescription) }
    }

    /// The keychain query of the account's secrets. The access group is REQUIRED: a query
    /// without it would use the app's own default group, which the extension cannot read.
    private static func keyQuery(_ accountId: String) throws -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: accountId,
            kSecAttrAccessGroup as String: try infoValue(NotificationDirectoryStore.keychainGroupInfoKey),
            kSecAttrSynchronizable as String: false,
        ]
    }

    private static func writeSecrets(accountId: String, secretsJson: String) throws {
        let query = try keyQuery(accountId)
        let attributes: [String: Any] = [
            kSecValueData as String: Data(secretsJson.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var add = query
        add.merge(attributes) { $1 }
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecDuplicateItem {
            let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            guard updated == errSecSuccess else { throw StoreError.keychain(updated) }
        } else if status != errSecSuccess {
            throw StoreError.keychain(status)
        }
    }
}
