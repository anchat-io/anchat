import CryptoKit
import Foundation
import os
import Security

/// What the app shares with the Notification Service Extension so the extension can
/// say what a `deposit` push carries (format in modules/anchat-notify/FORMAT.md,
/// "The peek share").
///
/// Like `NotificationDirectoryStore` this file has NO ExpoModulesCore import: the app
/// compiles it through the pod and the extension target compiles the same file.
///
/// ONE ACCOUNT ON A PHONE, NAMED FOR NONE. Only the signed-in account shares anything, so every
/// name here is fixed and the account is written inside what is kept:
///
///  - ONE keychain item in the shared group (account `account`),
///    `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, holding the account, the mailbox id and
///    the peek function's URL with the secrets (the delivery key ring and the peek signing seed):
///    a push-woken, locked extension reads it after the first unlock since boot, and it never
///    leaves this device;
///  - three small records beside it, each sealed with the directory's key
///    (`NotificationDirectoryStore.directoryKey`) and naming its account inside the seal:
///    `account.told` (`told_through`, the position up to which a deposit was told, written by the
///    app after each pull and by the extension after it told), `account.badge` (how many things
///    the extension told since the badge base the app last wrote into the directory) and
///    `account.feed` (the newest position of the account's own feed the extension told a
///    `message.new` of). Each is updated under an exclusive lock: two processes, and two pushes,
///    write them.
///
/// A record that does not open under the key (the key was made anew, bytes altered) or is another
/// account's reads as none and is replaced by the next write, said once by name. One that opens
/// and is not what it should be throws.
///
/// What an earlier build left (a plain file of the mailbox id and URL, plain counters, items
/// named by the account) is read as it is when nothing newer is there; the app's next share and
/// each record's first write put the new form in place and remove the old.
///
/// The app writes the share in the afterCommit of whatever changed it (`PeekShareWriter`); this
/// file only stores what it is given. NO FALLBACK: a read that fails throws with its reason; the
/// extension then keeps the placeholder, says why and never hides a push.
public enum PeekShareStore {
    static let directoryName = "notify-peek"
    static let keychainService = "io.anchat.notify.peek.v1"
    static let keychainAccount = "account"
    static let shareVersion = 2
    static let recordVersion: UInt8 = 2
    static let recordPrefix = "account."

    /// What an earlier build named by the account, in plain files.
    static let retiredPublicSuffix = ".json"
    static let retiredToldSuffix = ".told.json"
    static let retiredBadgeSuffix = ".badge.json"
    static let retiredFeedSuffix = ".feed"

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

    /// Replaces the share: the one this phone holds, whoever's it was.
    public static func write(accountId: String, publicJson: String, secretsJson: String) throws {
        try requireAccountId(accountId)
        let value = try ShareItem.encode(account: accountId, publicJson: publicJson, secretsJson: secretsJson)
        try writeItem(account: keychainAccount, value: value)
        // Only once the new item is in place. The small records an earlier build left for this
        // account stay until each is first written: their positions are carried, never lost.
        // MUTATION: before the new item — a failed write leaves the extension with no share.
        do {
            try eraseRetired(keepingCountersOf: accountId) { _ in true }
        } catch {
            say("peek.retired_layout_kept")
        }
    }

    /// Deletes everything shared for the account. Idempotent.
    public static func erase(accountId: String) throws {
        try requireAccountId(accountId)
        try eraseRetired(keepingCountersOf: nil) { $0 == accountId }
        try eraseCurrent { $0 == accountId }
    }

    /// Everything shared here that is not `keepAccountId`'s goes; with nil, everything.
    public static func eraseExcept(keepAccountId: String?) throws {
        if let keepAccountId { try requireAccountId(keepAccountId) }
        try eraseRetired(keepingCountersOf: nil) { $0 != keepAccountId }
        if let keepAccountId {
            try eraseCurrent { $0 != keepAccountId }
        } else {
            // Nothing to keep, so nothing to learn: the item and the records go unopened.
            try destroyCurrent()
        }
    }

    /// Erases every share, whatever layout wrote it.
    public static func eraseAll() throws {
        try eraseExcept(keepAccountId: nil)
    }

    // MARK: - Read (the extension)

