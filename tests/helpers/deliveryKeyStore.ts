/**
 * A device's delivery keys held in memory, as the Keychain-backed store
 * holds them (`keychainDeliveryKeyStore`): the three slots, each written
 * through the production seal and opened through it again, so a spec that
 * passes on this store passes on the bytes a device keeps.
 */
import {
  openDeliveryKey,
  sealDeliveryKey,
  type DeliveryKeySlot,
  type DeliveryKeyStore,
  type StoredDeliveryKey,
} from "@/data/crypto/v2/secretStore";

export interface MemoryDeliveryKeyStore extends DeliveryKeyStore {
  /** What each slot holds now, opened. */
  peek(slot: DeliveryKeySlot): StoredDeliveryKey | null;
  /** Put a key in a slot now, for a fixture built synchronously. */
  put(slot: DeliveryKeySlot, key: StoredDeliveryKey): MemoryDeliveryKeyStore;
}

export function memoryDeliveryKeyStore(
  wrapKey: Uint8Array = new Uint8Array(32).fill(0x77),
): MemoryDeliveryKeyStore {
  const sealed = new Map<DeliveryKeySlot, string>();
  const store: MemoryDeliveryKeyStore = {
    async read(slot) {
      const s = sealed.get(slot);
      return s ? openDeliveryKey(s, wrapKey) : null;
    },
    async write(slot, key) {
      sealed.set(slot, sealDeliveryKey(key, wrapKey));
    },
    async erase(slot) {
      sealed.delete(slot);
    },
    peek(slot) {
      const s = sealed.get(slot);
      return s ? openDeliveryKey(s, wrapKey) : null;
    },
    put(slot, key) {
      sealed.set(slot, sealDeliveryKey(key, wrapKey));
      return store;
    },
  };
  return store;
}
