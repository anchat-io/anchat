/**
 * The bytes of a device link: the QR, the relay keys, the slots,
 * the HELLO and its commit, the transcript and the code, the grant.
 *
 * `tests/vectors/device-link.json` holds them for fixed inputs (TS only: the
 * server never parses these bytes). Each is checked twice: through
 * `@/data/crypto/v2/deviceLink` (the module the app runs, over the Rust core),
 * and recomputed here OUTSIDE it — @noble's HKDF and SHA-256, tweetnacl's
 * secretbox, the framing written again — so a change to the module that keeps
 * itself consistent still fails. The hybrid seal's own construction is the
 * glog vectors' (`glog-crypto-vectors.test.ts`); here the grant's derandomised
 * seal is held to its bytes and to what opens it.
 *
 * Regenerated only on purpose:
 *   DEVICE_LINK_WRITE_VECTORS=1 npx jest device-link-crypto
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import nacl from "tweetnacl";

import * as core from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { sealToKey } from "@/data/crypto/core/glog";
import {
  decodeLinkHello,
  decodeLinkQr,
  DeviceLinkError,
  encodeLinkHello,
  encodeLinkQr,
  LINK_GRANT_SEAL_BYTES,
  LINK_SLOT_BYTES,
  linkCode,
  linkCodeMatches,
  linkCommit,
  linkCommitOpens,
  linkGrantPlaintext,
  linkRelayAuth,
  linkSlotKey,
  linkTranscriptHash,
  openLinkGrant,
  openLinkSlot,
  sealLinkGrant,
  sealLinkSlot,
  type LinkEphemeralKey,
  type LinkGrantContent,
  type LinkHelloFields,
  type LinkSlot,
} from "@/data/crypto/v2/deviceLink";
import {
  IntroTokenError,
  linkTokenInput,
  readIntroKeyPins,
  tokenKeyId,
} from "@/data/crypto/v2/introToken";

beforeAll(() => runRngHealthCheck());

type Row = Record<string, any>;
const VECTORS = resolve(__dirname, "../vectors/device-link.json");
const WRITE = process.env.DEVICE_LINK_WRITE_VECTORS === "1";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const utf8 = (s: string) => new TextEncoder().encode(s);
const fill = (n: number, v: number) => new Uint8Array(n).fill(v);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
/** `canonicalBytes`, written again: each field a u32be length and its bytes. */
const canon = (...fields: Array<Uint8Array | string>) =>
  concat(
    ...fields.flatMap(f => {
      const b = typeof f === "string" ? utf8(f) : f;
      const head = new Uint8Array(4);
      new DataView(head.buffer).setUint32(0, b.length);
      return [head, b];
    }),
  );

// --- the fixed inputs ------------------------------------------------------------------

const SUITE = CURRENT_SUITE.id;
const RV_ID = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const LINK_SECRET = fill(32, 0x02);
const EXPIRES_MIN = 29_400_000;
const NOW_MIN = EXPIRES_MIN - 3;
const PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const USER_ID = "11111111-1111-4111-8111-111111111111";

function identityKeys() {
  const ed = core.ed25519KeyPairFromSeed(fill(32, 0x11));
  const xSecret = fill(32, 0x12);
  return {
    ed25519Pub: ed.publicKey,
    x25519Pub: core.x25519PublicKey(xSecret),
    mlkemPub: core.mlkem768PublicKeyFromSeed(fill(64, 0x13)),
  };
}

function ephemeral(xByte = 0x14, mlkemByte = 0x15): LinkEphemeralKey {
  const x25519Secret = fill(32, xByte);
  const mlkemSeed = fill(64, mlkemByte);
  return {
    x25519Secret,
    x25519Pub: core.x25519PublicKey(x25519Secret),
    mlkemSeed,
    mlkemPub: core.mlkem768PublicKeyFromSeed(mlkemSeed),
  };
}

