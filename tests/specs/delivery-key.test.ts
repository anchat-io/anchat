/**
 * The device delivery key: its commitment and id, its
 * storage in three named slots, and the rotation that follows the credential.
 */
import * as SecureStore from "expo-secure-store";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  DELIVERY_KEY_RETENTION_MS,
  deliveryKeyFromSecrets,
  deliveryKeyId,
  deliveryKeysHash,
  DeliveryKeyMismatchError,
  generateDeliveryKey,
  requireDeliveryKeysMatch,
} from "@/data/crypto/v2/deliveryKey";
import {
  destroyWrapKey,
  getWrapKey,
  keychainDeliveryKeyStore,
  openDeliveryKey,
  reconcileDeliveryKeys,
  SealedSecretError,
  sealDeliveryKey,
} from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { sha256 } from "@/data/crypto/core";
import { memoryDeliveryKeyStore } from "../helpers/deliveryKeyStore";

beforeAll(() => runRngHealthCheck());

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const key = (x: number, m: number) =>
  deliveryKeyFromSecrets(1, new Uint8Array(32).fill(x), new Uint8Array(64).fill(m));

describe("the commitment", () => {
  it("is SHA-256 over its own label, the suite and both public halves; the id is its first 4 bytes", () => {
    const k = key(1, 2);
    // MUTATION: the label, the suite or a half left out — the credential would
    // commit to keys a reader cannot recompute.
    const expected = sha256(
      canonicalBytes(["anchat-delivery-keys-v1", 1, k.x25519Pub, k.mlkemPub]),
    );
    expect(deliveryKeysHash(1, k.x25519Pub, k.mlkemPub)).toEqual(expected);
    expect(k.hash).toEqual(expected);
    expect(deliveryKeyId(k.hash)).toEqual(expected.slice(0, 4));
  });

  it("refuses keys that are not the ones it names, by name", () => {
    const a = key(1, 2);
    const b = key(3, 4);
    expect(() => requireDeliveryKeysMatch(a.hash, 1, b.x25519Pub, b.mlkemPub, "test")).toThrow(
      DeliveryKeyMismatchError,
    );
    expect(() =>
      requireDeliveryKeysMatch(a.hash, 1, a.x25519Pub, a.mlkemPub, "test"),
    ).not.toThrow();
  });

  it("a new key is drawn again when its id is the one it replaces", () => {
    const old = generateDeliveryKey();
    const fresh = generateDeliveryKey(1, old);
    // MUTATION: `distinctFrom` ignored — two keys under one id.
    expect(fresh.keyId).not.toEqual(old.keyId);
    expect(fresh.x25519Secret).not.toEqual(old.x25519Secret);
  });
});

describe("the sealed slot", () => {
  const wrap = new Uint8Array(32).fill(9);

  it("opens to the pair it sealed, its publics checked against its secrets", () => {
    const k = key(5, 6);
    const opened = openDeliveryKey(sealDeliveryKey({ pair: k, atMs: T0 }, wrap), wrap);
    expect(opened.pair.hash).toEqual(k.hash);
    expect(opened.atMs).toBe(T0);
  });

  it("refuses a pair whose public halves are not its secrets'", () => {
    const k = key(5, 6);
    const other = key(7, 8);
    // MUTATION: the publics taken as stored — deposits sealed to a key nobody holds.
    const forged = sealDeliveryKey({ pair: { ...k, x25519Pub: other.x25519Pub }, atMs: T0 }, wrap);
    expect(() => openDeliveryKey(forged, wrap)).toThrow(SealedSecretError);
  });

  it("is under the account's wrap key, in three Keychain items the wrap key's destruction takes", async () => {
    const rootId = "root-delivery-test";
    const store = keychainDeliveryKeyStore(rootId, await getWrapKey(rootId));
    await store.write("delivery_key_current", { pair: key(1, 2), atMs: T0 });
    await store.write("delivery_key_pending", { pair: key(3, 4), atMs: T0 });
    expect((await store.read("delivery_key_current"))!.pair.hash).toEqual(key(1, 2).hash);
    // MUTATION: destroyWrapKey leaves the delivery items — the next wrap key
    // finds them and refuses them as tampered.
    await destroyWrapKey(rootId);
    for (const slot of ["current", "previous", "pending"]) {
      expect(await SecureStore.getItemAsync(`anchat-v2-delivery-key-${slot}-${rootId}`)).toBeNull();
    }
  });
});

describe("the rotation, keyed on the credential", () => {
  it("adopts the pending key the credential now commits to; the current one becomes previous", async () => {
    const store = memoryDeliveryKeyStore()
      .put("delivery_key_current", { pair: key(1, 2), atMs: T0 })
      .put("delivery_key_pending", { pair: key(3, 4), atMs: T0 });
    const ring = await reconcileDeliveryKeys(store, key(3, 4).hash, T0 + DAY);
    expect(ring.current.hash).toEqual(key(3, 4).hash);
    expect(ring.previous?.hash).toEqual(key(1, 2).hash);
    expect(store.peek("delivery_key_pending")).toBeNull();
    // The previous key's clock starts at the adoption.
    expect(store.peek("delivery_key_previous")!.atMs).toBe(T0 + DAY);
  });

  it("moves nothing while the credential still commits to the current key", async () => {
    const store = memoryDeliveryKeyStore()
      .put("delivery_key_current", { pair: key(1, 2), atMs: T0 })
      .put("delivery_key_pending", { pair: key(3, 4), atMs: T0 });
    // MUTATION: pending adopted whenever present — a renewal still on its way
    // (and perhaps lost) would take the key senders seal to now.
    const ring = await reconcileDeliveryKeys(store, key(1, 2).hash, T0 + DAY);
    expect(ring.current.hash).toEqual(key(1, 2).hash);
    expect(store.peek("delivery_key_pending")).not.toBeNull();
  });

  it("erases the previous key past the deposit retention, and keeps it inside it", async () => {
    const store = memoryDeliveryKeyStore()
      .put("delivery_key_current", { pair: key(3, 4), atMs: T0 })
      .put("delivery_key_previous", { pair: key(1, 2), atMs: T0 });
    expect(
      (await reconcileDeliveryKeys(store, key(3, 4).hash, T0 + DELIVERY_KEY_RETENTION_MS - 1))
        .previous,
    ).not.toBeNull();
    // MUTATION: the previous key kept for ever — two outer-seal keys for the device's life.
    expect(
      (await reconcileDeliveryKeys(store, key(3, 4).hash, T0 + DELIVERY_KEY_RETENTION_MS)).previous,
    ).toBeNull();
    expect(store.peek("delivery_key_previous")).toBeNull();
  });

  it("refuses a credential that commits to a key this device does not hold", async () => {
    const store = memoryDeliveryKeyStore().put("delivery_key_current", {
      pair: key(1, 2),
      atMs: T0,
    });
    // MUTATION: a key drawn to fill the gap — the credential still names the
    // missing one, and nobody can open what is sealed to it.
    await expect(reconcileDeliveryKeys(store, key(9, 9).hash, T0)).rejects.toThrow(
      SealedSecretError,
    );
  });
});
