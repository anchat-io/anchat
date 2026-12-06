/**
 * V7: the suite-2 PQXDH handshake as bytes, pinned in `tests/vectors/suite2-pqxdh.json`.
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_SUITE2_PQXDH_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/suite2-pqxdh-vectors -w 1
 *
 * THE FILE: `{ version, cases, s9, edited_in_flight, refusals }`.
 *
 * `cases` have the shape of `pqxdh.json`'s (see `pqxdh-vectors.test.ts`), with
 *   initiator_suites, responder_suites   the two advertisements (`u16` bitmaps):
 *                                       the initiator's accepted set and the set in
 *                                       the responder's prekey the handshake names
 *   expect.suite_part                    the bytes right after the domain label:
 *                                       suite ∥ u16be(initiator) ∥ u16be(responder)
 *   expect.offer.initiator_suites        the set the header carries
 *   expect.header                        the header on the wire (`pqxdhWire` 3)
 * and every case is run under suite 2, the suite both sets' highest common bit
 * names. The generator is the TS code the app runs (`initiateHandshake`,
 * `respondToHandshake`, `encodeHandshakeOffer`); the reader recomputes every value
 * from the fixed inputs with the primitives alone (`independent`), as
 * `native/crypto-core/tests/pqxdh_vectors.rs` does a second time.
 *
 * `s9`: the first case's inputs and draws run under suite 1 (the
 * version-2 transcript, no sets). The initial header keys and the session id share
 * suite 1's labels; only the transcript separates the suites, so a suite-2 `RK₀`
 * must differ from the suite-1 root of the same secrets — asserted literally.
 *
 * `edited_in_flight`: one set changed on its way (the initiator's in the header, or
 * the responder's as the initiator was served it) — the side that read the edited
 * set derives another root, `root_key` here.
 *
 * `refusals`: the responder's three checks (`judgeHandshakeSuite`), each by name.
 */
import fs from "node:fs";
import path from "node:path";

import {
  confirmationSealKey,
  HandshakeSuiteRefusedError,
  initiateHandshake,
  judgeHandshakeSuite,
  respondToHandshake,
  sealConfirmation,
  type HandshakeOffer,
  type InitiatorKeys,
  type ResponderBundleKeys,
  type ResponderKeys,
} from "@/data/crypto/v2/pqxdh";
import { encodeHandshakeOffer, parseHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import { initialHeaderKeys } from "@/data/crypto/v2/ratchetHeader";
import { sessionIdFrom } from "@/data/crypto/v2/ratchetSession";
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

const FILE = path.join(__dirname, "..", "vectors", "suite2-pqxdh.json");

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
const u16 = (n: number) => new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);

interface XKey {
  secret: string;
  pub: string;
}
interface MKey {
  seed: string;
  pub: string;
}
interface Inputs {
  initiator_identity: XKey;
  initiator_ephemeral: XKey;
  responder_identity: XKey;
  responder_spk: XKey;
  responder_opk: XKey | null;
  responder_spk_mlkem: MKey;
  responder_opk_mlkem: MKey | null;
}
interface Case {
  name: string;
  domain: "msg" | "call";
  suite: number;
  initiator_suites: number;
  responder_suites: number;
  spk_id: string;
  opk_id: string | null;
  inputs: Inputs;
  draws: Draw[];
  expect: Record<string, any>;
}
interface Keys {
  transcript_hash: string;
  root_key: string;
  header_key_i2r: string;
  header_key_r2i: string;
  session_id: string;
}
interface Edited {
  name: string;
  edit: "initiator_suites" | "responder_suites";
  value: number;
  /** The root of the side that read the edited set. */
  root_key: string;
}
interface Refusal {
  name: string;
  offer_suite: number;
  /** The set the offer carries; null for a suite-1 (version 2) offer. */
  initiator_suites: number | null;
  accepted: number;
  floor: number;
  responder_suites: number;
  reason: "suite-not-accepted" | "suite-not-highest" | "suite-below-floor";
}
interface File {
  version: number;
  cases: Case[];
  s9: { name: string; case: string; suite1: Keys; suite2: Keys };
  edited_in_flight: Edited[];
  refusals: Refusal[];
}