function helloFields(eph: LinkEphemeralKey): LinkHelloFields {
  return {
    suite: SUITE,
    deviceId: "android-00112233445566778899aabbccddeeff",
    ...identityKeys(),
    ephX25519Pub: eph.x25519Pub,
    ephMlkemPub: eph.mlkemPub,
    platform: "android",
    displayName: "Pixel 8",
  };
}

const NONCE_D = fill(32, 0x16);
const SLOT_NONCE = fill(24, 0x18);
const SEAL_SEED = fill(32, 0x23);

async function grantContent(): Promise<LinkGrantContent> {
  const seed = await core.pbkdf2HmacSha512(utf8(PHRASE), utf8("mnemonic"), 2048, 64);
  return {
    userId: USER_ID,
    accountPublicKey: deriveAccountIdentity(seed).publicKey,
    genesisHash: fill(32, 0x21),
    headVersion: 7,
    headHash: fill(32, 0x22),
    phrase: PHRASE,
  };
}

/** Compute every vector through the module. */
async function compute(): Promise<Row> {
  const qr = encodeLinkQr({
    suite: SUITE,
    rvId: RV_ID,
    linkSecret: LINK_SECRET,
    expiresMin: EXPIRES_MIN,
  });
  const qrFields = { rvId: RV_ID, linkSecret: LINK_SECRET };
  const eph = ephemeral();
  const fields = helloFields(eph);
  const commit = linkCommit(qr.body, fields, NONCE_D);
  const hello = encodeLinkHello(fields, commit);
  const transcripts: Row[] = [];
  // Three transcripts; the third the first nonce_A whose code starts with a zero.
  const nonces = [fill(32, 0x17), fill(32, 0x27)];
  for (let b = 0; b < 256; b++) {
    const n = fill(32, b);
    if (linkCode(linkTranscriptHash(qr.body, hello, n, NONCE_D)).startsWith("0")) {
      nonces.push(n);
      break;
    }
  }
  for (const nonceA of nonces) {
    const t = linkTranscriptHash(qr.body, hello, nonceA, NONCE_D);
    transcripts.push({ nonce_a: hex(nonceA), t: hex(t), code: linkCode(t) });
  }
  const t = unhex(transcripts[0].t);
  const content = await grantContent();
  const plaintext = linkGrantPlaintext(SUITE, t, content);
  const sealed = sealLinkGrant({
    suite: SUITE,
    transcriptHash: t,
    recipient: { x25519Pub: eph.x25519Pub, mlkemPub: eph.mlkemPub },
    content,
    seed: SEAL_SEED,
  });
  const hybrid = {
    form: "hybrid" as const,
    x25519Public: eph.x25519Pub,
    mlkemPublic: eph.mlkemPub,
  };
  const refusals = [
    {
      name: "another key",
      reason: "link-grant-not-mine",
      sealed: hex(
        sealLinkGrant({
          suite: SUITE,
          transcriptHash: t,
          recipient: {
            x25519Pub: ephemeral(0x31, 0x32).x25519Pub,
            mlkemPub: ephemeral(0x31, 0x32).mlkemPub,
          },
          content,
          seed: SEAL_SEED,
        }),
      ),
    },
    {
      name: "inner T of another transcript",
      reason: "link-grant-transcript-mismatch",
      sealed: hex(
        sealToKey({
          label: "anchat-link-grant-v1",
          context: t,
          recipient: hybrid,
          plaintext: linkGrantPlaintext(SUITE, unhex(transcripts[1].t), content),
          classBytes: LINK_GRANT_SEAL_BYTES,
          seed: SEAL_SEED,
        }),
      ),
    },
    {
      name: "not a grant",
      reason: "link-grant-malformed",
      sealed: hex(
        sealToKey({
          label: "anchat-link-grant-v1",
          context: t,
          recipient: hybrid,
          plaintext: canon("anchat-link-grant-v1", "nonsense"),
          classBytes: LINK_GRANT_SEAL_BYTES,
          seed: SEAL_SEED,
        }),
      ),
    },
    {
      name: "a secret kind this build does not read",
      reason: "link-grant-malformed",
      sealed: hex(
        sealToKey({
          label: "anchat-link-grant-v1",
          context: t,
          recipient: hybrid,
          plaintext: canon(
            "anchat-link-grant-v1",
            String(SUITE),
            t,
            USER_ID,
            content.accountPublicKey,
            content.genesisHash,
            "7",
            content.headHash,
            "raw-seed",
            PHRASE,
          ),
          classBytes: LINK_GRANT_SEAL_BYTES,
          seed: SEAL_SEED,
        }),
      ),
    },
    {
      name: "a phrase not in its one spelling",
      reason: "link-grant-malformed",
      sealed: hex(
        sealToKey({
          label: "anchat-link-grant-v1",
          context: t,
          recipient: hybrid,
          plaintext: canon(
            "anchat-link-grant-v1",
            String(SUITE),
            t,
            USER_ID,
            content.accountPublicKey,
            content.genesisHash,
            "7",
            content.headHash,
            "bip39-phrase",
            PHRASE.toUpperCase(),
          ),
          classBytes: LINK_GRANT_SEAL_BYTES,
          seed: SEAL_SEED,
        }),
      ),
    },
  ];
  const helloBlob = sealLinkSlot(linkSlotKey(qrFields, 1), hello, SLOT_NONCE);
  return {
    inputs: {
      suite: SUITE,
      rv_id: hex(RV_ID),
      link_secret: hex(LINK_SECRET),
      expires_min: EXPIRES_MIN,
      device_id: fields.deviceId,
      platform: fields.platform,
      display_name: fields.displayName,
      i_dev_ed25519: hex(fields.ed25519Pub),
      i_dev_x25519: hex(fields.x25519Pub),
      i_dev_mlkem: hex(fields.mlkemPub),
      eph_x25519_secret: hex(eph.x25519Secret),
      eph_x25519_pub: hex(eph.x25519Pub),
      eph_mlkem_seed: hex(eph.mlkemSeed),
      eph_mlkem_pub: hex(eph.mlkemPub),
      nonce_d: hex(NONCE_D),
      slot_nonce: hex(SLOT_NONCE),
      seal_seed: hex(SEAL_SEED),
      user_id: USER_ID,
      phrase: PHRASE,
      account_public_key: hex(content.accountPublicKey),
      genesis_hash: hex(content.genesisHash),
      head_version: content.headVersion,
      head_hash: hex(content.headHash),
    },
    qr_body: hex(qr.body),
    qr_text: qr.text,
    relay_auth: hex(linkRelayAuth(qrFields)),
    k_slot: ([1, 2, 3, 4, 5] as LinkSlot[]).map(i => hex(linkSlotKey(qrFields, i))),
    hello: hex(hello),
    commit: hex(commit),
    hello_blob_slot1: hex(helloBlob),
    transcripts,
    grant_plaintext: hex(plaintext),
    grant_sealed: hex(sealed),
    grant_refusals: refusals,
    link_token_input_202611: hex(linkTokenInput(202611, fill(32, 0x09))),
  };
}

