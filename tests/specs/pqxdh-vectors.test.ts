/**
 * The PQXDH handshake as bytes,
 * pinned in `tests/vectors/pqxdh.json`.
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_PQXDH_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/pqxdh-vectors -w 1
 *
 * THE FILE: `{ version, cases: Case[] }`. The generator is the TS code the app
 * runs (`initiateHandshake`, `respondToHandshake`, `sealConfirmation`), with its
 * randomness drawn from `helpers/vectorRng.ts` and written down in `draws`.
 * Every key is a fixed input; every byte string is lower-case hex.
 *
 * A case holds:
 *   name, domain ("msg" | "call"), suite (the suite byte), spk_id, opk_id
 *   (null when the responder had no one-time prekey).
 *   inputs      the keys, none of them random:
 *     initiator_identity / initiator_ephemeral      { secret, pub }  X25519
 *     responder_identity / responder_spk / responder_opk   { secret, pub }  X25519
 *                                                  (responder_opk is null without one)
 *     responder_spk_mlkem / responder_opk_mlkem    { seed, pub }  ML-KEM-768,
 *                                                  `seed` the 64-byte seed the app keeps
 *   draws       the randomness the run consumed, in order: the ML-KEM
 *               encapsulation `m` (32 bytes) for the signed prekey, then the
 *               one-time prekey if any, then the 24-byte nonce of the sealed
 *               key confirmation.
 *   expect      what the run produced:
 *     dh1..dh4 (dh4 null without OPK)             the X25519 legs
 *     ss_spk, ss_opk (null without OPK)           the ML-KEM shared secrets
 *     ct_spk, ct_opk (null without OPK)           the ML-KEM ciphertexts
 *     omission_flags                              the transcript's one byte
 *     transcript_hash                             SHA-256 of the transcript
 *     ikm, info                                   the HKDF input and info: the
 *                                                 LP-framed legs, absent ones as 32 zeros,
 *                                                 and label ∥ transcript_hash
 *     root_key                                    RK0 = HKDF-SHA256(ikm, 32 zeros, info)
 *     confirmation                                HMAC(HKDF(RK0, "anchat-kc-v2"), transcript)
 *     confirmation_seal_key, sealed_confirmation  the key it travels under, and nonce ∥ box
 *     header_key_i2r, header_key_r2i              the first pair of header keys
 *     offer                                       the header data: suite, ids,
 *                                                 initiator identity and ephemeral public keys,
 *                                                 the ciphertexts
 *
 * The reader recomputes `expect` twice: once through the app's functions
 * (initiator AND responder must reach the same root and confirmation), and once
 * from the fixed inputs with the primitives alone, following the written
 * derivation (`independent`). A case also refuses a changed byte: the same run with one
 * input edited must NOT give the pinned root.
 */
import fs from "node:fs";
import path from "node:path";

import {
  confirmationSealKey,
  initiateHandshake,
  keyConfirmation,
  openConfirmation,
  respondToHandshake,
  sealConfirmation,
  type InitiatorKeys,
  type ResponderBundleKeys,
  type ResponderKeys,
} from "@/data/crypto/v2/pqxdh";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  hkdfSha256,
  mlkem768EncapsulateDerand,
  sha256,
  x25519PublicKey,
  x25519SharedSecret,
} from "@/data/crypto/core";
import { vectorRng, type Draw } from "../helpers/vectorRng";

jest.mock("@/data/crypto/core", () => require("../helpers/vectorRng").vectorCore());

const FILE = path.join(__dirname, "..", "vectors", "pqxdh.json");

const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const enc = new TextEncoder();
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of p) {
    out.set(x, at);
    at += x.length;
  }
  return out;
};

interface XKey {
  secret: string;
  pub: string;
}
interface MKey {
  seed: string;
  pub: string;
}
interface Case {
  name: string;
  domain: "msg" | "call";
  suite: number;
  spk_id: string;
  opk_id: string | null;
  inputs: {
    initiator_identity: XKey;
    initiator_ephemeral: XKey;
    responder_identity: XKey;
    responder_spk: XKey;
    responder_opk: XKey | null;
    responder_spk_mlkem: MKey;
    responder_opk_mlkem: MKey | null;
  };
  draws: Draw[];
  expect: Record<string, unknown>;
}

