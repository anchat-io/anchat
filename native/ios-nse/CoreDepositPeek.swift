import Foundation

/// The ONE place the extension touches the Rust core's generated Swift binding:
/// `depositPeek`, `DeliveryRingKey` and `DepositPeek`, UniFFI's camel-casing of
/// `deposit_peek`, `DeliveryRingKey { key_id, x25519_secret, mlkem_seed }` and
/// `DepositPeek { kind, tell, sender_user_id, sender_device_id, group_id }` (native/crypto-core/src/deposit.rs).
/// If the core's shape moves, this file is the only one that changes (and `PeekShare.RingKey`
/// when the key material does).
///
/// It opens the OUTER layer only: the device's delivery keys, the box. It steps no ratchet and
/// writes nothing. A refusal is thrown (`DepositPeekError`) and the caller skips and counts the
/// deposit.
enum CoreDepositPeek {
    static func peek(
        deposit: Data, mailboxId: String, ring: [PeekShare.RingKey]
    ) throws -> DepositTeller.Peeked {
        let keys = ring.map {
            DeliveryRingKey(keyId: $0.keyId, x25519Secret: $0.x25519Secret, mlkemSeed: $0.mlkemSeed)
        }
        let outer = try depositPeek(deposit: deposit, mailboxId: mailboxId, ring: keys)
        // `groupId` is the group a GROUP deposit's payload names in the clear (empty for every other
        // kind): an UNTRUSTED hint like the tell and the sender, read with no group key.
        return DepositTeller.Peeked(tell: outer.tell, senderUserId: outer.senderUserId, groupId: outer.groupId)
    }
}