let v: Row;
beforeAll(async () => {
  if (WRITE) {
    v = await compute();
    writeFileSync(VECTORS, `${JSON.stringify(v, null, 2)}\n`);
  } else {
    v = JSON.parse(readFileSync(VECTORS, "utf8")) as Row;
  }
});

describe("device-link.json through the module", () => {
  it("every vector is what the module computes for the fixed inputs", async () => {
    const now = await compute();
    // The grant's refusal seals depend on nothing random either: whole-file equality.
    expect(now).toEqual(v);
  });
});

describe("device-link.json recomputed outside the module", () => {
  const ikm = () => unhex(v.inputs.link_secret);
  const salt = () => unhex(v.inputs.rv_id);

  it("the QR body and its text", () => {
    const expires = new Uint8Array(4);
    new DataView(expires.buffer).setUint32(0, v.inputs.expires_min);
    const body = canon("anchat-link-qr-v1", String(v.inputs.suite), salt(), ikm(), expires);
    expect(hex(body)).toBe(v.qr_body);
    expect(v.qr_text).toBe(`ANCHATLINK1:${Buffer.from(body).toString("base64url")}`);
  });

  it("relay_auth and k_slot(1..5) are HKDF-SHA-256 of link_secret, salted by rv_id", () => {
    expect(hex(hkdf(sha256, ikm(), salt(), utf8("anchat-link-relay-auth-v1"), 32))).toBe(
      v.relay_auth,
    );
    for (let i = 1; i <= 5; i++) {
      const info = concat(utf8("anchat-link-slot-v1"), Uint8Array.of(i));
      expect(hex(hkdf(sha256, ikm(), salt(), info, 32))).toBe(v.k_slot[i - 1]);
    }
  });

  it("a slot is nonce ‖ secretbox(u32be(len) ‖ body ‖ zeros), exactly 4096 bytes", () => {
    const blob = unhex(v.hello_blob_slot1);
    expect(blob.length).toBe(4096);
    const nonce = blob.slice(0, 24);
    expect(hex(nonce)).toBe(v.inputs.slot_nonce);
    const inner = nacl.secretbox.open(blob.slice(24), nonce, unhex(v.k_slot[0]));
    expect(inner).not.toBeNull();
    const len = new DataView(inner!.buffer, inner!.byteOffset, 4).getUint32(0);
    expect(hex(inner!.slice(4, 4 + len))).toBe(v.hello);
    expect(inner!.slice(4 + len).every(b => b === 0)).toBe(true);
  });

  it("the commit covers qr_body, every HELLO field and nonce_D", () => {
    const i = v.inputs;
    const fields = [
      String(i.suite),
      i.device_id,
      unhex(i.i_dev_ed25519),
      unhex(i.i_dev_x25519),
      unhex(i.i_dev_mlkem),
      unhex(i.eph_x25519_pub),
      unhex(i.eph_mlkem_pub),
      i.platform,
      i.display_name,
    ];
    const commit = sha256(
      canon("anchat-link-commit-v1", unhex(v.qr_body), ...fields, unhex(i.nonce_d)),
    );
    expect(hex(commit)).toBe(v.commit);
    expect(hex(canon("anchat-link-hello-v1", ...fields, commit))).toBe(v.hello);
  });

  it("T covers the QR, the whole HELLO and both nonces; the code is SHA-256(label ‖ T)[0..8] mod 10^6", () => {
    for (const row of v.transcripts) {
      const t = sha256(
        canon(
          "anchat-link-transcript-v1",
          unhex(v.qr_body),
          unhex(v.hello),
          unhex(row.nonce_a),
          unhex(v.inputs.nonce_d),
        ),
      );
      expect(hex(t)).toBe(row.t);
      const h = sha256(concat(utf8("anchat-link-code-v1"), t));
      const n = new DataView(h.buffer, h.byteOffset, 8).getBigUint64(0) % 1_000_000n;
      expect(row.code).toBe(n.toString().padStart(6, "0"));
      expect(row.code).toMatch(/^[0-9]{6}$/);
    }
    // One of the three keeps its leading zero.
    expect(v.transcripts.some((r: Row) => r.code.startsWith("0"))).toBe(true);
  });

  it("the grant plaintext binds T, the account, A's chain head, the kind and the phrase", () => {
    const i = v.inputs;
    const plain = canon(
      "anchat-link-grant-v1",
      String(i.suite),
      unhex(v.transcripts[0].t),
      i.user_id,
      unhex(i.account_public_key),
      unhex(i.genesis_hash),
      String(i.head_version),
      unhex(i.head_hash),
      "bip39-phrase",
      i.phrase,
    );
    expect(hex(plain)).toBe(v.grant_plaintext);
  });

  it("the link token's input is label ‖ u32be(month) ‖ t, 56 bytes, as introvoprf.LinkTokenInput", () => {
    const x = unhex(v.link_token_input_202611);
    expect(x.length).toBe(56);
    const epoch = new Uint8Array(4);
    new DataView(epoch.buffer).setUint32(0, 202611);
    expect(hex(x)).toBe(hex(concat(utf8("anchat-link-token-v1"), epoch, fill(32, 0x09))));
  });
});

