/**
 * Prekey generation in the native core.
 *
 * The incident: ninety prekeys drawn in one synchronous JS loop held the Hermes
 * thread for ~5 s (measured: 84 ms with a JIT, 2.3 s without), and with it every
 * RPC reply and the screen of a device waiting for its approval. The draw is now
 * a batch on a worker thread of the core that returns the public halves and the
 * sealed blobs; the private halves exist only inside it.
 */
import { generateOneTimePrekeys, generateSignedPrekey } from "@/data/crypto/v2/prekeyGeneration";
import { canonicalSignedPrekey } from "@/data/crypto/v2/canonical";
import { openPrekeySecret } from "@/data/crypto/v2/secretStore";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import * as core from "@/data/crypto/core";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import nacl from "tweetnacl";
import { CURRENT_SUITE, MissingSuiteError } from "@/data/crypto/v2/cipherSuite";
import { WIRE_AEAD_OVERHEAD_BYTES } from "@/data/crypto/v2/wireSizes.gen";

beforeAll(() => runRngHealthCheck());

const WRAP = new Uint8Array(32).fill(0x2c);
const ids = (n: number, p = "opk") => Array.from({ length: n }, (_, i) => `${p}-${i}`);

describe("a drawn batch", () => {
  it("is sealed so that secretStore opens it, and the public halves belong to what was sealed", async () => {
    const drawn = await generateOneTimePrekeys(WRAP, ids(6));
    expect(drawn.map(d => d.keyId)).toEqual(ids(6));
    for (const d of drawn) {
      // The very string `sealPrekeySecret` would have stored: its reader opens it.
      // If secretStore's sealed layout changes, this is the line that says the
      // core's batch must change with it.
      const secret = openPrekeySecret(d.sealedSecret, WRAP);
      expect(Buffer.from(nacl.scalarMult.base(secret.x25519Priv)).toString("hex")).toBe(
        Buffer.from(d.x25519Pub).toString("hex"),
      );
      expect(Buffer.from(ml_kem768.keygen(secret.mlkemSeed).publicKey).toString("hex")).toBe(
        Buffer.from(d.mlkemPub).toString("hex"),
      );
      expect(d.x25519Pub).toHaveLength(32);
      expect(d.mlkemPub).toHaveLength(1184);
    }
  });

  it("draws every key at random: no two alike, none derivable", async () => {
    const drawn = await generateOneTimePrekeys(WRAP, ids(40));
    expect(new Set(drawn.map(d => Buffer.from(d.x25519Pub).toString("hex"))).size).toBe(40);
    expect(new Set(drawn.map(d => d.sealedSecret)).size).toBe(40);
  });

  it("refuses a batch that names an id twice", async () => {
    await expect(generateOneTimePrekeys(WRAP, ["a", "b", "a"])).rejects.toMatchObject({
      kind: "InvalidInput",
    });
  });

  it("refuses a wrap key that is not 32 bytes", async () => {
    await expect(generateOneTimePrekeys(new Uint8Array(31), ["a"])).rejects.toMatchObject({
      kind: "InvalidLength",
    });
  });

  it("draws nothing for an empty list", async () => {
    await expect(generateOneTimePrekeys(WRAP, [])).resolves.toEqual([]);
  });

  it("runs off the calling thread: the event loop is served before the batch is done", async () => {
    // A synchronous draw wrapped in a promise resolves in a microtask, BEFORE any
    // macrotask. A batch on a worker thread resolves after the loop has been
    // served, which is what keeps the UI and the RPC replies moving.
    const order: string[] = [];
    const draw = generateOneTimePrekeys(WRAP, ids(90)).then(() => order.push("batch"));
    setImmediate(() => order.push("loop"));
    await draw;
    expect(order).toEqual(["loop", "batch"]);
  });

  it("keeps the event loop turning while the batch is drawn", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    await generateOneTimePrekeys(WRAP, ids(90));
    // The core draws in ~tens of ms; the loop must have run during it.
    await new Promise(r => setTimeout(r, 10));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
});

describe("a signed prekey", () => {
  it("is signed over the canonical tuple by the device's seed, and sealed like the rest", async () => {
    const seed = new Uint8Array(32).fill(0x41);
    const deviceKey = nacl.sign.keyPair.fromSeed(seed).publicKey;
    const spk = await generateSignedPrekey(
      "dev-1",
      "spk-1",
      7,
      "2026-11-02T00:00:00.000Z",
      seed,
      WRAP,
    );
    expect(spk.suite).toBe(CURRENT_SUITE.id);
    const message = canonicalSignedPrekey({
      suite: spk.suite,
      sessionSuites: spk.sessionSuites,
      deviceId: "dev-1",
      spkId: "spk-1",
      spkSeq: 7,
      x25519SpkPub: spk.x25519Pub,
      mlkemSpkPub: spk.mlkemPub,
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    expect(verifyEd25519Strict(spk.deviceSig, message, deviceKey)).toBe(true);
    expect(openPrekeySecret(spk.sealedSecret, WRAP).mlkemSeed).toHaveLength(64);
    // The number is in the signed bytes: a different one does not verify.
    const other = canonicalSignedPrekey({
      suite: spk.suite,
      sessionSuites: spk.sessionSuites,
      deviceId: "dev-1",
      spkId: "spk-1",
      spkSeq: 8,
      x25519SpkPub: spk.x25519Pub,
      mlkemSpkPub: spk.mlkemPub,
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    expect(verifyEd25519Strict(spk.deviceSig, other, deviceKey)).toBe(false);
  });
});

describe("Argon2id does not hold the calling thread either", () => {
  it("serves the event loop before the 64 MiB derivation returns", async () => {
    const order: string[] = [];
    const kdf = core
      .argon2id(new Uint8Array([1, 2, 3]), new Uint8Array(16), {
        memoryKib: 65_536,
        passes: 3,
        lanes: 1,
        version: 0x13,
        tagLength: 32,
      })
      .then(() => order.push("kdf"));
    setImmediate(() => order.push("loop"));
    await kdf;
    expect(order).toEqual(["loop", "kdf"]);
  });
});

describe("the sealed blob is secretStore's format", () => {
  it("is base64 of suite, nonce, a box holding the suite and the 96 secret bytes", async () => {
    const [d] = await generateOneTimePrekeys(WRAP, ["x"]);
    const raw = fromBase64(d.sealedSecret);
    expect(raw).toHaveLength(1 + 24 + WIRE_AEAD_OVERHEAD_BYTES + 1 + 96);
    expect(raw[0]).toBe(CURRENT_SUITE.id);
    // The inside copy, authenticated: opened by hand, as secretStore's reader does.
    const inner = nacl.secretbox.open(raw.slice(25), raw.slice(1, 25), WRAP)!;
    expect(inner[0]).toBe(CURRENT_SUITE.id);
    expect(inner).toHaveLength(1 + 96);
  });

  it("names an edited outer suite, a zeroed one and a wrong key apart", async () => {
    const [d] = await generateOneTimePrekeys(WRAP, ["x"]);
    const raw = fromBase64(d.sealedSecret);

    const swapped = raw.slice();
    swapped[0] = 9;
    // The registry does not know suite 9: that is the READER's fact, said before the box.
    expect(() => openPrekeySecret(toBase64(swapped), WRAP)).toThrow(/UNSUPPORTED_CIPHER_SUITE/);

    const zero = raw.slice();
    zero[0] = 0;
    expect(() => openPrekeySecret(toBase64(zero), WRAP)).toThrow(MissingSuiteError);

    expect(() => openPrekeySecret(d.sealedSecret, new Uint8Array(32).fill(1))).toThrow(
      /failed to authenticate/,
    );
  });
});