const xkey = (b: number): XKey => {
  const secret = fill(32, b);
  return { secret: hex(secret), pub: hex(x25519PublicKey(secret)) };
};
const mkey = (b: number): MKey => {
  const seed = fill(64, b);
  return { seed: hex(seed), pub: hex(MlKem.keygenFromSeed(seed).publicKey) };
};
function inputsFor(withOpk: boolean, base: number): Inputs {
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

type Skeleton = Omit<Case, "draws" | "expect">;
const skeleton = (): Skeleton[] => [
  {
    name: "suite 2, message handshake with a one-time prekey, both sides {1, 2}",
    domain: "msg",
    suite: 2,
    initiator_suites: 0b11,
    responder_suites: 0b11,
    spk_id: "spk-1",
    opk_id: "opk-1",
    inputs: inputsFor(true, 0x50),
  },
  {
    name: "suite 2, message handshake, pool empty, initiator {2} and responder {1, 2}",
    domain: "msg",
    suite: 2,
    initiator_suites: 0b10,
    responder_suites: 0b11,
    spk_id: "spk-2",
    opk_id: null,
    inputs: inputsFor(false, 0x60),
  },
  {
    name: "suite 2, call handshake with a one-time prekey, initiator {1, 2} and responder {2}",
    domain: "call",
    suite: 2,
    initiator_suites: 0b11,
    responder_suites: 0b10,
    spk_id: "spk-3",
    opk_id: "opk-3",
    inputs: inputsFor(true, 0x70),
  },
];

interface Party {
  initiator: InitiatorKeys;
  bundle: ResponderBundleKeys;
  responder: ResponderKeys;
}

function parties(c: Pick<Case, "spk_id" | "opk_id" | "inputs">, served: number): Party {
  const i = c.inputs;
  return {
    initiator: {
      identitySecret: unhex(i.initiator_identity.secret),
      identityPub: unhex(i.initiator_identity.pub),
      ephemeralSecret: unhex(i.initiator_ephemeral.secret),
      ephemeralPub: unhex(i.initiator_ephemeral.pub),
    },
    bundle: {
      sessionSuites: served,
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
    },
    responder: {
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
    },
  };
}

/** The real functions on a case: both sides, the confirmation's seal, the header. */
function run(c: Skeleton) {
  const p = parties(c, c.responder_suites);
  const init = initiateHandshake(p.bundle, p.initiator, c.domain, {
    suite: c.suite,
    initiatorSuites: c.initiator_suites,
  });
  const header = encodeHandshakeOffer(init.offer);
  const resp = respondToHandshake(parseHandshakeOffer(header), p.responder, c.domain, {
    accepted: c.responder_suites,
    floor: 1,
    responderSuites: c.responder_suites,
  });
  const sealKey = confirmationSealKey(init.rootKey);
  const sealed = sealConfirmation(resp.confirmation, sealKey);
  return { init, resp, header, sealKey, sealed };
}

/** The same secrets under suite 1: version 2, no sets. */
function runSuite1(c: Skeleton) {
  const p = parties(c, 0b01);
  return initiateHandshake(p.bundle, p.initiator, c.domain, { suite: 1, initiatorSuites: 0b01 });
}

/**
 * The derivation with both suites' sets, from the text, with the primitives alone: no
 * function of `pqxdh.ts` below the inputs.
 */
function independent(
  c: Pick<Case, "domain" | "suite" | "initiator_suites" | "responder_suites" | "inputs">,
  draws: ReadonlyArray<Draw>,
): Record<string, string | null> {
  const i = c.inputs;
  const label = c.domain === "msg" ? "anchat-pqxdh-msg-v3" : "anchat-pqxdh-call-v3";
  const lp = (x: Uint8Array) => cat(new Uint8Array([x.length >>> 8, x.length & 0xff]), x);
  const dh = (s: XKey, pk: XKey) => x25519SharedSecret(unhex(s.secret), unhex(pk.pub));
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
  // Domain ∥ suite ∥ initiator_suites ∥ responder_suites ∥ IK_i ∥ …
  const suitePart = cat(
    new Uint8Array([c.suite]),
    u16(c.initiator_suites),
    u16(c.responder_suites),
  );
  const transcript = sha256(
    cat(
      enc.encode(label),
      suitePart,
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
    suite_part: hex(suitePart),
    transcript_hash: hex(transcript),
    ikm: hex(ikm),
    info: hex(info),
    root_key: hex(hkdfSha256(ikm, new Uint8Array(32), info, 32)),
  };
}

function keysOf(rootKey: Uint8Array, transcript: Uint8Array): Keys {
  const hk = initialHeaderKeys(rootKey);
  return {
    transcript_hash: hex(transcript),
    root_key: hex(rootKey),
    header_key_i2r: hex(hk.initiatorToResponder),
    header_key_r2i: hex(hk.responderToInitiator),
    session_id: sessionIdFrom(rootKey),
  };
}

function offerJson(o: HandshakeOffer) {
  return {
    suite: o.suite,
    initiator_suites: o.initiatorSuites ?? null,
    spk_id: o.spkId,
    opk_id: o.opkId ?? null,
    initiator_identity_pub: hex(o.initiatorIdentityPub),
    ephemeral_pub: hex(o.ephemeralPub),
    signed_prekey_ciphertext: hex(o.signedPrekeyCiphertext),
    one_time_prekey_ciphertext: o.oneTimePrekeyCiphertext ? hex(o.oneTimePrekeyCiphertext) : null,
  };
}

/** The responder's root for the first case's offer with its set edited. */
function editedInitiatorSet(c: Case, value: number): Uint8Array {
  const p = parties(c, c.responder_suites);
  vectorRng.replay(c.draws.filter(d => d.kind === "mlkem_m"));
  const init = initiateHandshake(p.bundle, p.initiator, c.domain, {
    suite: c.suite,
    initiatorSuites: c.initiator_suites,
  });
  vectorRng.end();
  return respondToHandshake({ ...init.offer, initiatorSuites: value }, p.responder, c.domain, {
    accepted: c.responder_suites,
    floor: 1,
    responderSuites: c.responder_suites,
  }).rootKey;
}

/** The initiator's root when it was served the responder's set edited to `value`. */
function editedResponderSet(c: Case, value: number): Uint8Array {
  const p = parties(c, value);
  vectorRng.replay(c.draws.filter(d => d.kind === "mlkem_m"));
  const init = initiateHandshake(p.bundle, p.initiator, c.domain, {
    suite: c.suite,
    initiatorSuites: c.initiator_suites,
  });
  vectorRng.end();
  return init.rootKey;
}

const REFUSALS: Refusal[] = [
  {
    name: "suite 2 under a build that accepts {1} now",
    offer_suite: 2,
    initiator_suites: 0b11,
    accepted: 0b01,
    floor: 1,
    responder_suites: 0b11,
    reason: "suite-not-accepted",
  },
  {
    name: "suite 2 while the initiator's set holds only 1 (edited, or a lying initiator)",
    offer_suite: 2,
    initiator_suites: 0b01,
    accepted: 0b11,
    floor: 1,
    responder_suites: 0b11,
    reason: "suite-not-highest",
  },
  {
    name: "suite 2 named against a prekey that advertised {1}",
    offer_suite: 2,
    initiator_suites: 0b11,
    accepted: 0b11,
    floor: 1,
    responder_suites: 0b01,
    reason: "suite-not-highest",
  },
  {
    name: "suite 1 from a device whose floor is 2",
    offer_suite: 1,
    initiator_suites: null,
    accepted: 0b11,
    floor: 2,
    responder_suites: 0b11,
    reason: "suite-below-floor",
  },
  {
    name: "suite 1 under a build that accepts {2} alone",
    offer_suite: 1,
    initiator_suites: null,
    accepted: 0b10,
    floor: 1,
    responder_suites: 0b10,
    reason: "suite-not-accepted",
  },
];

function build(): File {
  const cases = skeleton().map((s, index) => {
    vectorRng.generate(`suite2-pqxdh|${index}`);
    const r = run(s);
    const draws = vectorRng.end();
    const hk = initialHeaderKeys(r.init.rootKey);
    const expect: Record<string, any> = {
      ...independent(s, draws),
      confirmation: hex(r.resp.confirmation),
      confirmation_seal_key: hex(r.sealKey),
      sealed_confirmation: hex(r.sealed),
      header_key_i2r: hex(hk.initiatorToResponder),
      header_key_r2i: hex(hk.responderToInitiator),
      offer: offerJson(r.init.offer),
      header: hex(r.header),
    };
    return { ...s, draws, expect };
  });
  const first = cases[0];
  vectorRng.replay(first.draws.filter(d => d.kind === "mlkem_m"));
  const one = runSuite1(first);
  vectorRng.end();
  return {
    version: 1,
    cases,
    s9: {
      name: "the first case's secrets under suite 1: another root, other header keys, another session id",
      case: first.name,
      suite1: keysOf(one.rootKey, one.transcript),
      suite2: keysOf(unhex(first.expect.root_key), unhex(first.expect.transcript_hash)),
    },
    edited_in_flight: [
      {
        name: "the initiator's set in the header, {1, 2} edited to {2}: the responder's root",
        edit: "initiator_suites",
        value: 0b10,
        root_key: hex(editedInitiatorSet(first, 0b10)),
      },
      {
        name: "the responder's set as the initiator was served it, {1, 2} edited to {2}: the initiator's root",
        edit: "responder_suites",
        value: 0b10,
        root_key: hex(editedResponderSet(first, 0b10)),
      },
    ],
    refusals: REFUSALS,
  };
}

if (process.env.WRITE_SUITE2_PQXDH_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: File = JSON.parse(fs.readFileSync(FILE, "utf8"));

describe("V7: suite-2 PQXDH", () => {
  it("covers both domains, with and without a one-time prekey, under suite 2 alone", () => {
    expect(vectors.cases.map(c => [c.domain, c.opk_id === null, c.suite])).toEqual([
      ["msg", false, 2],
      ["msg", true, 2],
      ["call", false, 2],
    ]);
  });

  it.each(vectors.cases)("the app's functions give the pinned bytes: $name", c => {
    vectorRng.replay(c.draws);
    const r = run(c);
    vectorRng.end();
    const e = c.expect;
    expect(hex(r.init.rootKey)).toBe(e.root_key);
    expect(hex(r.resp.rootKey)).toBe(e.root_key);
    expect(hex(r.init.transcript)).toBe(e.transcript_hash);
    expect(hex(r.resp.transcript)).toBe(e.transcript_hash);
    expect(hex(r.resp.confirmation)).toBe(e.confirmation);
    expect(hex(r.sealed)).toBe(e.sealed_confirmation);
    expect(offerJson(r.init.offer)).toEqual(e.offer);
    // The header on the wire: version 3, suite 2, the flags, the initiator's set.
    expect(hex(r.header)).toBe(e.header);
    expect(Array.from(r.header.slice(0, 2))).toEqual([3, 2]);
    expect((r.header[3] << 8) | r.header[4]).toBe(c.initiator_suites);
    const hk = initialHeaderKeys(r.init.rootKey);
    expect(hex(hk.initiatorToResponder)).toBe(e.header_key_i2r);
    expect(hex(hk.responderToInitiator)).toBe(e.header_key_r2i);
  });

  it.each(vectors.cases)(
    "the written derivation from the primitives gives them too: $name",
    c => {
      // MUTATION: the sets dropped from the transcript (or taken in the other order)
      // — `suite_part`, the transcript and every root no longer match.
      const ind = independent(c, c.draws);
      for (const [k, v] of Object.entries(ind)) expect(c.expect[k]).toBe(v);
      expect(c.expect.suite_part).toBe(
        hex(cat(new Uint8Array([2]), u16(c.initiator_suites), u16(c.responder_suites))),
      );
    },
  );

  it("a suite-2 RK0 differs from the suite-1 root of the same secrets", () => {
    const { s9 } = vectors;
    const first = vectors.cases[0];
    expect(s9.case).toBe(first.name);
    vectorRng.replay(first.draws.filter(d => d.kind === "mlkem_m"));
    const one = runSuite1(first);
    vectorRng.end();
    expect(keysOf(one.rootKey, one.transcript)).toEqual(s9.suite1);
    expect(s9.suite2.root_key).toBe(first.expect.root_key);
    expect(s9.suite2.transcript_hash).toBe(first.expect.transcript_hash);
    // The initial header keys and the session id are derived from RK0 under suite
    // 1's labels: only the transcript keeps the suites apart, and it does.
    // MUTATION: the suite part left out of the suite-2 transcript — the suite-2
    // values would be the suite-1 ones (pinned here as different).
    for (const k of Object.keys(s9.suite1) as Array<keyof Keys>) {
      expect(s9.suite2[k]).not.toBe(s9.suite1[k]);
    }
    expect(keysOf(unhex(s9.suite2.root_key), unhex(s9.suite2.transcript_hash))).toEqual(s9.suite2);
  });

  it.each(vectors.edited_in_flight)("a set edited in flight gives another root: $name", e => {
    // MUTATION: the edited set not in the transcript — both sides agree on the
    // pinned root whatever set the other was shown.
    const first = vectors.cases[0];
    const root =
      e.edit === "initiator_suites"
        ? editedInitiatorSet(first, e.value)
        : editedResponderSet(first, e.value);
    expect(hex(root)).toBe(e.root_key);
    expect(e.root_key).not.toBe(first.expect.root_key);
  });

  it.each(vectors.refusals)("the responder refuses by name: $name", r => {
    expect(r).toEqual(REFUSALS.find(x => x.name === r.name));
    const offer = { suite: r.offer_suite, initiatorSuites: r.initiator_suites ?? undefined };
    const admission = {
      accepted: r.accepted,
      floor: r.floor,
      responderSuites: r.responder_suites,
    };
    // MUTATION: each check removed in turn — its row is answered instead.
    expect(judgeHandshakeSuite(offer, admission)).toMatchObject({ ok: false, reason: r.reason });

    // And respondToHandshake asks it before deriving anything.
    const first = vectors.cases[0];
    const p = parties(first, first.responder_suites);
    const full: HandshakeOffer = {
      suite: r.offer_suite,
      ...(r.initiator_suites === null ? {} : { initiatorSuites: r.initiator_suites }),
      initiatorIdentityPub: unhex(first.expect.offer.initiator_identity_pub),
      ephemeralPub: unhex(first.expect.offer.ephemeral_pub),
      spkId: first.spk_id,
      signedPrekeyCiphertext: unhex(first.expect.offer.signed_prekey_ciphertext),
      opkId: first.opk_id ?? undefined,
      oneTimePrekeyCiphertext: unhex(first.expect.offer.one_time_prekey_ciphertext),
    };
    let thrown: unknown;
    try {
      respondToHandshake(full, p.responder, first.domain, admission);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HandshakeSuiteRefusedError);
    expect((thrown as HandshakeSuiteRefusedError).reason).toBe(r.reason);
  });

  it("accepts what each refusal's neighbour allows (the checks are not over-eager)", () => {
    expect(
      judgeHandshakeSuite(
        { suite: 2, initiatorSuites: 0b11 },
        { accepted: 0b11, floor: 2, responderSuites: 0b11 },
      ),
    ).toEqual({ ok: true });
    expect(
      judgeHandshakeSuite({ suite: 1 }, { accepted: 0b01, floor: 1, responderSuites: 0b01 }),
    ).toEqual({ ok: true });
    // A suite-1 handshake from a device that accepts {1, 2} carries no set: it is
    // judged by the accepted set and the floor alone (step 3).
    expect(
      judgeHandshakeSuite({ suite: 1 }, { accepted: 0b11, floor: 1, responderSuites: 0b11 }),
    ).toEqual({ ok: true });
  });
});