    /// The account's share, or nil when none was written or the one here is another account's.
    /// Throws `unreadable` when one exists and cannot be read (the phone was not unlocked since
    /// boot: the keychain answers errSecInteractionNotAllowed).
    public static func read(accountId: String) throws -> Items? {
        try requireAccountId(accountId)
        if let data = try readItem(account: keychainAccount) {
            let share = try ShareItem.decode(data)
            // MUTATION: the account not compared — another account's mailbox is read for this one.
            return share.account == accountId ? Items(publicJson: share.publicJson, secretsJson: share.secretsJson) : nil
        }
        return try readRetiredShare(accountId)
    }

    // MARK: - told_through (the app AND the extension)

    /// The position through which deposits were told for `mailboxId`; 0 when nothing was
    /// told, or when the record is of another mailbox (its positions say nothing of this one's).
    public static func toldThrough(accountId: String, mailboxId: String) throws -> Int64 {
        try requireAccountId(accountId)
        let place = try records(accountId)
        return try toldThrough(
            at: place.url(.told), key: { try keyFor(reading: $0) }, account: accountId,
            retired: place.retired(.told), mailboxId: mailboxId)
    }

    static func toldThrough(
        at url: URL, key: KeySource, account: String, retired: URL?, mailboxId: String
    ) throws -> Int64 {
        try current(ToldRecord.self, at: url, key: key, account: account, retired: retired)?.seq(for: mailboxId) ?? 0
    }

    /// Moves `told_through` of `mailboxId` forward to `seq` (never back), or replaces the
    /// record of another mailbox. Under an exclusive lock: the app and the extension both
    /// write it.
    public static func advanceToldThrough(accountId: String, mailboxId: String, seq: Int64) throws {
        try requireAccountId(accountId)
        let place = try records(accountId, create: true)
        try advanceToldThrough(
            at: place.url(.told), key: { try keyFor(writing: $0) }, account: accountId,
            retired: place.retired(.told), mailboxId: mailboxId, seq: seq)
    }

    static func advanceToldThrough(
        at url: URL, key: KeySource, account: String, retired: URL?, mailboxId: String, seq: Int64
    ) throws {
        guard seq >= 0 else { throw StoreError.io("a negative position") }
        _ = try update(ToldRecord.self, at: url, key: key, account: account, retired: retired) { held in
            ToldRecord(mailboxId: mailboxId, seq: max(held?.seq(for: mailboxId) ?? 0, seq))
        }
    }

    // MARK: - The told feed position (the extension)

    /// The newest feed position the extension told a `message.new` of for the account, or nil when
    /// none was ever recorded. A record that does not hold a position throws (never read as "none").
    public static func feedToldThrough(accountId: String) throws -> Int64? {
        try requireAccountId(accountId)
        let place = try records(accountId)
        return try feedToldThrough(
            at: place.url(.feed), key: { try keyFor(reading: $0) }, account: accountId,
            retired: place.retired(.feed))
    }

    static func feedToldThrough(at url: URL, key: KeySource, account: String, retired: URL?) throws -> Int64? {
        try current(FeedRecord.self, at: url, key: key, account: account, retired: retired)?.seq
    }

    /// Moves the account's told feed position forward to `seq` (never back). Under an exclusive
    /// lock: two pushes can run at once.
    public static func advanceFeedToldThrough(accountId: String, seq: Int64) throws {
        try requireAccountId(accountId)
        let place = try records(accountId, create: true)
        try advanceFeedToldThrough(
            at: place.url(.feed), key: { try keyFor(writing: $0) }, account: accountId,
            retired: place.retired(.feed), seq: seq)
    }

    static func advanceFeedToldThrough(
        at url: URL, key: KeySource, account: String, retired: URL?, seq: Int64
    ) throws {
        guard seq >= 1 else { throw StoreError.io("not a feed position") }
        _ = try update(FeedRecord.self, at: url, key: key, account: account, retired: retired) { held in
            // MUTATION: no max — an older position moves the record back.
            FeedRecord(seq: max(held?.seq ?? 0, seq))
        }
    }

    // MARK: - The badge counter (the extension)

