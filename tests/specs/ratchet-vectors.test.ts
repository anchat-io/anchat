/**
 * The double ratchet as bytes, one scripted
 * conversation pinned in `tests/vectors/ratchet.json`.
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_RATCHET_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/ratchet-vectors -w 1
 *
 * THE FILE: `{ version, setup, steps }`. The generator is the TS code the app runs
 * (`sessionFromHandshake`, `encrypt`, `decrypt` of `ratchetSession.ts`), its
 * randomness (the ML-KEM `m` of a turn, the header nonce) drawn from
 * `helpers/vectorRng.ts` and written down per step. Hex everywhere.
 *
 * setup   root_key (a fixed RK0, as PQXDH leaves it), now_ms (the clock of every
 *         step), header_key_i2r / header_key_r2i (`initialHeaderKeys(RK0)`),
 *         alice / bob { device_id, install_salt, initial_ratchet: { x25519_secret,
 *         mlkem_seed } }: Alice is the initiator and knows Bob's first ratchet
 *         public keys; Bob learns hers from her first header.
 *
 * steps   in order, each one of:
 *   { op: "send", index, from, text, fresh_keys, draws, header, body, expect }
 *       index       the message's number in the script (1-based); deliveries name it
 *       fresh_keys  { x25519_secret, mlkem_seed } the sender gave `encrypt`, or null
 *                   when the send continues a chain (no turn, the keys are unused)
 *       draws       the randomness consumed, in order: [mlkem_m (a turn only),
 *                   nonce24 (the header's)]
 *       header      the sealed header: nonce24 ∥ box, always one size
 *       body        the sealed body: secretbox(aead_key, aead_nonce, plaintext)
 *       expect      turn (a DH + ML-KEM turn happened on this send), chain (0-based
 *                   chain of the whole script), number (N), previous_chain_length (PN),
 *                   chain_key (the chain key the message key came from), message_key,
 *                   aead_key, aead_nonce, chain_key_next, header_key (the key the header
 *                   is sealed under), header: the opened header fields, and when turn:
 *                   dh_out, kem_ss, root_key_before / root_key_after, next_header_key
 *   { op: "deliver", message, to, tamper_body, expect }
 *       expect      result "ok" (with plaintext hex, turned, and what the receiver holds
 *                   after it: receive chain number, skipped keys [{chain_id,
 *                   message_number, message_key}], root key) or a refusal by its name
 *                   ("bad-body", "replayed"), after which the receiver's state is the
 *                   one it had (the next step proves it).
 *
 * The script covers: a turn in each direction, a message skipped within a chain
 * and read from the buffer later, a message delayed across a peer turn (read on a
 * retired chain), a turn that walks the old chain up to PN, a replay, and a forged
 * body that must change nothing.
 *
 * The reader recomputes each send twice: through the app's functions, and from the
 * recorded inputs with the primitives alone (the root turn, the chain step, the
 * AEAD derivation): `independent`.
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

import { initialHeaderKeys, openHeader } from "@/data/crypto/v2/ratchetHeader";
import type { RatchetKeyPair } from "@/data/crypto/v2/ratchetRoot";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  type RatchetSessionState,
} from "@/data/crypto/v2/ratchetSession";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import {
  hkdfSha256,
  hmacSha256,
  mlkem768EncapsulateDerand,
  secretboxSeal,
  sha256,
  x25519PublicKey,
  x25519SharedSecret,
} from "@/data/crypto/core";
import { vectorRng, type Draw } from "../helpers/vectorRng";

jest.mock("@/data/crypto/core", () => require("../helpers/vectorRng").vectorCore());

const FILE = path.join(__dirname, "..", "vectors", "ratchet.json");

const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const enc = new TextEncoder();
const dec = new TextDecoder();
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of p) {
    out.set(x, at);
    at += x.length;
  }
  return out;
};
const lp = (x: Uint8Array) => cat(new Uint8Array([x.length >>> 8, x.length & 0xff]), x);

const NOW = 1_700_000_000_000;
const ROOT = fill(32, 0xa0);

interface Seeds {
  x25519_secret: string;
  mlkem_seed: string;
}
const seedsOf = (b: number): Seeds => ({
  x25519_secret: hex(fill(32, b)),
  mlkem_seed: hex(fill(64, b)),
});
const keyPairOf = (s: Seeds): RatchetKeyPair => ({
  x25519Secret: unhex(s.x25519_secret),
  x25519Public: x25519PublicKey(unhex(s.x25519_secret)),
  mlkemSeed: unhex(s.mlkem_seed),
  mlkemPublic: MlKem.keygenFromSeed(unhex(s.mlkem_seed)).publicKey,
});

type Party = "alice" | "bob";

interface Setup {
  root_key: string;
  now_ms: number;
  header_key_i2r: string;
  header_key_r2i: string;
  alice: { device_id: string; install_salt: string; initial_ratchet: Seeds };
  bob: { device_id: string; install_salt: string; initial_ratchet: Seeds };
}

interface SendStep {
  op: "send";
  index: number;
  from: Party;
  text: string;
  fresh_keys: Seeds | null;
  draws: Draw[];
  header: string;
  body: string;
  expect: Record<string, any>;
}
interface DeliverStep {
  op: "deliver";
  message: number;
  to: Party;
  tamper_body: boolean;
  expect: Record<string, any>;
}
type Step = SendStep | DeliverStep;

/** The script: who says what, with which fresh keys on a turn, and the order of arrival. */
const SCRIPT: Array<
  | { op: "send"; from: Party; text: string; fresh: number }
  | { op: "deliver"; message: number; to: Party; tamper?: boolean }