describe("the grant", () => {
  const eph = (): LinkEphemeralKey => {
    const i = v.inputs;
    return {
      x25519Secret: unhex(i.eph_x25519_secret),
      x25519Pub: unhex(i.eph_x25519_pub),
      mlkemSeed: unhex(i.eph_mlkem_seed),
      mlkemPub: unhex(i.eph_mlkem_pub),
    };
  };

  it("opens with D's ephemeral key and T, and says what A sent", () => {
    const opened = openLinkGrant({
      sealed: unhex(v.grant_sealed),
      transcriptHash: unhex(v.transcripts[0].t),
      key: eph(),
    });
    expect(opened.userId).toBe(v.inputs.user_id);
    expect(opened.phrase).toBe(v.inputs.phrase);
    expect(opened.headVersion).toBe(7);
    expect(hex(opened.headHash)).toBe(v.inputs.head_hash);
    expect(hex(opened.genesisHash)).toBe(v.inputs.genesis_hash);
    expect(unhex(v.grant_sealed).length).toBe(LINK_GRANT_SEAL_BYTES);
  });

  it.each([0, 1, 2, 3, 4])("refuses grant_refusals[%i] by its own name", i => {
    const row = v.grant_refusals[i];
    let thrown: unknown;
    try {
      openLinkGrant({
        sealed: unhex(row.sealed),
        transcriptHash: unhex(v.transcripts[0].t),
        key: eph(),
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(DeviceLinkError);
    expect((thrown as DeviceLinkError).reason).toBe(row.reason);
  });

  it("is sealed to BOTH halves: the right X25519 key with another ML-KEM key does not open it", () => {
    // MUTATION: an X25519-only seal (the harvest-now-decrypt-later case) opens here.
    const k = { ...eph(), mlkemSeed: fill(64, 0x77) };
    expect(() =>
      openLinkGrant({
        sealed: unhex(v.grant_sealed),
        transcriptHash: unhex(v.transcripts[0].t),
        key: k,
      }),
    ).toThrow(expect.objectContaining({ reason: "link-grant-not-mine" }));
  });

  it("does not open under another transcript (T is the seal's KDF context)", () => {
    expect(() =>
      openLinkGrant({
        sealed: unhex(v.grant_sealed),
        transcriptHash: unhex(v.transcripts[1].t),
        key: eph(),
      }),
    ).toThrow(expect.objectContaining({ reason: "link-grant-not-mine" }));
  });
});

describe("the code and the commit, from their own inputs", () => {
  it("covers D's identity keys, not only its ephemeral ones", () => {
    // MUTATION: a transcript over the ephemeral keys only leaves this code unchanged.
    const qr = unhex(v.qr_body);
    const eph = ephemeral();
    const fields = helloFields(eph);
    const other = { ...fields, ed25519Pub: core.ed25519KeyPairFromSeed(fill(32, 0x99)).publicKey };
    const nonceA = unhex(v.transcripts[0].nonce_a);
    const a = linkTranscriptHash(
      qr,
      encodeLinkHello(fields, linkCommit(qr, fields, NONCE_D)),
      nonceA,
      NONCE_D,
    );
    const b = linkTranscriptHash(
      qr,
      encodeLinkHello(other, linkCommit(qr, other, NONCE_D)),
      nonceA,
      NONCE_D,
    );
    expect(linkCode(a)).not.toBe(linkCode(b));
  });

  it("a commit made for another rendezvous does not open in this one", () => {
    // MUTATION: qr_body dropped from the commit — a HELLO replayed into another link opens.
    const hello = decodeLinkHello(unhex(v.hello));
    expect(linkCommitOpens(unhex(v.qr_body), hello, NONCE_D)).toBe(true);
    const otherQr = encodeLinkQr({
      suite: SUITE,
      rvId: fill(16, 0x44),
      linkSecret: LINK_SECRET,
      expiresMin: EXPIRES_MIN,
    });
    expect(linkCommitOpens(otherQr.body, hello, NONCE_D)).toBe(false);
    expect(linkCommitOpens(unhex(v.qr_body), hello, fill(32, 0x55))).toBe(false);
  });

  it("a typed code matches only as its six digits", () => {
    const t = unhex(v.transcripts[2].t);
    expect(linkCodeMatches(v.transcripts[2].code, t)).toBe(true);
    expect(linkCodeMatches(String(Number(v.transcripts[2].code)), t)).toBe(false);
    expect(linkCodeMatches(` ${v.transcripts[2].code}`, t)).toBe(false);
  });
});

describe("reading a QR", () => {
  const friendLike = (s: string) => s.includes("://friend?");
  const read = (text: string, nowMin = NOW_MIN) => {
    try {
      decodeLinkQr(text, nowMin, friendLike);
      return "ok";
    } catch (e) {
      return (e as DeviceLinkError).reason;
    }
  };

  it("reads its own code", () => {
    const qr = decodeLinkQr(v.qr_text, NOW_MIN, friendLike);
    expect(hex(qr.body)).toBe(v.qr_body);
    expect(qr.expiresMin).toBe(EXPIRES_MIN);
  });

  it("names each refusal", () => {
    expect(read("anchat://friend?u=x")).toBe("link-qr-wrong-kind");
    expect(read("https://example.com")).toBe("link-qr-unreadable");
    expect(read(v.qr_text.replace("ANCHATLINK1:", "ANCHATLINK2:"))).toBe("link-qr-unsupported");
    expect(read(`${v.qr_text}A`)).toBe("link-qr-unreadable");
    expect(read(v.qr_text, EXPIRES_MIN + 1)).toBe("link-qr-expired");
    expect(read(v.qr_text, EXPIRES_MIN)).toBe("ok");
    const v2 = encodeLinkQrWithLabel("anchat-link-qr-v2");
    expect(read(v2)).toBe("link-qr-unsupported");
    const badSuite = `ANCHATLINK1:${Buffer.from(
      canon("anchat-link-qr-v1", "99", RV_ID, LINK_SECRET, new Uint8Array(4).fill(0xff)),
    ).toString("base64url")}`;
    expect(read(badSuite)).toBe("link-qr-unsupported");
  });

  function encodeLinkQrWithLabel(label: string): string {
    const expires = new Uint8Array(4);
    new DataView(expires.buffer).setUint32(0, EXPIRES_MIN);
    return `ANCHATLINK1:${Buffer.from(canon(label, String(SUITE), RV_ID, LINK_SECRET, expires)).toString("base64url")}`;
  }
});

describe("slots", () => {
  it("a blob opens only under its own slot's key", () => {
    const qr = { rvId: RV_ID, linkSecret: LINK_SECRET };
    const blob = sealLinkSlot(linkSlotKey(qr, 2), utf8("hello"));
    expect(blob.length).toBe(LINK_SLOT_BYTES);
    expect(openLinkSlot(linkSlotKey(qr, 2), blob)).toEqual(utf8("hello"));
    expect(openLinkSlot(linkSlotKey(qr, 3), blob)).toBeNull();
    expect(openLinkSlot(linkSlotKey(qr, 2), blob.slice(0, 4095))).toBeNull();
  });
});

describe("the link token's pin", () => {
  it("a pin file may name the link root beside the others; a link answer is held to it", () => {
    const pk = core.x25519PublicKey(fill(32, 0x61)); // any 32 bytes stand for a root here
    const pins = readIntroKeyPins({
      "devnet/other-ns": {
        link: { key_id: tokenKeyId(pk), public_key: Buffer.from(pk).toString("base64") },
      },
    });
    expect(pins.get("devnet/other-ns")?.link?.keyId).toBe(tokenKeyId(pk));
    expect(() => readIntroKeyPins({ "devnet/other-ns": { links: {} } })).toThrow(IntroTokenError);
  });
});
