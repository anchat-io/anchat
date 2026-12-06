/**
 * Cryptography — real libraries, real key material.
 *
 * These run the actual `tweetnacl`, `@noble/post-quantum` and `@scure/bip39`
 * implementations. Nothing is stubbed: a stubbed cipher makes every assertion
 * below meaningless, since what is being checked IS the cipher round-tripping.
 * The ESM-only packages are transformed instead (see jest.config.cjs).
 *
 * WHY THIS LAYER MATTERS MOST. Everything else in the suite protects data
 * movement; this protects whether the data can be read at all. `hybridEncrypt`
 * / `hybridDecrypt` are the outer seal of every v2 first message: if
 * they stop agreeing, no new session can ever be opened — there is no
 * server-side repair, because the server never holds the plaintext.
 *
 * SCOPE. Only the modules that load: HybridKem, MlKem, MnemonicManager.
 * KeyStore / SeedStorage / aesGcm need native modules (expo-secure-store,
 * react-native, expo-crypto). That is stated here so the gap is visible rather
 * than assumed covered.
 */
import nacl from "tweetnacl";
import { MlKem, MLKEM_SEED_BYTES, MLKEM_CIPHERTEXT_BYTES } from "@/data/crypto/pqc/MlKem";
import { hybridEncrypt, hybridDecrypt } from "@/data/crypto/hybrid/HybridKem";
import { MnemonicManager } from "@/data/crypto/mnemonic/MnemonicManager";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

/** A member: X25519 pair for the classical half, ML-KEM pair for the PQ half. */
function makeMember(seedByte: number) {
  const x = nacl.box.keyPair();
  const mlkem = MlKem.keygenFromSeed(new Uint8Array(MLKEM_SEED_BYTES).fill(seedByte));
  return {
    sender: { x25519SecretKey: x.secretKey, x25519PublicKey: x.publicKey },
    recipientSecret: { x25519SecretKey: x.secretKey, mlkemSecretKey: mlkem.secretKey },
    recipientPublic: { x25519PublicKey: x.publicKey, mlkemPublicKey: mlkem.publicKey },
  };
}

describe("ML-KEM-768", () => {
  it("round-trips a shared secret", () => {
    const kp = MlKem.keygenFromSeed(new Uint8Array(MLKEM_SEED_BYTES).fill(7));

    const { cipherText, sharedSecret } = MlKem.encapsulate(kp.publicKey);

    expect(MlKem.decapsulate(cipherText, kp.secretKey)).toEqual(sharedSecret);
    expect(cipherText).toHaveLength(MLKEM_CIPHERTEXT_BYTES);
  });

  it("derives the same key pair from the same seed", () => {
    const seed = new Uint8Array(MLKEM_SEED_BYTES).fill(3);

    const a = MlKem.keygenFromSeed(seed);
    const b = MlKem.keygenFromSeed(seed);

    // Deterministic derivation is what lets a device rebuild its PQ identity
    // from the mnemonic alone. If it drifted, a restored account would be
    // unable to open anything wrapped for its previous key.
    expect(a.publicKey).toEqual(b.publicKey);
    expect(a.secretKey).toEqual(b.secretKey);
  });

  it("derives DIFFERENT key pairs from different seeds", () => {
    const a = MlKem.keygenFromSeed(new Uint8Array(MLKEM_SEED_BYTES).fill(1));
    const b = MlKem.keygenFromSeed(new Uint8Array(MLKEM_SEED_BYTES).fill(2));

    // The control for the test above: without it, a keygen that ignored its
    // seed entirely would pass "same seed, same key".
    expect(a.publicKey).not.toEqual(b.publicKey);
  });
});

