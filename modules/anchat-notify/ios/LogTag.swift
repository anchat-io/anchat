import CryptoKit
import Foundation
import Security

/// The tag a call id (or a Space, ring or ring deposit id) is written as in this phone's logs.
///
/// A log line never carries the id itself: it carries `#` and 10 hex characters, the first 5 bytes
/// of HMAC-SHA-256 of the id under a random 32-byte key that exists only on this phone. Lines of
/// one call carry one tag; without the key nobody can tell which call a tag is, nor test a known
/// call id against it. JavaScript asks this enum for its tags (`logTag`), so JavaScript and native
/// give one call the same tag on one phone.
///
/// The key lives exactly while an account's notification directory does: made when a directory is
/// written (`ensureKey`), destroyed when the last one goes (`erase`, from the module's erase,
/// erase-all and an empty launch sweep). Asking for a tag never makes a key. At rest it is one
/// keychain item in the shared access group the directory keys use, this device only, readable
/// after the first unlock, never synchronised; in memory it is read once per process and each id's
/// tag is kept in a small cache, both cleared by `erase`.
///
/// When there is no tag the answer is a fixed word that says why, never the id: `locked` (the
/// phone has not been unlocked since it started), `noKey` (no account is signed in), `keyFailed`
/// (the keychain failed this once). No ExpoModulesCore import; the extension does not compile it.
public enum LogTag {
    public static let locked = "#locked"
    public static let noKey = "#nokey"
    public static let keyFailed = "#keyfail"

    static let keychainService = "io.anchat.log-tag.v1"
    static let keychainAccount = "key"
    static let keyBytes = 32
    static let tagBytes = 5
    static let cacheLimit = 64

    // Case 0 of tests/vectors/log-tag.json, for the debug self-test (log-tag-native-source.test.ts
    // holds these equal to the JSON).
    static let selfTestKeyHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
    static let selfTestId = "53179d38-91f7-4714-8242-b02ceb97b3e6"
    static let selfTestTag = "#22dbaf777c"

    /// Guards the key and the cache; held for memory work and the first read of the key in a
    /// process, never while a key is made.
    private static let lock = NSLock()
    /// Serialises making and destroying the key. Making runs outside `lock`: a tagged log line
    /// never waits for the keychain to add an item; one tagged meanwhile has no key to tag with and
    /// says `noKey`, the word of a phone with no key (a tag computed later could not be written
    /// into a line already logged). The key is published under `lock` once its item is in place.
    private static let making = NSLock()
    private static var key: SymmetricKey?
    // Ids in the order they were last asked for: the least recent goes first.
    private static var cache: [String: String] = [:]
    private static var order: [String] = []

    /// The tag of `id` on this phone. Reads the key, never makes it. Never throws, never returns `id`.
    public static func of(_ id: String) -> String { of(id, load: load) }

    static func of(_ id: String, load: () -> Loaded) -> String {
        lock.lock()
        defer { lock.unlock() }
        if let hit = cache[id] {
            touch(id)
            return hit
        }
        let k: SymmetricKey
        if let held = key {
            k = held
        } else {
            switch load() {
            case .key(let loaded):
                key = loaded
                k = loaded
            case .word(let word):
                return word
            }
        }
        let t = tag(key: k, id: id)
        cache[id] = t
        touch(id)
        if order.count > cacheLimit, let eldest = order.first {
            order.removeFirst()
            cache.removeValue(forKey: eldest)
        }
        return t
    }

    /// The tag of `id` under `key`: "#" and the first 5 bytes of HMAC-SHA-256, lower-case hex. Pure.
    public static func tag(key: SymmetricKey, id: String) -> String {
        // ASCII A-Z lowered by hand, not by a locale: a CallKit UUID in capitals and the same call
        // id in lower case are one call.
        let bytes = Data(id.utf8.map { (0x41...0x5A).contains($0) ? $0 + 0x20 : $0 })
        let mac = HMAC<SHA256>.authenticationCode(for: bytes, using: key)
        var out = "#"
        for byte in Array(mac).prefix(tagBytes) {
            out += String(format: "%02x", byte)
        }
        return out
    }

    /// Makes the key when the phone has none. Called when an account's directory is written. An
    /// item that is not a key of this size is replaced; a keychain that refuses the read throws, so
    /// a key that may still be good is never overwritten.
    public static func ensureKey() throws { try ensure(read: readKey, make: makeKey) }