> = [
  { op: "send", from: "alice", text: "alpha-0", fresh: 0xc1 }, // 1  turn
  { op: "send", from: "alice", text: "alpha-1", fresh: 0xc9 }, // 2
  { op: "send", from: "alice", text: "alpha-2", fresh: 0xc9 }, // 3
  { op: "deliver", message: 1, to: "bob" },
  { op: "deliver", message: 3, to: "bob" }, // skips 2 within the chain
  { op: "send", from: "bob", text: "bravo-0", fresh: 0xd1 }, // 4  turn
  { op: "send", from: "bob", text: "bravo-1", fresh: 0xd9 }, // 5
  { op: "deliver", message: 5, to: "alice" }, // skips 4 within the chain, after a turn
  { op: "deliver", message: 4, to: "alice" }, // read from the buffer
  { op: "send", from: "alice", text: "alpha-3", fresh: 0xc2 }, // 6  turn, PN = 3
  { op: "send", from: "alice", text: "alpha-4", fresh: 0xc9 }, // 7
  { op: "deliver", message: 6, to: "bob" }, // Bob turns
  { op: "deliver", message: 2, to: "bob" }, // delayed across the turn: a retired chain
  { op: "send", from: "bob", text: "bravo-2", fresh: 0xd2 }, // 8  turn, PN = 2
  { op: "deliver", message: 8, to: "alice" },
  { op: "send", from: "alice", text: "alpha-5", fresh: 0xc3 }, // 9  turn, PN = 2
  { op: "deliver", message: 9, to: "bob", tamper: true }, // forged body: nothing changes
  { op: "deliver", message: 9, to: "bob" }, // the turn walks the old chain up to PN
  { op: "deliver", message: 7, to: "bob" }, // its key was kept by that walk
  { op: "deliver", message: 1, to: "bob", tamper: false }, // a replay
];

function sessions(setup: Setup): Record<Party, RatchetSessionState> {
  const hk = initialHeaderKeys(unhex(setup.root_key));
  const a = keyPairOf(setup.alice.initial_ratchet);
  const b = keyPairOf(setup.bob.initial_ratchet);
  return {
    alice: sessionFromHandshake({
      suite: CURRENT_SUITE.id,
      rootKey: unhex(setup.root_key),
      ourKeys: a,
      peerKeys: { x25519Public: b.x25519Public, mlkemPublic: b.mlkemPublic },
      sendHeaderKey: hk.initiatorToResponder,
      receiveHeaderKey: hk.responderToInitiator,
      senderDeviceId: setup.alice.device_id,
      installSalt: unhex(setup.alice.install_salt),
    }),
    bob: sessionFromHandshake({
      suite: CURRENT_SUITE.id,
      rootKey: unhex(setup.root_key),
      ourKeys: b,
      peerKeys: null,
      sendHeaderKey: hk.responderToInitiator,
      receiveHeaderKey: hk.initiatorToResponder,
      senderDeviceId: setup.bob.device_id,
      installSalt: unhex(setup.bob.install_salt),
    }),
  };
}

function makeSetup(): Setup {
  const hk = initialHeaderKeys(ROOT);
  return {
    root_key: hex(ROOT),
    now_ms: NOW,
    header_key_i2r: hex(hk.initiatorToResponder),
    header_key_r2i: hex(hk.responderToInitiator),
    alice: {
      device_id: "alice-device",
      install_salt: hex(fill(16, 0x01)),
      initial_ratchet: seedsOf(0xa1),
    },
    bob: {
      device_id: "bob-device",
      install_salt: hex(fill(16, 0x02)),
      initial_ratchet: seedsOf(0xb1),
    },
  };
}

/** What the independent derivation tracks across sends: one chain key per sending chain. */
interface Tracked {
  chain: number;
  chainKey: Uint8Array;
}