const xkey = (b: number): XKey => {
  const secret = fill(32, b);
  return { secret: hex(secret), pub: hex(x25519PublicKey(secret)) };
};
const mkey = (b: number): MKey => {
  const seed = fill(64, b);
  return { seed: hex(seed), pub: hex(MlKem.keygenFromSeed(seed).publicKey) };
};

function inputsFor(withOpk: boolean, base: number): Case["inputs"] {
  return {
    initiator_identity: xkey(base + 1),
    initiator_ephemeral: xkey(base + 2),
    responder_identity: xkey(base + 3),
    responder_spk: xkey(base + 4),
    responder_opk: withOpk ? xkey(base + 5) : null,
    responder_spk_mlkem: mkey(base + 6),
    responder_opk_mlkem: withOpk ? mkey(base + 7) : null,
  };
}

const skeleton = (): Array<Omit<Case, "draws" | "expect">> => [
  {
    name: "message handshake with a one-time prekey",
    domain: "msg",
    suite: CURRENT_SUITE.id,
    spk_id: "spk-1",
    opk_id: "opk-1",
    inputs: inputsFor(true, 0x10),
  },
  {
    name: "message handshake, one-time prekey pool empty (omission_flags 0b11)",
    domain: "msg",
    suite: CURRENT_SUITE.id,
    spk_id: "spk-2",
    opk_id: null,
    inputs: inputsFor(false, 0x20),
  },
  {
    name: "call handshake with a one-time prekey (the call domain label)",
    domain: "call",
    suite: CURRENT_SUITE.id,
    spk_id: "spk-3",
    opk_id: "opk-3",
    inputs: inputsFor(true, 0x30),
  },
];

/** The real functions, run on a case's inputs. */
function run(c: Pick<Case, "domain" | "suite" | "spk_id" | "opk_id" | "inputs">) {
  const i = c.inputs;
  const initiator: InitiatorKeys = {
    identitySecret: unhex(i.initiator_identity.secret),
    identityPub: unhex(i.initiator_identity.pub),
    ephemeralSecret: unhex(i.initiator_ephemeral.secret),
    ephemeralPub: unhex(i.initiator_ephemeral.pub),
  };
  // Suite 1 (version 2): no sets in the transcript; both sides accept suite 1.
  const bundle: ResponderBundleKeys = {
    sessionSuites: 0b01,
    identityPub: unhex(i.responder_identity.pub),
    spkId: c.spk_id,
    signedPrekeyPub: unhex(i.responder_spk.pub),
    signedPrekeyMlkemPub: unhex(i.responder_spk_mlkem.pub),
    oneTimePrekey:
      i.responder_opk && i.responder_opk_mlkem && c.opk_id
        ? {
            opkId: c.opk_id,
            x25519Pub: unhex(i.responder_opk.pub),
            mlkemPub: unhex(i.responder_opk_mlkem.pub),
          }
        : undefined,
  };
  const responder: ResponderKeys = {
    identitySecret: unhex(i.responder_identity.secret),
    identityPub: unhex(i.responder_identity.pub),
    signedPrekeySecret: unhex(i.responder_spk.secret),
    signedPrekeyPub: unhex(i.responder_spk.pub),
    signedPrekeyMlkemSecret: MlKem.keygenFromSeed(unhex(i.responder_spk_mlkem.seed)).secretKey,
    signedPrekeyMlkemPub: unhex(i.responder_spk_mlkem.pub),
    oneTimePrekey:
      i.responder_opk && i.responder_opk_mlkem
        ? {
            x25519Secret: unhex(i.responder_opk.secret),
            x25519Pub: unhex(i.responder_opk.pub),
            mlkemSecret: MlKem.keygenFromSeed(unhex(i.responder_opk_mlkem.seed)).secretKey,
            mlkemPub: unhex(i.responder_opk_mlkem.pub),
          }
        : undefined,
  };

  const init = initiateHandshake(bundle, initiator, c.domain, {
    suite: c.suite,
    initiatorSuites: 0b01,
  });
  const resp = respondToHandshake(init.offer, responder, c.domain, {
    accepted: 0b01,
    floor: 1,
    responderSuites: 0b01,
  });
  const sealKey = confirmationSealKey(init.rootKey);
  const sealed = sealConfirmation(resp.confirmation, sealKey);
  return { init, resp, sealKey, sealed };
}

