import CryptoKit
import Foundation

/// The ring seal `r` of an incoming call's push, opened on the iPhone.
///
/// WHY IT IS HERE. The PushKit handler must report a call to CallKit before it returns, with the
/// caller's name, and JS may not be running; the Rust core is linked into the Notification Service
/// Extension only. So the seal is built from CryptoKit alone: ChaCha20-Poly1305 (RFC 8439).
///
///   plain (768 B) = canonicalBytes(["anchat-ring-v1", phase, caller_user_id, caller_device_id, call_id,
///                                   media, started_at_ms, ring_deposit_id, call_kind, ring_id,
///                                   party_user_ids]) ‖ zero bytes to exactly 768
///   r             = 0x01 ‖ nonce(12) ‖ ChaCha20-Poly1305(K_ring, nonce,
///                                   aad = "anchat-ring-v1" ‖ hex-decoded mailbox_id (16), plain)  (797 B)
///
/// The TypeScript twin is `src/data/crypto/v2/ringSeal.ts`; `tests/vectors/ring-seal.json` holds all
/// of them, and `RingSealSelfTest` runs case 0 at module start in a debug build. The app's JS seals and
/// opens through `aeadSeal` / `aeadOpen` here (`anchat-notify`'s `ringAeadSeal` / `ringAeadOpen`), so
/// one AEAD implementation serves the phone. No ExpoModulesCore import: the AppDelegate calls it.
public enum RingSeal {
    public static let label = "anchat-ring-v1"
    public static let version: UInt8 = 1
    public static let plainBytes = 768
    public static let nonceBytes = 12
    public static let tagBytes = 16
    public static let sealedBytes = 1 + 12 + 768 + 16
    static let fieldCount = 11
    static let lockedUUIDLabel = "anchat-callkit-ring-locked-v1"

    /// One key the account opens rings with (the notification directory's `ringKeys`).
    public struct Key {
        public let peerUserId: String
        public let key: Data
        public let generation: Int
        public init(peerUserId: String, key: Data, generation: Int) {
            self.peerUserId = peerUserId
            self.key = key
            self.generation = generation
        }
    }

    /// What an opened ring says.
    public struct Opened: Equatable {
        public let phase: String
        public let callerUserId: String
        public let callerDeviceId: String
        public let callId: String
        public let media: String
        public let startedAtMs: Int64
        public let ringDepositId: String
        public let callKind: String
        public let ringId: String
        public let partyUserIds: [String]
        public var hasVideo: Bool { media == "VIDEO" }
    }

    /// Why a ring did not open. The text never carries an id.
    public enum Failure: Error, CustomStringConvertible {
        /// Not a version 1 ring of 797 bytes, or a mailbox id that is not 32 lowercase hex.
        case badEnvelope(String)
        /// No key of the account opens it (`ring.unopened`).
        case noKeyOpens
        /// A key opened it and what it holds is not a ring.
        case plainMalformed(String)
        /// A key opened it and it names a caller the key was not made for.
        case callerMismatch

        public var description: String {
            switch self {
            case .badEnvelope(let why): return "ring-bad-envelope: \(why)"
            case .noKeyOpens: return "ring.unopened: no key of the account opens it"
            case .plainMalformed(let why): return "ring-plain-malformed: \(why)"
            case .callerMismatch: return "ring-caller-mismatch"
            }
        }
    }

    // MARK: - The AEAD

    /// ChaCha20-Poly1305: ciphertext ‖ 16-byte tag.
    public static func aeadSeal(key: Data, nonce: Data, aad: Data, plain: Data) throws -> Data {
        let box = try ChaChaPoly.seal(
            plain, using: SymmetricKey(data: key), nonce: try ChaChaPoly.Nonce(data: nonce),
            authenticating: aad)
        var out = Data(box.ciphertext)
        out.append(box.tag)
        return out
    }

