/**
 * The iPhone notification extension: the device's PEEK KEY and the bytes it signs.
 *
 *   - it is minted on the device, once, sealed under the account's wrap key in its own Keychain
 *     item, taken with the wrap key on a destroy, and never derived from anything else;
 *   - two callers at the first serve (the register's public half, the share's seed) get ONE key;
 *   - the signed bytes are the server's `CanonicalMailboxPeek`, held to the shared vector
 *     `tests/vectors/mailbox-peek.json` (Go checks it in `mailboxpeek_vectors_test.go`, the
 *     extension's Swift in `tests/harness/ios-nse-peek`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as SecureStore from "expo-secure-store";

import { ed25519PublicKey, ed25519VerifyStrict } from "@/data/crypto/core";
import { canonicalMailboxPeek, signMailboxPeek } from "@/data/crypto/v2/mailboxPeek";
import {
  destroyWrapKey,
  getWrapKey,
  keychainPeekKeyStore,
  SealedSecretError,
} from "@/data/crypto/v2/secretStore";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { PeekKeeper } from "@/infrastructure/delivery/peekKeeper";

beforeAll(() => runRngHealthCheck());

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

interface PeekVector {
  name: string;
  seed_hex: string;
  peek_pub_b64: string;
  mailbox_id: string;
  after_seq: number;
  at_min: number;
  signed_bytes_hex: string;
  sig_b64: string;
}
const vectors = (
  JSON.parse(readFileSync(join(__dirname, "..", "vectors", "mailbox-peek.json"), "utf8")) as {
    cases: PeekVector[];
  }
).cases;

describe("the signed bytes: one vector for Go, TS and Swift", () => {
  it.each(vectors.map(v => [v.name, v] as const))("%s", (_name, v) => {
    // MUTATION: the label, a field's order or an integer framed as binary — the extension's
    // signature stops verifying on the server.
    expect(hex(canonicalMailboxPeek(v.mailbox_id, v.after_seq, v.at_min))).toBe(v.signed_bytes_hex);
    expect(toBase64(ed25519PublicKey(unhex(v.seed_hex)))).toBe(v.peek_pub_b64);
    const mine = signMailboxPeek(unhex(v.seed_hex), v.mailbox_id, v.after_seq, v.at_min);
    // Ed25519 is deterministic here: the Go reference signature is this signature.
    expect(toBase64(mine)).toBe(v.sig_b64);
    expect(
      ed25519VerifyStrict(
        mine,
        canonicalMailboxPeek(v.mailbox_id, v.after_seq, v.at_min),
        ed25519PublicKey(unhex(v.seed_hex)),
      ),
    ).toBe(true);
  });
});

describe("the peek key store", () => {
  it("is sealed under the wrap key, in an item of its own, and the wrap key's destruction takes it", async () => {
    const rootId = "root-peek-test";
    const store = keychainPeekKeyStore(rootId, await getWrapKey(rootId));
    expect(await store.read()).toBeNull();
    const seed = new Uint8Array(32).fill(9);
    await store.write(seed);
    expect(await store.read()).toEqual(seed);
    const sealed = await SecureStore.getItemAsync(`anchat-v2-peek-key-${rootId}`);
    expect(sealed).not.toBeNull();
    // Never the seed in the clear.
    expect(Buffer.from(sealed as string, "base64").includes(Buffer.from(seed))).toBe(false);
    // MUTATION: destroyWrapKey leaves the item — the next wrap key finds it and refuses it as tampered.
    await destroyWrapKey(rootId);
    expect(await SecureStore.getItemAsync(`anchat-v2-peek-key-${rootId}`)).toBeNull();
  });

  it("refuses a seed that is not 32 bytes, and an item that does not open (never read as 'none')", async () => {
    const rootId = "root-peek-test-2";
    const store = keychainPeekKeyStore(rootId, await getWrapKey(rootId));
    await expect(store.write(new Uint8Array(31))).rejects.toThrow(SealedSecretError);
    await SecureStore.setItemAsync(`anchat-v2-peek-key-${rootId}`, "AAAA");
    await expect(store.read()).rejects.toThrow();
  });
});

describe("PeekKeeper: minted once, shared", () => {
  function memoryStore() {
    let seed: Uint8Array | null = null;
    const writes: Uint8Array[] = [];
    return {
      writes,
      read: async () => seed,
      write: async (s: Uint8Array) => {
        // The two callers meet in the middle of the write.
        await new Promise(r => setImmediate(r));
        seed = s;
        writes.push(s);
      },
      erase: async () => void (seed = null),
    };
  }

  it("two callers at once get the same key, drawn once", async () => {
    const store = memoryStore();
    const keeper = new PeekKeeper(store);
    // MUTATION: no shared promise — the register sends one public key and the share carries another seed.
    const [a, b] = await Promise.all([keeper.ensure(), keeper.ensure()]);
    expect(store.writes).toHaveLength(1);
    expect(a.seed).toEqual(b.seed);
    expect(a.publicKeyB64).toBe(toBase64(ed25519PublicKey(a.seed)));
    expect(a.seed).toHaveLength(32);
  });

  it("a later keeper reads the stored key; it does not draw another", async () => {
    const store = memoryStore();
    const first = await new PeekKeeper(store).ensure();
    const second = await new PeekKeeper(store).ensure();
    expect(second.seed).toEqual(first.seed);
    expect(store.writes).toHaveLength(1);
  });

  it("a failed read is thrown, and the next call tries again", async () => {
    let fail = true;
    const keeper = new PeekKeeper({
      read: async () => {
        if (fail) throw new Error("keychain refused");
        return new Uint8Array(32).fill(1);
      },
      write: async () => undefined,
      erase: async () => undefined,
    });
    await expect(keeper.ensure()).rejects.toThrow("keychain refused");
    fail = false;
    await expect(keeper.ensure()).resolves.toMatchObject({ seed: new Uint8Array(32).fill(1) });
  });
});
