import Foundation

/// What the app shared with the extension for one account: the
/// mailbox, the peek function's URL, the peek signing seed and the delivery key ring. Read
/// from `PeekShareStore` (the app writes it, `PeekShareWriter.ts`); the format is
/// modules/anchat-notify/FORMAT.md, "The peek share".
///
/// NO FALLBACK. A share that is not the version this build reads, or whose key material is not
/// the length it must be, throws: the extension then keeps the placeholder and says why. It
/// never reads a half share as an empty one.
struct PeekShare {
    /// The share format this build reads (`v`).
    static let version = 1
    static let seedBytes = 32
    static let keyIdBytes = 4
    static let x25519SecretBytes = 32
    static let mlkemSeedBytes = 64

    /// One delivery key of the ring, in the shape the Rust core takes (`CoreDepositPeek` maps it
    /// onto the generated `DeliveryRingKey` in one place).
    struct RingKey: Equatable {
        let keyId: Data
        let x25519Secret: Data
        /// The 64-byte FIPS 203 seed, the form the device stores every ML-KEM secret in.
        let mlkemSeed: Data
    }

    enum ParseError: Error, CustomStringConvertible {
        case malformed(String)
        var description: String {
            switch self {
            case .malformed(let why): return "peek share is malformed: \(why)"
            }
        }
    }

    let mailboxId: String
    let peekUrl: URL
    let peekSeed: Data
    /// The current key first, then the previous one while it is inside its retention.
    let ring: [RingKey]

    /// The account's share, or nil when none was written. Throws when one exists and cannot be read.
    static func load(accountId: String) throws -> PeekShare? {
        guard let items = try PeekShareStore.read(accountId: accountId) else { return nil }
        return try parse(publicJson: items.publicJson, secretsJson: items.secretsJson)
    }

    static func parse(publicJson: String, secretsJson: String) throws -> PeekShare {
        let publicPart = try object(publicJson, "the public file")
        let secrets = try object(secretsJson, "the secrets")
        guard (publicPart["v"] as? Int) == version, (secrets["v"] as? Int) == version else {
            throw ParseError.malformed("not version \(version)")
        }
        guard let mailboxId = publicPart["mailboxId"] as? String, isMailboxId(mailboxId) else {
            throw ParseError.malformed("the mailbox id is not 32 lowercase hex characters")
        }
        guard let urlText = publicPart["peekUrl"] as? String, let url = URL(string: urlText),
            url.scheme == "https", url.host != nil
        else { throw ParseError.malformed("the peek URL is not an https URL") }
        let seed = try bytes(secrets["peekSeed"], seedBytes, "the peek seed")
        guard let ringJson = secrets["ring"] as? [[String: Any]], !ringJson.isEmpty else {
            throw ParseError.malformed("the ring holds no key")
        }
        let ring = try ringJson.map { entry in
            RingKey(
                keyId: try bytes(entry["keyId"], keyIdBytes, "a key id"),
                x25519Secret: try bytes(entry["x25519Secret"], x25519SecretBytes, "an X25519 secret"),
                mlkemSeed: try bytes(entry["mlkemSeed"], mlkemSeedBytes, "an ML-KEM seed"))
        }
        return PeekShare(mailboxId: mailboxId, peekUrl: url, peekSeed: seed, ring: ring)
    }

    private static func object(_ json: String, _ what: String) throws -> [String: Any] {
        guard let object = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any] else {
            throw ParseError.malformed("\(what) is not a JSON object")
        }
        return object
    }

    private static func bytes(_ raw: Any?, _ length: Int, _ what: String) throws -> Data {
        guard let text = raw as? String, let data = Data(base64Encoded: text), data.count == length else {
            throw ParseError.malformed("\(what) is not \(length) bytes of base64")
        }
        return data
    }

    private static func isMailboxId(_ text: String) -> Bool {
        text.utf8.count == 32 && text.utf8.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
    }
}