    /// The plaintext, or nil when the tag does not verify.
    public static func aeadOpen(key: Data, nonce: Data, aad: Data, sealed: Data) -> Data? {
        guard key.count == 32, nonce.count == nonceBytes, sealed.count >= tagBytes,
            let n = try? ChaChaPoly.Nonce(data: nonce),
            let box = try? ChaChaPoly.SealedBox(
                nonce: n, ciphertext: sealed.prefix(sealed.count - tagBytes),
                tag: sealed.suffix(tagBytes))
        else { return nil }
        return try? ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: aad)
    }

    // MARK: - Opening

    /// `"anchat-ring-v1" ‖ the 16 bytes of the mailbox id`.
    public static func aad(mailboxId: String) throws -> Data {
        guard mailboxId.count == 32, let bytes = hexBytes(mailboxId) else {
            throw Failure.badEnvelope("the mailbox id is not 32 lowercase hex")
        }
        var out = Data(label.utf8)
        out.append(bytes)
        return out
    }

    /// Opens `r` with every key of the account; the opened caller must be the key's peer.
    public static func open(r: Data, mailboxId: String, keys: [Key]) throws -> Opened {
        guard r.count == sealedBytes, r[r.startIndex] == version else {
            throw Failure.badEnvelope("not a version 1 ring of 797 bytes")
        }
        let boundTo = try Self.aad(mailboxId: mailboxId)
        let bytes = Data(r)
        let nonce = bytes.subdata(in: 1..<(1 + nonceBytes))
        let sealed = bytes.subdata(in: (1 + nonceBytes)..<bytes.count)
        for entry in keys {
            guard let plain = aeadOpen(key: entry.key, nonce: nonce, aad: boundTo, sealed: sealed) else { continue }
            let opened = try parse(plain: plain)
            guard opened.callerUserId == entry.peerUserId else { throw Failure.callerMismatch }
            return opened
        }
        throw Failure.noKeyOpens
    }

    /// Eleven length-framed fields, then zeros; every field checked as `ringSeal.ts` checks it.
    static func parse(plain: Data) throws -> Opened {
        let p = [UInt8](plain)
        guard p.count == plainBytes else { throw Failure.plainMalformed("not 768 bytes") }
        var fields: [String] = []
        var o = 0
        for _ in 0..<fieldCount {
            guard o + 4 <= p.count else { throw Failure.plainMalformed("truncated frame header") }
            let len = Int(p[o]) << 24 | Int(p[o + 1]) << 16 | Int(p[o + 2]) << 8 | Int(p[o + 3])
            o += 4
            guard len <= p.count - o else { throw Failure.plainMalformed("a frame runs past the end") }
            guard let text = String(bytes: p[o..<(o + len)], encoding: .utf8) else {
                throw Failure.plainMalformed("a field is not UTF-8")
            }
            fields.append(text)
            o += len
        }
        guard p[o...].allSatisfy({ $0 == 0 }) else { throw Failure.plainMalformed("the padding is not zero") }
        let phase = fields[1], caller = fields[2], device = fields[3], callId = fields[4]
        let media = fields[5], startedAt = fields[6], depositId = fields[7], kind = fields[8]
        let ringId = fields[9], parties = fields[10]
        func id(_ s: String) -> Bool { !s.isEmpty && !s.contains(",") }
        let partyIds = parties.isEmpty ? [] : parties.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
        guard fields[0] == label else { throw Failure.plainMalformed("label") }
        guard phase == "start" || phase == "end" else { throw Failure.plainMalformed("phase") }
        guard id(caller), id(device), id(callId) else { throw Failure.plainMalformed("an id") }
        guard media == "AUDIO" || media == "VIDEO" else { throw Failure.plainMalformed("media") }
        guard isDecimal(startedAt), let started = Int64(startedAt), started <= 9_007_199_254_740_991 else {
            throw Failure.plainMalformed("started_at_ms")
        }
        guard depositId.count == 32, hexBytes(depositId) != nil else { throw Failure.plainMalformed("ring_deposit_id") }
        switch kind {
        case "p2p":
            // The call id is the CallKit UUID: a canonical lower-case UUID,
            // never the nil one. Anything else goes to `reportUnringable`.
            guard isP2pCallId(callId) else { throw Failure.plainMalformed("p2p call_id") }
            guard ringId.isEmpty, partyIds.isEmpty else { throw Failure.plainMalformed("p2p ring_id") }
        case "mesh": guard !ringId.isEmpty, partyIds.allSatisfy(id) else { throw Failure.plainMalformed("mesh ring_id") }
        default: throw Failure.plainMalformed("call_kind")
        }
        return Opened(
            phase: phase, callerUserId: caller, callerDeviceId: device, callId: callId, media: media,
            startedAtMs: started, ringDepositId: depositId, callKind: kind, ringId: ringId,
            partyUserIds: partyIds)
    }

    /// A 1:1 call's id: 8-4-4-4-12 lower-case hex, not the nil UUID (ringSeal.ts `isP2pCallId`).
    static func isP2pCallId(_ s: String) -> Bool {
        let groups = s.split(separator: "-", omittingEmptySubsequences: false)
        guard groups.map(\.count) == [8, 4, 4, 4, 12] else { return false }
        let hex = Set("0123456789abcdef")
        guard groups.allSatisfy({ $0.allSatisfy { hex.contains($0) } }) else { return false }
        return s != "00000000-0000-0000-0000-000000000000"
    }

    // MARK: - Names

    /// The CallKit UUID of a ring that could not be opened before the first unlock: the first 16
    /// bytes of SHA-256("anchat-callkit-ring-locked-v1" ‖ r), version 8 and the RFC 9562 variant, lower
    /// case. Mirrors `lockedRingCallUuid` (ringSeal.ts); `ring-seal.json`'s `locked_uuid` holds both.
    public static func lockedCallUUID(r: Data) -> String {
        var input = Data(lockedUUIDLabel.utf8)
        input.append(r)
        var b = Array(SHA256.hash(data: input).prefix(16))
        b[6] = (b[6] & 0x0f) | 0x80
        b[8] = (b[8] & 0x3f) | 0x80
        let uuid = UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                               b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
        return uuid.uuidString.lowercased()
    }

    /// `r_hash`: lowercase hex SHA-256 of `r`.
    public static func hash(r: Data) -> String {
        SHA256.hash(data: r).map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Helpers

    static func isDecimal(_ s: String) -> Bool {
        guard !s.isEmpty, s.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return false }
        return s == "0" || !s.hasPrefix("0")
    }

    /// The bytes of lowercase hex, or nil.
    static func hexBytes(_ s: String) -> Data? {
        let chars = Array(s.utf8)
        guard chars.count % 2 == 0 else { return nil }
        var out = Data(capacity: chars.count / 2)
        var i = 0
        while i < chars.count {
            guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
            out.append(hi << 4 | lo)
            i += 2
        }
        return out
    }

    private static func nibble(_ c: UInt8) -> UInt8? {
        switch c {
        case 0x30...0x39: return c - 0x30
        case 0x61...0x66: return c - 0x61 + 10
        default: return nil
        }
    }
}