/**
 * The derivation followed from the text, with the primitives alone: no function of
 * `pqxdh.ts` below the inputs. `draws` supplies the two encapsulation `m` values.
 */
function independent(
  c: Pick<Case, "domain" | "suite" | "inputs">,
  draws: ReadonlyArray<Draw>,
): Record<string, string | null> {
  const i = c.inputs;
  const label = c.domain === "msg" ? "anchat-pqxdh-msg-v3" : "anchat-pqxdh-call-v3";
  const lp = (x: Uint8Array) => cat(new Uint8Array([x.length >>> 8, x.length & 0xff]), x);
  const dh = (s: XKey, p: XKey) => x25519SharedSecret(unhex(s.secret), unhex(p.pub));
  const ms = draws.filter(d => d.kind === "mlkem_m");
  const spk = mlkem768EncapsulateDerand(unhex(i.responder_spk_mlkem.pub), unhex(ms[0].hex));
  const opk =
    i.responder_opk_mlkem && ms[1]
      ? mlkem768EncapsulateDerand(unhex(i.responder_opk_mlkem.pub), unhex(ms[1].hex))
      : null;
  const dh1 = dh(i.initiator_ephemeral, i.responder_spk);
  const dh2 = dh(i.initiator_identity, i.responder_spk);
  const dh3 = dh(i.initiator_ephemeral, i.responder_identity);
  const dh4 = i.responder_opk ? dh(i.initiator_ephemeral, i.responder_opk) : null;

  const omission = (i.responder_opk ? 0 : 1) | (i.responder_opk_mlkem ? 0 : 2);
  const transcript = sha256(
    cat(
      enc.encode(label),
      new Uint8Array([c.suite]),
      unhex(i.initiator_identity.pub),
      unhex(i.responder_identity.pub),
      unhex(i.initiator_ephemeral.pub),
      unhex(i.responder_spk.pub),
      unhex(i.responder_spk_mlkem.pub),
      i.responder_opk ? unhex(i.responder_opk.pub) : new Uint8Array(32),
      i.responder_opk_mlkem ? unhex(i.responder_opk_mlkem.pub) : new Uint8Array(1184),
      spk.cipherText,
      opk ? opk.cipherText : new Uint8Array(1088),
      new Uint8Array([omission]),
    ),
  );
  const ikm = cat(
    lp(dh1),
    lp(dh2),
    lp(dh3),
    lp(dh4 ?? new Uint8Array(32)),
    lp(spk.sharedSecret),
    lp(opk ? opk.sharedSecret : new Uint8Array(32)),
  );
  const info = cat(enc.encode(label), transcript);
  const root = hkdfSha256(ikm, new Uint8Array(32), info, 32);
  return {
    dh1: hex(dh1),
    dh2: hex(dh2),
    dh3: hex(dh3),
    dh4: dh4 ? hex(dh4) : null,
    ss_spk: hex(spk.sharedSecret),
    ss_opk: opk ? hex(opk.sharedSecret) : null,
    ct_spk: hex(spk.cipherText),
    ct_opk: opk ? hex(opk.cipherText) : null,
    omission_flags: hex(new Uint8Array([omission])),
    transcript_hash: hex(transcript),
    ikm: hex(ikm),
    info: hex(info),
    root_key: hex(root),
  };
}

function build(): { version: number; cases: Case[] } {
  const cases = skeleton().map((s, index) => {
    vectorRng.generate(`pqxdh|${index}`);
    const r = run(s);
    const draws = vectorRng.end();
    const ind = independent(s, draws);
    const offer = r.init.offer;
    const hk = initialHeaderKeys(r.init.rootKey);
    const expect = {
      ...ind,
      confirmation: hex(r.resp.confirmation),
      confirmation_seal_key: hex(r.sealKey),
      sealed_confirmation: hex(r.sealed),
      header_key_i2r: hex(hk.initiatorToResponder),
      header_key_r2i: hex(hk.responderToInitiator),
      offer: {
        suite: offer.suite,
        spk_id: offer.spkId,
        opk_id: offer.opkId ?? null,
        initiator_identity_pub: hex(offer.initiatorIdentityPub),
        ephemeral_pub: hex(offer.ephemeralPub),
        signed_prekey_ciphertext: hex(offer.signedPrekeyCiphertext),
        one_time_prekey_ciphertext: offer.oneTimePrekeyCiphertext
          ? hex(offer.oneTimePrekeyCiphertext)
          : null,
      },
    };
    return { ...s, draws, expect };
  });
  return { version: 1, cases };
}