describe("hybrid encrypt/decrypt", () => {
  it("round-trips a message", () => {
    const alice = makeMember(1);
    const bob = makeMember(2);
    const plaintext = new TextEncoder().encode("hello");

    const sealed = hybridEncrypt(plaintext, alice.sender, bob.recipientPublic, CURRENT_SUITE.id);

    expect(hybridDecrypt(sealed, bob.recipientSecret, CURRENT_SUITE.id)).toEqual(plaintext);
  });

  it("returns null for a recipient it was not addressed to", () => {
    const alice = makeMember(1);
    const bob = makeMember(2);
    const eve = makeMember(3);

    const sealed = hybridEncrypt(
      new TextEncoder().encode("secret"),
      alice.sender,
      bob.recipientPublic,
      CURRENT_SUITE.id,
    );

    // Null, not a throw and not garbage: the Poly1305 tag fails and
    // `nacl.secretbox.open` reports it. A cipher that returned plaintext-shaped
    // bytes here would be catastrophic and silent.
    expect(hybridDecrypt(sealed, eve.recipientSecret, CURRENT_SUITE.id)).toBeNull();
  });

  it("is hybrid — the ML-KEM half is load-bearing", () => {
    const alice = makeMember(1);
    const bob = makeMember(2);
    const mallory = makeMember(9);
    const sealed = hybridEncrypt(
      new TextEncoder().encode("secret"),
      alice.sender,
      bob.recipientPublic,
      CURRENT_SUITE.id,
    );

    // Bob's X25519 key, someone else's ML-KEM key. If the AEAD key were derived
    // from X25519 alone — the classical half — this would still open, and the
    // post-quantum guarantee would be decorative.
    const halfBob = {
      x25519SecretKey: bob.recipientSecret.x25519SecretKey,
      mlkemSecretKey: mallory.recipientSecret.mlkemSecretKey,
    };
    expect(hybridDecrypt(sealed, halfBob, CURRENT_SUITE.id)).toBeNull();
  });

  it("is hybrid — the X25519 half is load-bearing too", () => {
    const alice = makeMember(1);
    const bob = makeMember(2);
    const mallory = makeMember(9);
    const sealed = hybridEncrypt(
      new TextEncoder().encode("secret"),
      alice.sender,
      bob.recipientPublic,
      CURRENT_SUITE.id,
    );

    // The mirror: Bob's ML-KEM key with someone else's X25519 key. Both halves
    // feed the HKDF, so neither alone is sufficient.
    const halfBob = {
      x25519SecretKey: mallory.recipientSecret.x25519SecretKey,
      mlkemSecretKey: bob.recipientSecret.mlkemSecretKey,
    };
    expect(hybridDecrypt(sealed, halfBob, CURRENT_SUITE.id)).toBeNull();
  });

  it("produces a different envelope every time", () => {
    const alice = makeMember(1);
    const bob = makeMember(2);
    const plaintext = new TextEncoder().encode("same message");

    const a = hybridEncrypt(plaintext, alice.sender, bob.recipientPublic, CURRENT_SUITE.id);
    const b = hybridEncrypt(plaintext, alice.sender, bob.recipientPublic, CURRENT_SUITE.id);

    // Fresh nonce and fresh ML-KEM encapsulation per call. Identical output for
    // identical input would leak that two shares carry the same group key.
    expect(a.nonce).not.toEqual(b.nonce);
    expect(a.ciphertext).not.toEqual(b.ciphertext);
    expect(a.mlkemCiphertext).not.toEqual(b.mlkemCiphertext);
  });
});

describe("mnemonic", () => {
  it("generates a valid 12-word mnemonic", () => {
    const m = MnemonicManager.generateMnemonic(12);

    expect(m.split(" ")).toHaveLength(12);
    expect(MnemonicManager.validateMnemonic(m)).toBe(true);
  });

  it("generates a valid 24-word mnemonic", () => {
    const m = MnemonicManager.generateMnemonic(24);

    expect(m.split(" ")).toHaveLength(24);
    expect(MnemonicManager.validateMnemonic(m)).toBe(true);
  });

  it("rejects a mnemonic with a bad checksum", () => {
    // Twelve valid words in an order whose checksum does not hold. Accepting
    // this would let a user "restore" onto an account that never existed and
    // silently start a new identity.
    expect(MnemonicManager.validateMnemonic("abandon ".repeat(11) + "abandon")).toBe(false);
  });

  it("rejects a word that is not in the list", () => {
    expect(MnemonicManager.validateMnemonic("notaword ".repeat(11) + "abandon")).toBe(false);
  });

  it("derives the same seed from the same mnemonic", async () => {
    const m = MnemonicManager.generateMnemonic(12);

    // The entire account — wallet, identity, every derived key — hangs off this
    // being stable. If it drifted between versions, restore would produce a
    // different person.
    expect(await MnemonicManager.mnemonicToSeed(m)).toEqual(
      await MnemonicManager.mnemonicToSeed(m),
    );
  });

  it("derives a different seed with a passphrase", async () => {
    const m = MnemonicManager.generateMnemonic(12);

    expect(await MnemonicManager.mnemonicToSeed(m, "pass")).not.toEqual(
      await MnemonicManager.mnemonicToSeed(m),
    );
  });

  it("normalises whitespace and case before validating", () => {
    const m = MnemonicManager.generateMnemonic(12);

    // Users paste from notes apps and password managers. A restore must not
    // fail on a stray double space or a capitalised first word.
    expect(
      MnemonicManager.validateMnemonic(MnemonicManager.normalizeMnemonic(`  ${m.toUpperCase()}  `)),
    ).toBe(true);
  });
});