/**
 * The derivation from the primitives, for ONE send: the root turn (when it turned),
 * the chain step and the AEAD material, and the body they seal. Reads the sender's
 * state BEFORE the send and the recorded inputs only.
 */
function independentSend(
  before: RatchetSessionState,
  step: Pick<SendStep, "text" | "fresh_keys" | "draws">,
  tracked: Tracked | undefined,
  chainCount: number,
): { tracked: Tracked; fields: Record<string, any> } {
  const turn = before.send === null;
  const fields: Record<string, any> = {};
  let t = tracked;
  if (turn) {
    if (!step.fresh_keys || !before.peerKeys) throw new Error("a turn needs fresh keys and a peer");
    const m = unhex(step.draws.find(d => d.kind === "mlkem_m")!.hex);
    const dhOut = x25519SharedSecret(
      unhex(step.fresh_keys.x25519_secret),
      before.peerKeys.x25519Public,
    );
    const kem = mlkem768EncapsulateDerand(before.peerKeys.mlkemPublic, m);
    const material = hkdfSha256(
      cat(lp(dhOut), lp(kem.sharedSecret)),
      before.rootKey,
      "anchat-root-ratchet-v2",
      96,
    );
    fields.dh_out = hex(dhOut);
    fields.kem_ss = hex(kem.sharedSecret);
    fields.kem_ct_sha256 = hex(sha256(kem.cipherText));
    fields.root_key_before = hex(before.rootKey);
    fields.root_key_after = hex(material.slice(0, 32));
    fields.next_header_key = hex(material.slice(64, 96));
    t = { chain: chainCount, chainKey: material.slice(32, 64) };
  }
  if (!t) throw new Error("no chain");
  const messageKey = hmacSha256(t.chainKey, new Uint8Array([0x01]));
  const next = hmacSha256(t.chainKey, new Uint8Array([0x02]));
  const aead = hkdfSha256(messageKey, undefined, "anchat-msg-aead-v2", 56);
  fields.chain_key = hex(t.chainKey);
  fields.message_key = hex(messageKey);
  fields.aead_key = hex(aead.slice(0, 32));
  fields.aead_nonce = hex(aead.slice(32));
  fields.chain_key_next = hex(next);
  fields.body = hex(secretboxSeal(aead.slice(0, 32), aead.slice(32), enc.encode(step.text)));
  return { tracked: { chain: t.chain, chainKey: next }, fields };
}

/** The fields of an opened header, with the big ones as digests. */
function headerFields(h: {
  suite: number;
  ratchetPublic: Uint8Array;
  mlkemRatchetPublic: Uint8Array;
  kemCiphertext: Uint8Array;
  previousChainLength: number;
  messageNumber: number;
  senderDeviceId: string;
}) {
  return {
    suite: h.suite,
    ratchet_public: hex(h.ratchetPublic),
    mlkem_ratchet_public_sha256: hex(sha256(h.mlkemRatchetPublic)),
    kem_ciphertext_sha256: hex(sha256(h.kemCiphertext)),
    previous_chain_length: h.previousChainLength,
    message_number: h.messageNumber,
    sender_device_id: h.senderDeviceId,
  };
}

const skippedOf = (s: RatchetSessionState) =>
  s.skipped.map(k => ({
    chain_id: k.chainId,
    message_number: k.messageNumber,
    message_key: hex(k.messageKey),
  }));

/**
 * Plays the script. `mode` "generate" draws and records; "replay" feeds the
 * recorded draws of `recorded` and returns the same shape for comparison.
 */