    /// Adds `adding` to what the extension told since the badge base written at `baseAt` and
    /// returns the total. A base with another `at` than the record's is a NEW base (the app set the
    /// badge since): the count starts over from `adding`. Under an exclusive lock: two pushes can
    /// run at once.
    public static func addToldSinceBase(accountId: String, baseAt: Int64, adding: Int) throws -> Int {
        try requireAccountId(accountId)
        let place = try records(accountId, create: true)
        return try addToldSinceBase(
            at: place.url(.badge), key: { try keyFor(writing: $0) }, account: accountId,
            retired: place.retired(.badge), baseAt: baseAt, adding: adding)
    }

    static func addToldSinceBase(
        at url: URL, key: KeySource, account: String, retired: URL?, baseAt: Int64, adding: Int
    ) throws -> Int {
        guard adding >= 0 else { throw StoreError.io("a negative count") }
        let next = try update(BadgeRecord.self, at: url, key: key, account: account, retired: retired) { held in
            BadgeRecord(baseAt: baseAt, told: (held?.baseAt == baseAt ? held!.told : 0) + adding)
        }
        return next.told
    }

    // MARK: - The small records

    /// The key a record is sealed with: `fresh` asks the keychain again (another process may
    /// have made the key anew since it was held). Nil: there is none, so nothing sealed opens.
    typealias KeySource = (_ fresh: Bool) throws -> SymmetricKey?

    /// The key `source` gives, its failures in this store's own terms: the directory's key is the
    /// directory store's, and a keychain that refuses it is said as this store's `.keychain` with its
    /// OSStatus (the extension's log names the store's cases, not the directory's).
    static func asked(_ source: KeySource, fresh: Bool) throws -> SymmetricKey? {
        do { return try source(fresh) } catch let error as NotificationDirectoryStore.StoreError {
            // MUTATION: passed on as the directory's — the log says "an error of another kind".
            switch error {
            case .notConfigured(let what): throw StoreError.notConfigured(what)
            case .badAccountId: throw StoreError.badAccountId
            case .unreadable(let why): throw StoreError.unreadable(why)
            case .keychain(let status): throw StoreError.keychain(status)
            case .io(let why): throw StoreError.io(why)
            }
        }
    }

    enum Kind: String {
        case told
        case badge
        case feed
    }

    /// `{"mailboxId":"…","seq":N}`: the mailbox the position belongs to, so a position of a
    /// mailbox the account has left is never read as the new one's.
    struct ToldRecord: PeekShareRecord {
        static let kind = Kind.told
        let mailboxId: String
        let seq: Int64

        init(mailboxId: String, seq: Int64) {
            self.mailboxId = mailboxId
            self.seq = seq
        }

        init(fields: [String: Any]) throws {
            guard let mailboxId = fields["mailboxId"] as? String,
                let seq = (fields["seq"] as? NSNumber)?.int64Value, seq >= 0
            else { throw StoreError.unreadable("the told_through record is malformed") }
            self.init(mailboxId: mailboxId, seq: seq)
        }

        var fields: [String: Any] { ["mailboxId": mailboxId, "seq": seq] }

        static func retired(_ data: Data) throws -> ToldRecord {
            guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                throw StoreError.unreadable("the told_through record is malformed")
            }
            return try ToldRecord(fields: object)
        }

