import DeviceCheck
import ExpoModulesCore
import LocalAuthentication
import Security
import UIKit

/**
 * AnchatDeviceKeyModule — the device key a gateway session is bound to
 * (Orama device-bound sessions).
 *
 * One P-256 key per account, generated in the Secure Enclave and never
 * leaving it: the gateway names the device by the key's thumbprint, and a
 * session bound to it refreshes only with the key's signature, so a refresh
 * token copied off the phone is worthless. The key signs without Face ID —
 * the session refreshes in the background — and only after the first unlock
 * since boot, on this device only (never in a backup).
 *
 * There is no software fallback: a phone with no Secure Enclave (the iOS
 * Simulator) has no device key, and says so.
 */
public final class AnchatDeviceKeyModule: Module {
    public func definition() -> ModuleDefinition {
        Name("AnchatDeviceKey")

        // The key under `alias`, created when there is none: its public point
        // as JWK coordinates, and where it is held.
        AsyncFunction("ensureKey") { (alias: String) -> [String: String] in
            let key = try Self.existing(alias) ?? Self.create(alias)
            return try Self.describe(key)
        }

        // The key under `alias`, or nil: never creates one.
        AsyncFunction("findKey") { (alias: String) -> [String: String]? in
            guard let key = try Self.existing(alias) else { return nil }
            return try Self.describe(key)
        }

        // An ECDSA P-256 / SHA-256 signature over the UTF-8 bytes of
        // `message`, ASN.1 DER, as base64url.
        AsyncFunction("sign") { (alias: String, message: String) -> String in
            guard let key = try Self.existing(alias) else {
                throw DeviceKeyError("DEVICE_KEY_MISSING", "no device key under this alias")
            }
            var error: Unmanaged<CFError>?
            guard let signature = SecKeyCreateSignature(
                key, .ecdsaSignatureMessageX962SHA256, Data(message.utf8) as CFData, &error
            ) as Data? else {
                throw DeviceKeyError("DEVICE_KEY_SIGN_FAILED", Self.describe(error))
            }
            return Self.base64url(signature)
        }

        // Every alias this module holds a key under: for the launch sweep of
        // keys whose account is no longer on the device.
        AsyncFunction("listKeys") { () -> [String] in
            var item: CFTypeRef?
            let status = SecItemCopyMatching([
                kSecClass as String: kSecClassKey,
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
                kSecMatchLimit as String: kSecMatchLimitAll,
                kSecReturnAttributes as String: true,
            ] as CFDictionary, &item)
            switch status {
            case errSecSuccess:
                let rows = item as? [[String: Any]] ?? []
                let prefix = "io.anchat.devicekey."
                return rows.compactMap { row in
                    guard let tag = row[kSecAttrApplicationTag as String] as? Data,
                          let name = String(data: tag, encoding: .utf8),
                          name.hasPrefix(prefix) else { return nil }
                    return String(name.dropFirst(prefix.count))
                }
            case errSecItemNotFound:
                return []
            default:
                throw DeviceKeyError("DEVICE_KEY_READ_FAILED", "SecItemCopyMatching: \(status)")
            }
        }

        // App Attest (Orama device attestation): a new App Attest key,
        // attested by Apple over `binding` — SHA-256(challenge ‖ device_id), 32
        // bytes, base64 — as the clientDataHash. Answers the key id (as
        // DCAppAttestService gives it, standard base64) and the attestation
        // object (standard base64). The key stays in the Secure Enclave for the
        // assertions that later prove the install again.
        AsyncFunction("appAttestKey") { (binding: String, promise: Promise) in
            guard let hash = Self.binding(binding) else {
                promise.reject(DeviceKeyError("ATTEST_BINDING_INVALID", "the binding is not 32 bytes of base64"))
                return
            }
            let service = DCAppAttestService.shared
            guard service.isSupported else {
                promise.reject(DeviceKeyError("ATTEST_UNSUPPORTED", "App Attest is not available on this device"))
                return
            }
            service.generateKey { keyId, error in
                guard let keyId, error == nil else {
                    promise.reject(Self.attestError(error, "generateKey"))
                    return
                }
                service.attestKey(keyId, clientDataHash: hash) { attestation, error in
                    guard let attestation, error == nil else {
                        promise.reject(Self.attestError(error, "attestKey"))
                        return
                    }
                    promise.resolve(["keyId": keyId, "attestation": attestation.base64EncodedString()])
                }
            }
        }

        // An App Attest assertion by the key `keyId` over `binding` (base64,
        // 32 bytes), standard base64: what a refresh carries to prove the
        // install again.
        AsyncFunction("appAttestAssert") { (keyId: String, binding: String, promise: Promise) in
            guard let hash = Self.binding(binding) else {
                promise.reject(DeviceKeyError("ATTEST_BINDING_INVALID", "the binding is not 32 bytes of base64"))
                return
            }
            DCAppAttestService.shared.generateAssertion(keyId, clientDataHash: hash) { assertion, error in
                guard let assertion, error == nil else {
                    promise.reject(Self.attestError(error, "generateAssertion"))
                    return
                }
                promise.resolve(assertion.base64EncodedString())
            }
        }

        // Removes the key under `alias`. Removing one that is not there is not
        // an error: the outcome is the same.
        AsyncFunction("deleteKey") { (alias: String) in
            let status = SecItemDelete(Self.query(alias) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw DeviceKeyError("DEVICE_KEY_DELETE_FAILED", "SecItemDelete: \(status)")
            }
        }

        // ── The App Lock PIN's key (appLock/pinHardware.ts) ──────────────────
        //
        // A second kind of key, apart from the device key: its own tag prefix,
        // so `listKeys` (and the launch sweep that deletes every device key of
        // an account no longer here) never sees one. One P-256 key per PIN, in
        // the Secure Enclave, usable only while the phone is unlocked, on this
        // device only, with no Face ID: the PIN is the gate. The enclave has no
        // HMAC, so the PIN's check is its ECDH, which is deterministic: the app
        // hands it the point s·G derived from the PIN's Argon2id key, and the
        // shared X coordinate is the input of the tag. A copied PIN record is
        // therefore of no use without this phone's enclave.

        // A new key under `alias`, replacing any there. The simulator has no
        // Secure Enclave: refused by name, never made in software.
        AsyncFunction("createPinKey") { (alias: String) -> String in
            #if targetEnvironment(simulator)
            throw DeviceKeyError("PIN_HARDWARE_UNAVAILABLE", "the iOS Simulator has no Secure Enclave")
            #else
            let status = SecItemDelete(Self.pinQuery(alias) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw DeviceKeyError("PIN_KEY_DELETE_FAILED", "SecItemDelete: \(status)")
            }
            var acError: Unmanaged<CFError>?
            guard let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, &acError
            ) else {
                throw DeviceKeyError("PIN_KEY_CREATE_FAILED", Self.describe(acError))
            }
            let attributes: [String: Any] = [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits as String: 256,
                kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
                kSecPrivateKeyAttrs as String: [
                    kSecAttrIsPermanent as String: true,
                    kSecAttrApplicationTag as String: Self.pinTag(alias),
                    kSecAttrAccessControl as String: access,
                ],
            ]
            var error: Unmanaged<CFError>?
            guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
                let cfError = error?.takeRetainedValue()
                // A phone whose enclave cannot make the key is not one to put
                // in software instead; any other failure is said as itself.
                if let cfError, CFErrorGetCode(cfError) == Int(errSecUnimplemented) {
                    throw DeviceKeyError("PIN_HARDWARE_UNAVAILABLE", "the Secure Enclave cannot make this key")
                }
                throw DeviceKeyError(
                    "PIN_KEY_CREATE_FAILED",
                    cfError.map { ($0 as Error).localizedDescription } ?? "unknown error"
                )
            }
            guard SecKeyIsAlgorithmSupported(key, .keyExchange, .ecdhKeyExchangeStandard) else {
                _ = SecItemDelete(Self.pinQuery(alias) as CFDictionary)
                throw DeviceKeyError("PIN_HARDWARE_UNAVAILABLE", "the Secure Enclave key does not do ECDH")
            }
            return "secure_enclave"
            #endif
        }

        // ECDH of the key under `alias` with `point` (base64 of a SEC1
        // uncompressed P-256 point, 65 bytes): the shared X coordinate, 32
        // bytes, standard base64.
        AsyncFunction("pinKeyAgree") { (alias: String, point: String) -> String in
            guard let raw = Data(base64Encoded: point), raw.count == 65, raw.first == 0x04 else {
                throw DeviceKeyError("PIN_POINT_INVALID", "the point is not 65 bytes of SEC1 uncompressed P-256")
            }
            guard let key = try Self.existingPin(alias) else {
                throw DeviceKeyError("PIN_KEY_MISSING", "no PIN key under this alias")
            }
            var error: Unmanaged<CFError>?
            guard let peer = SecKeyCreateWithData(raw as CFData, [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeyClass as String: kSecAttrKeyClassPublic,
                kSecAttrKeySizeInBits as String: 256,
            ] as CFDictionary, &error) else {
                throw DeviceKeyError("PIN_POINT_INVALID", Self.describe(error))
            }
            guard let shared = SecKeyCopyKeyExchangeResult(
                key, .ecdhKeyExchangeStandard, peer, [:] as CFDictionary, &error
            ) as Data? else {
                throw DeviceKeyError("PIN_KEY_AGREE_FAILED", Self.describe(error))
            }
            guard shared.count == 32 else {
                throw DeviceKeyError("PIN_KEY_AGREE_FAILED", "the shared secret is \(shared.count) bytes, not 32")
            }
            return shared.base64EncodedString()
        }

        // Removes the PIN key under `alias`; one that is not there is already removed.
        AsyncFunction("deletePinKey") { (alias: String) in
            let status = SecItemDelete(Self.pinQuery(alias) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw DeviceKeyError("PIN_KEY_DELETE_FAILED", "SecItemDelete: \(status)")
            }
        }

        // Every alias a PIN key is held under: for the teardown of an account's
        // PIN keys, including one a set that was interrupted left behind.
        AsyncFunction("listPinKeys") { () -> [String] in
            var item: CFTypeRef?
            let status = SecItemCopyMatching([
                kSecClass as String: kSecClassKey,
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
                kSecMatchLimit as String: kSecMatchLimitAll,
                kSecReturnAttributes as String: true,
            ] as CFDictionary, &item)
            switch status {
            case errSecSuccess:
                let rows = item as? [[String: Any]] ?? []
                return rows.compactMap { row in
                    guard let tag = row[kSecAttrApplicationTag as String] as? Data,
                          let name = String(data: tag, encoding: .utf8),
                          name.hasPrefix(Self.pinTagPrefix) else { return nil }
                    return String(name.dropFirst(Self.pinTagPrefix.count))
                }
            case errSecItemNotFound:
                return []
            default:
                throw DeviceKeyError("PIN_KEY_READ_FAILED", "SecItemCopyMatching: \(status)")
            }
        }

        // ── The history key ────────────────
        //
        // 32 bytes per account root that seal what the phone keeps of its
        // history (`historyVault.ts`). A generic-password item in the app's
        // own keychain group (the first of its keychain-access-groups, never
        // the notification extension's shared one), readable only while the
        // phone is unlocked, on this device only: the Data Protection class A
        // key that guards it leaves memory shortly after the phone locks.
        // Read while locked is HISTORY_LOCKED, never "absent".

        // The key arrives as bytes (a Uint8Array), never as a string of it.
        AsyncFunction("historyKeyStore") { (id: String, data: Data) in
            try Self.requireHistoryId(id)
            guard data.count == 32 else {
                throw DeviceKeyError("HISTORY_KEY_INVALID", "the history key is not 32 bytes")
            }
            var add = Self.historyQuery(id)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let status = SecItemAdd(add as CFDictionary, nil)
            switch status {
            case errSecSuccess: return
            case errSecDuplicateItem:
                throw DeviceKeyError("HISTORY_KEY_EXISTS", "a history key is already stored under this id")
            case errSecInteractionNotAllowed:
                throw DeviceKeyError("HISTORY_LOCKED", "the device is locked")
            default:
                throw DeviceKeyError("HISTORY_KEY_UNAVAILABLE", "SecItemAdd: \(status)")
            }
        }

        // The key as bytes (a Uint8Array in JS, never a string of it), or nil when none is
        // stored under `id`.
        AsyncFunction("historyKeyRead") { (id: String) -> Data? in
            try Self.requireHistoryId(id)
            var q = Self.historyQuery(id)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var item: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &item)
            switch status {
            case errSecSuccess:
                guard let data = item as? Data, data.count == 32 else {
                    throw DeviceKeyError("HISTORY_KEY_UNAVAILABLE", "the stored history key is not 32 bytes")
                }
                return data
            case errSecItemNotFound:
                return nil
            case errSecInteractionNotAllowed:
                throw DeviceKeyError("HISTORY_LOCKED", "the device is locked")
            default:
                throw DeviceKeyError("HISTORY_KEY_UNAVAILABLE", "SecItemCopyMatching: \(status)")
            }
        }

        // Whether the key under `id` is readable now, its bytes kept here: true, or a refusal as
        // `historyKeyRead`. With none stored under `id`, the device answers: the class-A key
        // is there exactly while protected data is available (no lag on iOS). The keychain is
        // asked off the main thread; only that one property is read on it.
        AsyncFunction("historyKeyProbe") { (id: String) -> Bool in
            try Self.requireHistoryId(id)
            var q = Self.historyQuery(id)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var item: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &item)
            item = nil
            switch status {
            case errSecSuccess:
                return true
            case errSecItemNotFound:
                let available = Thread.isMainThread
                    ? UIApplication.shared.isProtectedDataAvailable
                    : DispatchQueue.main.sync { UIApplication.shared.isProtectedDataAvailable }
                guard available else {
                    throw DeviceKeyError("HISTORY_LOCKED", "the device is locked")
                }
                return true
            case errSecInteractionNotAllowed:
                throw DeviceKeyError("HISTORY_LOCKED", "the device is locked")
            default:
                throw DeviceKeyError("HISTORY_KEY_UNAVAILABLE", "SecItemCopyMatching: \(status)")
            }
        }

        // There is no probe key on iOS (`historyKeyProbe` asks protected data): nothing to remove.
        AsyncFunction("deleteUnlockProbeKey") { () in }

        // Removes the key; one that is not there is already removed. Works
        // while the phone is locked (an erase can land then).
        AsyncFunction("historyKeyDelete") { (id: String) in
            try Self.requireHistoryId(id)
            let status = SecItemDelete(Self.historyQuery(id) as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else {
                throw DeviceKeyError("HISTORY_KEY_DELETE_FAILED", "SecItemDelete: \(status)")
            }
        }

        // Where the history key is held: the keychain's class-A item on iOS.
        AsyncFunction("historyKeyLevel") { (_: String) -> String in
            "keychain_when_unlocked"
        }

        // Whether the phone is locked now (protected data unavailable).
        AsyncFunction("isDeviceLocked") { () -> Bool in
            !UIApplication.shared.isProtectedDataAvailable
        }.runOnQueue(.main)

        // Whether the phone has a passcode at all: without one it never locks
        // in the Data Protection sense and the history key is always readable.
        AsyncFunction("isDeviceSecure") { () -> Bool in
            LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        }

        Events("deviceLocked", "deviceUnlocked")

        // Both events share one pair of observers: either name starts them.
        OnStartObserving("deviceLocked") {
            self.startLockObservers()
        }
        OnStartObserving("deviceUnlocked") {
            self.startLockObservers()
        }
        OnStopObserving("deviceLocked") {
            self.stopLockObservers()
        }
        OnStopObserving("deviceUnlocked") {
            self.stopLockObservers()
        }
        // A reload tears the module down without OnStopObserving.
        OnDestroy {
            self.stopLockObservers()
        }
    }

    private var lockObservers: [NSObjectProtocol] = []

    private func startLockObservers() {
        guard lockObservers.isEmpty else { return }
        let center = NotificationCenter.default
        lockObservers.append(center.addObserver(
            forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
            object: nil, queue: .main
        ) { [weak self] _ in
            self?.sendEvent("deviceLocked", [:])
        })
        lockObservers.append(center.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification,
            object: nil, queue: .main
        ) { [weak self] _ in
            self?.sendEvent("deviceUnlocked", [:])
        })
    }

    private func stopLockObservers() {
        for observer in lockObservers { NotificationCenter.default.removeObserver(observer) }
        lockObservers.removeAll()
    }

    private static func requireHistoryId(_ id: String) throws {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
        guard !id.isEmpty, id.count <= 64, id.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            throw DeviceKeyError("HISTORY_KEY_INVALID", "the history key id is not [A-Za-z0-9_-]{1,64}")
        }
    }

    private static func historyQuery(_ id: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "io.anchat.history",
            kSecAttrAccount as String: id,
        ]
    }

    private static let pinTagPrefix = "io.anchat.pinkey."

    private static func pinTag(_ alias: String) -> Data { Data("\(pinTagPrefix)\(alias)".utf8) }

    private static func pinQuery(_ alias: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: Self.pinTag(alias),
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
        ]
    }

    private static func existingPin(_ alias: String) throws -> SecKey? {
        var query = pinQuery(alias)
        query[kSecReturnRef as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        switch status {
        case errSecSuccess:
            // swiftlint:disable:next force_cast
            return (item as! SecKey)
        case errSecItemNotFound:
            return nil
        default:
            throw DeviceKeyError("PIN_KEY_READ_FAILED", "SecItemCopyMatching: \(status)")
        }
    }

    private static func tag(_ alias: String) -> Data { Data("io.anchat.devicekey.\(alias)".utf8) }

    private static func query(_ alias: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: tag(alias),
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
        ]
    }

    private static func existing(_ alias: String) throws -> SecKey? {
        var query = query(alias)
        query[kSecReturnRef as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        switch status {
        case errSecSuccess:
            // swiftlint:disable:next force_cast
            return (item as! SecKey)
        case errSecItemNotFound:
            return nil
        default:
            throw DeviceKeyError("DEVICE_KEY_READ_FAILED", "SecItemCopyMatching: \(status)")
        }
    }

    private static func create(_ alias: String) throws -> SecKey {
        var acError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &acError
        ) else {
            throw DeviceKeyError("DEVICE_KEY_UNAVAILABLE", describe(acError))
        }
        let attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: tag(alias),
                kSecAttrAccessControl as String: access,
            ],
        ]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
            throw DeviceKeyError("DEVICE_KEY_UNAVAILABLE", describe(error))
        }
        return key
    }

    /// The public point as JWK `x` / `y` (base64url, 32 bytes each), and
    /// where the private key is held.
    private static func describe(_ key: SecKey) throws -> [String: String] {
        guard let pub = SecKeyCopyPublicKey(key) else {
            throw DeviceKeyError("DEVICE_KEY_READ_FAILED", "no public key")
        }
        var error: Unmanaged<CFError>?
        guard let point = SecKeyCopyExternalRepresentation(pub, &error) as Data? else {
            throw DeviceKeyError("DEVICE_KEY_READ_FAILED", describe(error))
        }
        // X9.63 uncompressed: 0x04 ‖ X (32) ‖ Y (32).
        guard point.count == 65, point.first == 0x04 else {
            throw DeviceKeyError("DEVICE_KEY_READ_FAILED", "unexpected public key encoding (\(point.count) bytes)")
        }
        return [
            "x": base64url(point.subdata(in: 1 ..< 33)),
            "y": base64url(point.subdata(in: 33 ..< 65)),
            "holder": "secure_enclave",
        ]
    }

    private static func binding(_ base64: String) -> Data? {
        guard let data = Data(base64Encoded: base64), data.count == 32 else { return nil }
        return data
    }

    /// App Attest's failures by what the app does next: a server Apple could
    /// not reach is asked again later (ATTEST_UNAVAILABLE); a key the service
    /// no longer has (a restore onto another phone, a reset) is replaced by a
    /// new one (ATTEST_KEY_INVALID); every other one is final for this key
    /// (ATTEST_FAILED).
    private static func attestError(_ error: Error?, _ step: String) -> Exception {
        if let dc = error as? DCError, dc.code == .serverUnavailable {
            return DeviceKeyError("ATTEST_UNAVAILABLE", "\(step): Apple's attestation service is unavailable")
        }
        if let dc = error as? DCError, dc.code == .invalidKey {
            return DeviceKeyError("ATTEST_KEY_INVALID", "\(step): the App Attest key is not valid on this device")
        }
        return DeviceKeyError("ATTEST_FAILED", "\(step): \(error?.localizedDescription ?? "no result")")
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func describe(_ error: Unmanaged<CFError>?) -> String {
        guard let error else { return "unknown error" }
        return (error.takeRetainedValue() as Error).localizedDescription
    }
}

/// A refusal with a code the TS side branches on.
func DeviceKeyError(_ code: String, _ message: String) -> Exception {
    Exception(name: "DeviceKeyError", description: message, code: code)
}