if (process.env.WRITE_PQXDH_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: { version: number; cases: Case[] } = JSON.parse(fs.readFileSync(FILE, "utf8"));

describe("PQXDH vectors", () => {
  it("cover both domains, with and without a one-time prekey", () => {
    expect(vectors.cases.map(c => [c.domain, c.opk_id === null])).toEqual([
      ["msg", false],
      ["msg", true],
      ["call", false],
    ]);
    expect(vectors.cases.map(c => c.expect.omission_flags)).toEqual(["00", "03", "00"]);
  });

  it.each(vectors.cases)("the app's functions give the pinned bytes: $name", c => {
    vectorRng.replay(c.draws);
    const r = run(c);
    vectorRng.end();
    const e = c.expect as Record<string, any>;

    // Initiator and responder, two routes to one root.
    expect(hex(r.init.rootKey)).toBe(e.root_key);
    expect(hex(r.resp.rootKey)).toBe(e.root_key);
    expect(hex(r.init.transcript)).toBe(e.transcript_hash);
    expect(hex(r.resp.transcript)).toBe(e.transcript_hash);
    expect(hex(r.init.expectedConfirmation)).toBe(e.confirmation);
    expect(hex(r.resp.confirmation)).toBe(e.confirmation);
    expect(hex(r.sealKey)).toBe(e.confirmation_seal_key);
    expect(hex(r.sealed)).toBe(e.sealed_confirmation);
    expect(openConfirmation(unhex(e.sealed_confirmation), r.sealKey)).toEqual(
      keyConfirmation(r.init.rootKey, r.init.transcript),
    );

    const hk = initialHeaderKeys(r.init.rootKey);
    expect(hex(hk.initiatorToResponder)).toBe(e.header_key_i2r);
    expect(hex(hk.responderToInitiator)).toBe(e.header_key_r2i);

    const o = r.init.offer;
    expect({
      suite: o.suite,
      spk_id: o.spkId,
      opk_id: o.opkId ?? null,
      initiator_identity_pub: hex(o.initiatorIdentityPub),
      ephemeral_pub: hex(o.ephemeralPub),
      signed_prekey_ciphertext: hex(o.signedPrekeyCiphertext),
      one_time_prekey_ciphertext: o.oneTimePrekeyCiphertext ? hex(o.oneTimePrekeyCiphertext) : null,
    }).toEqual(e.offer);
  });

  it.each(vectors.cases)("the written derivation from the primitives gives them too: $name", c => {
    const e = c.expect as Record<string, unknown>;
    const ind = independent(c, c.draws);
    for (const [k, v] of Object.entries(ind)) expect(e[k]).toBe(v);
  });

  it("refuses a changed byte: one edited input gives another root", () => {
    // MUTATION: a pinned byte (or one input byte) moved — the root no longer matches.
    const c = JSON.parse(JSON.stringify(vectors.cases[0])) as Case;
    c.inputs.initiator_ephemeral.secret = hex(fill(32, 0x99));
    c.inputs.initiator_ephemeral.pub = hex(x25519PublicKey(fill(32, 0x99)));
    vectorRng.replay(c.draws);
    const r = run(c);
    vectorRng.end();
    expect(hex(r.init.rootKey)).not.toBe(vectors.cases[0].expect.root_key);

    const flipped = unhex(vectors.cases[0].expect.root_key as string);
    flipped[0] ^= 1;
    expect(hex(flipped)).not.toBe(hex(run0Root()));
  });
});

function run0Root(): Uint8Array {
  const c = vectors.cases[0];
  vectorRng.replay(c.draws);
  const r = run(c);
  vectorRng.end();
  return r.init.rootKey;
}