        func seq(for mailbox: String) -> Int64 { mailbox == mailboxId ? seq : 0 }
    }

    /// `{"baseAt":N,"told":M}`: the base the count belongs to, so a count of an older base is
    /// never added to a newer one.
    struct BadgeRecord: PeekShareRecord {
        static let kind = Kind.badge
        let baseAt: Int64
        let told: Int

        init(baseAt: Int64, told: Int) {
            self.baseAt = baseAt
            self.told = told
        }

        init(fields: [String: Any]) throws {
            guard let baseAt = (fields["baseAt"] as? NSNumber)?.int64Value,
                let told = (fields["told"] as? NSNumber)?.intValue, told >= 0
            else { throw StoreError.unreadable("the badge counter record is malformed") }
            self.init(baseAt: baseAt, told: told)
        }

        var fields: [String: Any] { ["baseAt": baseAt, "told": told] }

        static func retired(_ data: Data) throws -> BadgeRecord {
            guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                throw StoreError.unreadable("the badge counter record is malformed")
            }
            return try BadgeRecord(fields: object)
        }
    }

    /// `{"seq":N}`: a feed position, at least 1. An earlier build kept the bare digits.
    struct FeedRecord: PeekShareRecord {
        static let kind = Kind.feed
        let seq: Int64

        init(seq: Int64) { self.seq = seq }

        init(fields: [String: Any]) throws {
            guard let seq = (fields["seq"] as? NSNumber)?.int64Value, seq >= 1 else {
                throw StoreError.unreadable("the told feed position record does not hold a position")
            }
            self.init(seq: seq)
        }

        var fields: [String: Any] { ["seq": seq] }

        static func retired(_ data: Data) throws -> FeedRecord {
            guard let text = String(data: data, encoding: .utf8), !text.isEmpty,
                text.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }), let seq = Int64(text), seq >= 1
            else {
                throw StoreError.unreadable(
                    "the told feed position file does not hold a position (\(data.count) bytes)")
            }
            return FeedRecord(seq: seq)
        }
    }

    /// The record as it stands: the sealed one, else what an earlier build left in the clear.
    /// Read under a shared lock: a writer truncates the file, then writes it, under its exclusive
    /// one, and an empty file read between the two would be "no record".
    static func current<R: PeekShareRecord>(
        _ type: R.Type, at url: URL, key: KeySource, account: String, retired: URL?
    ) throws -> R? {
        let sealed = try lockedContents(of: url, kind: R.kind)
        let plain = sealed?.isEmpty == false ? nil : try retired.flatMap { try contents(of: $0) }
        return try load(type, sealed: sealed, retired: plain, key: key, account: account)
    }

    /// Under the record file's exclusive lock: what `change` makes of the record as it stands is
    /// sealed and written whole; then the plain file an earlier build left is removed.
    static func update<R: PeekShareRecord>(
        _ type: R.Type, at url: URL, key: KeySource, account: String, retired: URL?,
        change: (R?) throws -> R
    ) throws -> R {
        let fd = open(url.path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { throw StoreError.io("cannot open the \(R.kind.rawValue) record (errno \(errno))") }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { throw StoreError.io("cannot lock the \(R.kind.rawValue) record") }
        defer { flock(fd, LOCK_UN) }
        let size = Int(lseek(fd, 0, SEEK_END))
        var existing = Data()
        if size > 0 {
            var buffer = [UInt8](repeating: 0, count: size)
            guard pread(fd, &buffer, size, 0) == size else {
                throw StoreError.io("short read of the \(R.kind.rawValue) record")
            }
            existing = Data(buffer)
        }
        let plain = existing.isEmpty ? try retired.flatMap { try contents(of: $0) } : nil
        let held = try load(type, sealed: existing, retired: plain, key: key, account: account)
        let next = try change(held)
        // The key the keychain holds NOW: a held one may be of a sign-out since (deleted, then made
        // anew), and a record sealed under it would open for nobody.
        // MUTATION: the held key — the next process reads the record as none.
        guard let sealingKey = try asked(key, fresh: true) else { throw StoreError.io("no key to seal the record with") }
        let data = try seal(next, key: sealingKey, account: account)
        guard ftruncate(fd, 0) == 0 else { throw StoreError.io("cannot truncate the \(R.kind.rawValue) record") }
        let written = data.withUnsafeBytes { pwrite(fd, $0.baseAddress, data.count, 0) }
        guard written == data.count else { throw StoreError.io("short write of the \(R.kind.rawValue) record") }
        do {
            try FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: url.path)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            var excluded = url
            try excluded.setResourceValues(values)
        } catch { throw StoreError.io("the \(R.kind.rawValue) record's protection could not be set") }
        // MUTATION: removed before the sealed record is written — a failed write loses the count.
        if let retired, FileManager.default.fileExists(atPath: retired.path) {
            do { try FileManager.default.removeItem(at: retired) } catch {
                say("peek.retired_record_kept kind=\(R.kind.rawValue)")
            }
        }
        return next
    }

    /// The record from its sealed bytes, else from the plain bytes an earlier build left.
    static func load<R: PeekShareRecord>(
        _ type: R.Type, sealed: Data?, retired: Data?, key: KeySource, account: String
    ) throws -> R? {
        if let sealed, !sealed.isEmpty {
            guard let fields = try openSealed(sealed, kind: R.kind, key: key, account: account) else { return nil }
            return try R(fields: fields)
        }
        if let retired, !retired.isEmpty { return try R.retired(retired) }
        return nil
    }

    /// `0x02 | nonce(12) | ciphertext | tag(16)`, the account inside the seal.
    static func seal<R: PeekShareRecord>(_ record: R, key: SymmetricKey, account: String) throws -> Data {
        var fields = record.fields
        fields["account"] = account
        let text: Data
        do { text = try JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) } catch {
            throw StoreError.io("the \(R.kind.rawValue) record could not be encoded")
        }
        let box = try AES.GCM.seal(text, using: key, authenticating: additionalData(R.kind))
        guard let combined = box.combined else { throw StoreError.io("no combined box") }
        var out = Data([recordVersion])
        out.append(combined)
        return out
    }

    /// The record's fields, or nil when it does not open under the key (said once) or is another
    /// account's. A held key that no longer opens it is asked for again once.
    static func openSealed(_ sealed: Data, kind: Kind, key: KeySource, account: String) throws -> [String: Any]? {
        guard sealed.count >= 1 + 12 + 16, sealed[sealed.startIndex] == recordVersion,
            let box = try? AES.GCM.SealedBox(combined: sealed.dropFirst())
        else {
            sayOnce("peek.record_unopened kind=\(kind.rawValue)")
            return nil
        }
        var plain: Data?
        for fresh in [false, true] {
            guard let k = try asked(key, fresh: fresh) else { break }
            if let opened = try? AES.GCM.open(box, using: k, authenticating: additionalData(kind)) {
                plain = opened
                break
            }
        }
        guard let plain else {
            sayOnce("peek.record_unopened kind=\(kind.rawValue)")
            return nil
        }
        guard var fields = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any],
            let owner = fields.removeValue(forKey: "account") as? String
        else { throw StoreError.unreadable("the \(kind.rawValue) record is malformed") }
        // MUTATION: the account not compared — another account's position is read for this one.
        return owner == account ? fields : nil
    }

    static func additionalData(_ kind: Kind) -> Data { Data("anchat-notify-peek-v2:\(kind.rawValue)".utf8) }

    /// Where the account's records are, and the plain files an earlier build named by it.
    struct RecordPlace {
        let directory: URL
        let accountId: String

        func url(_ kind: Kind) -> URL { directory.appendingPathComponent(recordPrefix + kind.rawValue) }

        func retired(_ kind: Kind) -> URL {
            let suffix: String
            switch kind {
            case .told: suffix = retiredToldSuffix
            case .badge: suffix = retiredBadgeSuffix
            case .feed: suffix = retiredFeedSuffix
            }
            return directory.appendingPathComponent(accountId + suffix)
        }
    }

    private static func records(_ accountId: String, create: Bool = false) throws -> RecordPlace {
        RecordPlace(directory: try directoryURL(create: create), accountId: accountId)
    }

    private static func keyFor(reading fresh: Bool) throws -> SymmetricKey? {
        try NotificationDirectoryStore.directoryKey(create: false, fresh: fresh)
    }

    private static func keyFor(writing fresh: Bool) throws -> SymmetricKey? {
        try NotificationDirectoryStore.directoryKey(create: true, fresh: fresh)
    }

    // MARK: - The share item

    /// `{"v":2,"account":"<userId>","public":{…},"secrets":{…}}`.
    struct ShareItem {
        let account: String
        let publicJson: String
        let secretsJson: String

        static func encode(account: String, publicJson: String, secretsJson: String) throws -> Data {
            guard let publicPart = try? JSONSerialization.jsonObject(with: Data(publicJson.utf8)),
                let secrets = try? JSONSerialization.jsonObject(with: Data(secretsJson.utf8))
            else { throw StoreError.io("the share is not JSON") }
            do {
                return try JSONSerialization.data(
                    withJSONObject: ["v": shareVersion, "account": account, "public": publicPart, "secrets": secrets],
                    options: [.sortedKeys])
            } catch { throw StoreError.io("the share could not be encoded") }
        }

        static func decode(_ data: Data) throws -> ShareItem {
            guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                (object["v"] as? Int) == shareVersion, let account = object["account"] as? String,
                let publicPart = object["public"], let secrets = object["secrets"],
                let publicData = try? JSONSerialization.data(withJSONObject: publicPart, options: [.sortedKeys]),
                let secretsData = try? JSONSerialization.data(withJSONObject: secrets, options: [.sortedKeys]),
                let publicJson = String(data: publicData, encoding: .utf8),
                let secretsJson = String(data: secretsData, encoding: .utf8)
            else { throw StoreError.unreadable("the share is malformed") }
            return ShareItem(account: account, publicJson: publicJson, secretsJson: secretsJson)
        }
    }

    // MARK: - What an earlier build left (read and removed, never written)

    /// `<userId>.json` and its item (keychain account = the id), read as they are.
    private static func readRetiredShare(_ accountId: String) throws -> Items? {
        let url = try directoryURL(create: false).appendingPathComponent(accountId + retiredPublicSuffix)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let publicData: Data
        do { publicData = try Data(contentsOf: url) } catch {
            throw StoreError.unreadable("the public file cannot be read")
        }
        guard let secretsData = try readItem(account: accountId) else {
            throw StoreError.unreadable("the secrets are gone from the keychain")
        }
        guard let publicJson = String(data: publicData, encoding: .utf8),
            let secretsJson = String(data: secretsData, encoding: .utf8)
        else { throw StoreError.unreadable("not UTF-8") }
        return Items(publicJson: publicJson, secretsJson: secretsJson)
    }

    /// The old files and items of the accounts `goes` names go; the small records of
    /// `keepingCountersOf` stay (the first write of each carries it). Throws when they cannot.
    private static func eraseRetired(keepingCountersOf kept: String?, _ goes: (String) -> Bool) throws {
        let directory = try directoryURL(create: false)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        let sweep = retiredSweep(
            names: names, keychainAccounts: try keychainAccounts(), keepingCountersOf: kept, goes)
        for name in sweep.files { try remove(directory.appendingPathComponent(name)) }
        for id in sweep.items { try deleteItem(account: id) }
    }

    /// Which of `names` (the folder's files) and `keychainAccounts` (the service's items) an earlier
    /// build left for an account `goes` names, the small records of `kept` left out. A name of the
    /// current layout is never an earlier build's: `account.feed` would otherwise read as the feed
    /// file of an account named `account`, and the share's own item as that account's.
    static func retiredSweep(
        names: [String], keychainAccounts: [String], keepingCountersOf kept: String?,
        _ goes: (String) -> Bool
    ) -> (files: [String], items: [String]) {
        var files: [String] = []
        // MUTATION: the current item not left out — every sweep deletes the share itself.
        var accounts = Set(keychainAccounts.filter { $0 != keychainAccount })
        // MUTATION: the current records not skipped — `account.feed` taken for an earlier build's.
        for name in names where !name.hasPrefix(recordPrefix) {
            for suffix in [retiredToldSuffix, retiredBadgeSuffix, retiredPublicSuffix, retiredFeedSuffix]
            where name.hasSuffix(suffix) {
                let id = String(name.dropLast(suffix.count))
                guard NotificationDirectoryStore.isAccountId(id), goes(id) else { break }
                accounts.insert(id)
                let counter = suffix != retiredPublicSuffix
                if counter && id == kept { break }
                files.append(name)
                break
            }
        }
        return (files, accounts.filter(goes).sorted())
    }

    /// The share item and the small records go when they are an account's `goes` names, or
    /// cannot be told whose they are.
    private static func eraseCurrent(_ goes: (String) -> Bool) throws {
        if let data = try readItem(account: keychainAccount) {
            let owner = try? ShareItem.decode(data).account
            if owner.map(goes) ?? true { try deleteItem(account: keychainAccount) }
        }
        let directory = try directoryURL(create: false)
        for kind in [Kind.told, .badge, .feed] {
            let url = directory.appendingPathComponent(recordPrefix + kind.rawValue)
            guard let sealed = try contents(of: url) else { continue }
            if try recordOwner(sealed, kind: kind).map(goes) ?? true { try remove(url) }
        }
    }

    /// The share item and every small record, unread.
    private static func destroyCurrent() throws {
        try deleteItem(account: keychainAccount)
        let directory = try directoryURL(create: false)
        for kind in [Kind.told, .badge, .feed] { try remove(directory.appendingPathComponent(recordPrefix + kind.rawValue)) }
    }

    /// Whose a sealed record is, or nil when it opens for nobody.
    private static func recordOwner(_ sealed: Data, kind: Kind) throws -> String? {
        guard sealed.count >= 1 + 12 + 16, sealed[sealed.startIndex] == recordVersion,
            let box = try? AES.GCM.SealedBox(combined: sealed.dropFirst()),
            let key = try asked({ try NotificationDirectoryStore.directoryKey(create: false, fresh: $0) }, fresh: true),
            let plain = try? AES.GCM.open(box, using: key, authenticating: additionalData(kind)),
            let fields = (try? JSONSerialization.jsonObject(with: plain)) as? [String: Any]
        else { return nil }
        return fields["account"] as? String
    }

    // MARK: - Files, places and the keychain

    private static let storeLog = OSLog(subsystem: "io.anchat.notify", category: "peek-share")
    private static let saidLock = NSLock()
    private static var said = Set<String>()

    private static func say(_ line: String) {
        os_log("%{public}@", log: storeLog, type: .error, line)
    }

    /// Said once per process: a record that does not open is read at every push until replaced.
    private static func sayOnce(_ line: String) {
        saidLock.lock()
        let first = said.insert(line).inserted
        saidLock.unlock()
        if first { say(line) }
    }

    /// The record file's bytes, read under a shared lock; nil when there is no file.
    private static func lockedContents(of url: URL, kind: Kind) throws -> Data? {
        let fd = open(url.path, O_RDONLY)
        if fd < 0 {
            if errno == ENOENT { return nil }
            throw StoreError.io("cannot open the \(kind.rawValue) record (errno \(errno))")
        }
        defer { close(fd) }
        // MUTATION: no shared lock — a read between a writer's truncate and its write is "none".
        guard flock(fd, LOCK_SH) == 0 else { throw StoreError.io("cannot lock the \(kind.rawValue) record") }
        defer { flock(fd, LOCK_UN) }
        let size = Int(lseek(fd, 0, SEEK_END))
        guard size > 0 else { return Data() }
        var buffer = [UInt8](repeating: 0, count: size)
        guard pread(fd, &buffer, size, 0) == size else {
            throw StoreError.io("short read of the \(kind.rawValue) record")
        }
        return Data(buffer)
    }

    private static func contents(of url: URL) throws -> Data? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do { return try Data(contentsOf: url) } catch { throw StoreError.io("a record cannot be read") }
    }

    private static func remove(_ url: URL) throws {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        do { try FileManager.default.removeItem(at: url) } catch {
            throw StoreError.io("a peek share file could not be deleted")
        }
    }

    private static func requireAccountId(_ accountId: String) throws {
        guard NotificationDirectoryStore.isAccountId(accountId) else { throw StoreError.badAccountId }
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
            } catch { throw StoreError.io("the peek share's folder could not be made") }
        }
        return directory
    }

    /// The keychain query of one item. The access group is REQUIRED: a query without it would
    /// use the app's own default group, which the extension cannot read.
    private static func itemQuery(account: String) throws -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: try infoValue(NotificationDirectoryStore.keychainGroupInfoKey),
            kSecAttrSynchronizable as String: false,
        ]
    }

    private static func readItem(account: String) throws -> Data? {
        var query = try itemQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw StoreError.keychain(status) }
        return data
    }

    private static func writeItem(account: String, value: Data) throws {
        let query = try itemQuery(account: account)
        let attributes: [String: Any] = [
            kSecValueData as String: value,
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

    private static func deleteItem(account: String) throws {
        let status = SecItemDelete(try itemQuery(account: account) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound { throw StoreError.keychain(status) }
    }

    /// The keychain accounts this service holds: `account`, and any an earlier build named.
    private static func keychainAccounts() throws -> [String] {
        var query = try itemQuery(account: keychainAccount)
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

/// One small record of the peek share: its fields (without the account, which every record
/// carries), and how an earlier build's plain file read.
protocol PeekShareRecord {
    static var kind: PeekShareStore.Kind { get }
    init(fields: [String: Any]) throws
    var fields: [String: Any] { get }
    static func retired(_ data: Data) throws -> Self
}