    /// `read`: the key the keychain holds, nil when none; `make`: a new one, stored.
    static func ensure(read: () throws -> SymmetricKey?, make: () throws -> SymmetricKey) throws {
        making.lock()
        defer { making.unlock() }
        lock.lock()
        let held = key != nil
        lock.unlock()
        if held { return }
        // MUTATION: made under `lock` — every tagged line waits for the keychain.
        let made = try read() ?? make()
        lock.lock()
        key = made
        cache.removeAll()
        order.removeAll()
        lock.unlock()
    }

    /// The key the keychain holds, or nil when it holds none (an item that is not a key of this
    /// size is deleted). A refusal throws.
    private static func readKey() throws -> SymmetricKey? {
        let (status, data) = try readItem()
        if status == errSecSuccess, let data, data.count == keyBytes { return SymmetricKey(data: data) }
        if status == errSecSuccess {
            let deleted = SecItemDelete(try keyQuery() as CFDictionary)
            guard deleted == errSecSuccess || deleted == errSecItemNotFound else {
                throw NotificationDirectoryStore.StoreError.keychain(deleted)
            }
        } else if status != errSecItemNotFound {
            throw NotificationDirectoryStore.StoreError.keychain(status)
        }
        return nil
    }

    /// A new key, stored; one another process of the app stored first is the key.
    private static func makeKey() throws -> SymmetricKey {
        let fresh = SymmetricKey(size: .bits256)
        var add = try keyQuery()
        add[kSecValueData as String] = fresh.withUnsafeBytes { Data($0) }
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let added = SecItemAdd(add as CFDictionary, nil)
        if added == errSecDuplicateItem {
            let (again, existing) = try readItem()
            guard again == errSecSuccess, let existing, existing.count == keyBytes else {
                throw NotificationDirectoryStore.StoreError.keychain(again)
            }
            return SymmetricKey(data: existing)
        }
        guard added == errSecSuccess else { throw NotificationDirectoryStore.StoreError.keychain(added) }
        return fresh
    }

    /// The keychain item and everything held in memory go. Idempotent.
    public static func erase() throws {
        making.lock()
        defer { making.unlock() }
        // Both locks: a tagger never reads the item back between the memory going and the item.
        lock.lock()
        defer { lock.unlock() }
        key = nil
        cache.removeAll()
        order.removeAll()
        let status = SecItemDelete(try keyQuery() as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            throw NotificationDirectoryStore.StoreError.keychain(status)
        }
    }

    /// The vectors' case 0 under this phone's CryptoKit: true when the tag is the vector's.
    public static func selfTest() -> Bool {
        var bytes = [UInt8]()
        var index = selfTestKeyHex.startIndex
        while index < selfTestKeyHex.endIndex {
            let next = selfTestKeyHex.index(index, offsetBy: 2)
            guard let byte = UInt8(selfTestKeyHex[index..<next], radix: 16) else { return false }
            bytes.append(byte)
            index = next
        }
        let k = SymmetricKey(data: Data(bytes))
        return tag(key: k, id: selfTestId) == selfTestTag
            && tag(key: k, id: selfTestId.uppercased()) == selfTestTag
    }

    // MARK: - Internals

    enum Loaded {
        case key(SymmetricKey)
        case word(String)
    }

    /// The key from the keychain, or the word that says why there is none. Never makes one.
    private static func load() -> Loaded {
        guard let (status, data) = try? readItem() else { return .word(keyFailed) }
        switch status {
        case errSecSuccess:
            guard let data, data.count == keyBytes else { return .word(noKey) }
            return .key(SymmetricKey(data: data))
        case errSecInteractionNotAllowed:
            return .word(locked)
        case errSecItemNotFound:
            return .word(noKey)
        default:
            return .word(keyFailed)
        }
    }

    /// The keychain's answer for the key's item, with its bytes when it has them.
    private static func readItem() throws -> (OSStatus, Data?) {
        var read = try keyQuery()
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &item)
        return (status, item as? Data)
    }

    private static func touch(_ id: String) {
        if let at = order.firstIndex(of: id) { order.remove(at: at) }
        order.append(id)
    }

    /// The access group is the one the directory keys use; this device only, never synchronised.
    private static func keyQuery() throws -> [String: Any] {
        guard let group = Bundle.main.object(
            forInfoDictionaryKey: NotificationDirectoryStore.keychainGroupInfoKey) as? String,
            !group.isEmpty
        else {
            throw NotificationDirectoryStore.StoreError.notConfigured(
                "Info.plist key \(NotificationDirectoryStore.keychainGroupInfoKey)")
        }
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessGroup as String: group,
            kSecAttrSynchronizable as String: false,
        ]
    }
}
