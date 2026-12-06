import Foundation

/// The ring seal's self-test: case 0 of `tests/vectors/ring-seal.json`,
/// embedded below by `scripts/ring-vectors-native.mjs` (`ring-seal-native-source.test.ts` holds it equal
/// to the JSON), run at module start in a debug build. It proves on the phone what Node cannot: that
/// CryptoKit's ChaCha20-Poly1305 takes the 12-byte nonce and the separate AAD as RFC 8439 does, and that
/// this opener reads the TypeScript sealer's bytes. A failure is logged as
/// `ring.selftest_failed` with its step; it never names a key.
public enum RingSealSelfTest {
    // BEGIN ring-seal-vector (scripts/ring-vectors-native.mjs, from tests/vectors/ring-seal.json case 0; never edit by hand)
    static let vector: [String: String] = [
        "call_id": "53179d38-91f7-4714-8242-b02ceb97b3e6",
        "call_kind": "p2p",
        "caller_device_id": "dev-alice-phone",
        "caller_user_id": "alice-7f3a",
        "key_b64": "3zfFQ8sfIwHyJVhHXQndNl2zVn3kjsV4y5WVGFDYLY0=",
        "key_generation": "1",
        "key_peer": "alice-7f3a",
        "locked_uuid": "d0a7920c-3145-8f19-98ac-fbb465bf077a",
        "mailbox_id": "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90",
        "media": "VIDEO",
        "party_user_ids": "",
        "phase": "start",
        "r_b64": "AQABAgMEBQYHCAkKCxb+6O+eAQogq4hMYQhwMo/XeKdnz3Rigf0jk0wFvbLWxuHALrRrWCQeZj3yV2xH7n+h7EvVVTP+46qeV0VZIb49DMfSY4uXcoGKGbU42ZcquGJlaHpVyMVUvB6RoBvWV4A4qJvPQeNFz95zaTnFhNk52uLvPcvuAqQqnf1Zh/oXPPR/SEokPQasJconNPSfE8cvDPEcrdyqrVNHsFGhR6M2ceUtzyHQ0Og0yp7x06VsMqIIOnVkPXlPaacaOnJ50hpAKIRHwCm/OX84lUQkZwHacTOkNjJ56ffNMr3L11NQU6w861NvMXWacPFIOZIfCDFiPMAU4fwR/pnEWkJ4OcWTS3A14WQqht69cWcGcEWOr0lMCeBinyC3KHO4O4Rd7Q3vM03V2ZQQHSwFWWBHjTgVqNo4QzQF09Z2yJxLSqCsj06zvQL2hQIloAZVWs0GT/xG28tv2sVrJxZIfcMN1OmEP2HgPvlsjd5iSiqYbls/Nhu2Rj99STeApIMUtp+yLBYJfKuRHoRZS+FE0DyE+85xAjsMF2PxZto7DUeGxKBq66zmYKXk+zU6gPVL8/ZOGLqIeKbAcQiZ2JdhA7DQg5zd7w3VxVVFRIePM2RWfOfFCzEIccmrh/NRfcZstCeQDPy02beqP4nbGScFiaAAXTriK8WQpb36xHQAFVdtsnw+VmofkYgrO72IjdbyNdcKzIcpwXzo9oOWaBIyDG0VcknX5ZqcHuC/3/I0axzAoEvLpiS5fs4MklAxQgQgan/jPxKk9fmBgyn7ZXck+iUXvByhEGTlho08Nc4+BI8R1NGfEstWe1AT7DVs5Qmte+jKG8hX0PP9O1BKPl9oAhcrB7fvs4m7ebYCQyLr71Q/ag9C3ZGArET1L7r8OSR2QPrPyh3/x5gBuvsQJKj2WrKSO4N7n7W7XlMmH1I+1pSiHJyVOiQge+25zYU1xxx2BjbkSbUqa1+V3E/sU8xe2RMpSkitN9QtI7/yswnjdWx07IKf1cz7yCIGmqhNT2b8aPUX6CvVJ10fCD+0cz6w/wJV3pE=",
        "r_hash": "92800430707e0c274c90076d3e75040a1d765a791ed3e48d4f4f6b1d803e7034",
        "ring_deposit_id": "0123456789abcdef0123456789abcdef",
        "ring_id": "",
        "started_at_ms": "1763390000123",
    ]
    // END ring-seal-vector

    public enum Outcome: Equatable {
        case passed
        case failed(step: String)
    }

    /// Runs every check; the first that fails names its step.
    public static func run() -> Outcome {
        func v(_ k: String) -> String { vector[k] ?? "" }
        guard let key = Data(base64Encoded: v("key_b64")), key.count == 32,
            let r = Data(base64Encoded: v("r_b64")), r.count == RingSeal.sealedBytes
        else { return .failed(step: "decode") }
        let generation = Int(v("key_generation")) ?? -1
        // A key that is not the ring's comes first: the opener must try the next one.
        let keys = [
            RingSeal.Key(peerUserId: "not-the-caller", key: Data(repeating: 7, count: 32), generation: 0),
            RingSeal.Key(peerUserId: v("key_peer"), key: key, generation: generation),
        ]
        let opened: RingSeal.Opened
        do {
            opened = try RingSeal.open(r: r, mailboxId: v("mailbox_id"), keys: keys)
        } catch {
            return .failed(step: "open: \(error)")
        }
        let parties = v("party_user_ids")
        let expected = RingSeal.Opened(
            phase: v("phase"), callerUserId: v("caller_user_id"), callerDeviceId: v("caller_device_id"),
            callId: v("call_id"), media: v("media"), startedAtMs: Int64(v("started_at_ms")) ?? -1,
            ringDepositId: v("ring_deposit_id"), callKind: v("call_kind"), ringId: v("ring_id"),
            partyUserIds: parties.isEmpty ? [] : parties.components(separatedBy: ","))
        guard opened == expected else { return .failed(step: "fields") }

        // The other direction: CryptoKit seals the opened plaintext to the very bytes of the vector.
        guard let aad = try? RingSeal.aad(mailboxId: v("mailbox_id")) else { return .failed(step: "aad") }
        let nonce = r.subdata(in: 1..<(1 + RingSeal.nonceBytes))
        let sealed = r.subdata(in: (1 + RingSeal.nonceBytes)..<r.count)
        guard let plain = RingSeal.aeadOpen(key: key, nonce: nonce, aad: aad, sealed: sealed),
            let again = try? RingSeal.aeadSeal(key: key, nonce: nonce, aad: aad, plain: plain),
            again == sealed
        else { return .failed(step: "seal") }

        // Another mailbox's AAD does not open it.
        guard let otherAad = try? RingSeal.aad(mailboxId: String(repeating: "0", count: 32)),
            RingSeal.aeadOpen(key: key, nonce: nonce, aad: otherAad, sealed: sealed) == nil
        else { return .failed(step: "aad-binding") }

        guard RingSeal.lockedCallUUID(r: r) == v("locked_uuid") else { return .failed(step: "locked-uuid") }
        guard RingSeal.hash(r: r) == v("r_hash") else { return .failed(step: "r-hash") }
        return .passed
    }
}