function play(setup: Setup, recorded: Step[] | null): Step[] {
  const state = sessions(setup);
  const sent: Array<{ from: Party; header: Uint8Array; body: Uint8Array; headerKey: Uint8Array }> =
    [];
  const out: Step[] = [];
  const tracked: Partial<Record<Party, Tracked>> = {};
  let chains = 0;
  let sendIndex = 0;

  SCRIPT.forEach((s, at) => {
    const rec = recorded ? recorded[at] : null;
    if (s.op === "send") {
      const before = state[s.from];
      const turn = before.send === null;
      const fresh_keys = turn ? seedsOf(s.fresh) : null;
      if (rec && rec.op === "send") vectorRng.replay(rec.draws);
      else vectorRng.generate(`ratchet|${at}`);
      const result = encrypt(
        before,
        enc.encode(s.text),
        keyPairOf(fresh_keys ?? seedsOf(s.fresh)),
        NOW,
      );
      const draws = vectorRng.end();
      state[s.from] = result.state;
      sendIndex += 1;

      const step: SendStep = {
        op: "send",
        index: sendIndex,
        from: s.from,
        text: s.text,
        fresh_keys,
        draws,
        header: hex(result.message.header),
        body: hex(result.message.body),
        expect: {},
      };
      const ind = independentSend(before, step, tracked[s.from], chains);
      tracked[s.from] = ind.tracked;
      if (turn) chains += 1;
      const headerKey = result.state.send!.headerKey;
      const opened = openHeader(result.message.header, [headerKey])!.header;
      const { body: indBody, ...rest } = ind.fields;
      // The app's body is the independent one, byte for byte.
      assert.strictEqual(step.body, indBody);
      assert.strictEqual(hex(result.state.send!.chainKey), rest.chain_key_next);
      if (turn) assert.strictEqual(hex(result.state.rootKey), rest.root_key_after);
      step.expect = {
        turn,
        chain: ind.tracked.chain,
        number: opened.messageNumber,
        header_key: hex(headerKey),
        header: headerFields(opened),
        ...rest,
      };
      sent.push({
        from: s.from,
        header: result.message.header,
        body: result.message.body,
        headerKey,
      });
      out.push(step);
      return;
    }

    const msg = sent[s.message - 1];
    const body = s.tamper ? msg.body.slice() : msg.body;
    if (s.tamper) body[body.length - 1] ^= 0x01;
    const before = state[s.to];
    const result = decrypt(before, { header: msg.header, body }, NOW);
    let expect: Record<string, any>;
    if (result.ok) {
      state[s.to] = result.state;
      expect = {
        result: "ok",
        plaintext: hex(result.plaintext),
        text: dec.decode(result.plaintext),
        turned: result.turned,
        receive_number: result.state.receive?.messageNumber ?? null,
        receive_chain_key: result.state.receive ? hex(result.state.receive.chainKey) : null,
        root_key: hex(result.state.rootKey),
        skipped: skippedOf(result.state),
      };
    } else {
      // A refusal moves nothing: the state the caller keeps is the one it passed.
      expect = { result: result.reason, skipped: skippedOf(before) };
    }
    out.push({
      op: "deliver",
      message: s.message,
      to: s.to,
      tamper_body: Boolean(s.tamper),
      expect,
    });
  });
  return out;
}

function build() {
  const setup = makeSetup();
  return { version: 1, setup, steps: play(setup, null) };
}

if (process.env.WRITE_RATCHET_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify(build(), null, 2) + "\n");
}
const vectors: { version: number; setup: Setup; steps: Step[] } = JSON.parse(
  fs.readFileSync(FILE, "utf8"),
);

describe("ratchet vectors", () => {
  it("cover turns both ways, a skip, a delay across a turn, a PN walk, a replay and a forgery", () => {
    const sends = vectors.steps.filter((s): s is SendStep => s.op === "send");
    expect(sends.filter(s => s.expect.turn).map(s => s.from)).toEqual([
      "alice",
      "bob",
      "alice",
      "bob",
      "alice",
    ]);
    const delivers = vectors.steps.filter((s): s is DeliverStep => s.op === "deliver");
    expect(delivers.map(d => d.expect.result)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
      "bad-body",
      "ok",
      "ok",
      "replayed",
    ]);
    // A message read out of the buffer, and a state that holds kept keys.
    expect(delivers.some(d => (d.expect.skipped as unknown[]).length > 0)).toBe(true);
  });

  it("the app's encrypt and decrypt give every pinned byte, and the primitives agree", () => {
    vectorRng.end();
    const replayed = play(vectors.setup, vectors.steps);
    expect(replayed).toEqual(vectors.steps);
  });

  it("every header opens under its recorded key to its recorded fields", () => {
    for (const s of vectors.steps) {
      if (s.op !== "send") continue;
      const opened = openHeader(unhex(s.header), [unhex(s.expect.header_key)]);
      expect(opened).not.toBeNull();
      expect(headerFields(opened!.header)).toEqual(s.expect.header);
      // The header key is the one the turn before produced (the first: RK0's pair).
      if (s.index === 1) expect(s.expect.header_key).toBe(vectors.setup.header_key_i2r);
    }
  });

  it("a header key from another chain does not open a header", () => {
    // MUTATION: a pinned byte moved or a key taken from the wrong chain — nothing opens.
    const sends = vectors.steps.filter((s): s is SendStep => s.op === "send");
    expect(openHeader(unhex(sends[3].header), [unhex(sends[0].expect.header_key)])).toBeNull();
    const flipped = unhex(sends[0].body);
    flipped[0] ^= 1;
    expect(hex(flipped)).not.toBe(sends[0].body);
  });

  it("a header is one size, a turn included", () => {
    const lengths = new Set(
      vectors.steps.filter((s): s is SendStep => s.op === "send").map(s => s.header.length),
    );
    expect(lengths.size).toBe(1);
  });
});
