/**
 * The suite-2 ratchet: V5, V6
 * through the real ratchet, V11.
 *
 * V5 is the version-3 header: its layout, its 366 sealed bytes, and every strict rule
 * of its parser. V6 plays two real suite-2 sessions (`sessionFromHandshakeS2`,
 * `encryptS2`, `decryptS2`) through all twelve scripts `pq-braid.test.ts` plays with a stand-in
 * for the ratchet — the same senders, fates and seeded randomness — and asserts the
 * braid behaves exactly as it did there: every block, every delivery and both sides'
 * epochs, step for step, apart from two things that are not the braid's: a C2's chunk
 * (its `mac_e` names the session id, here `sessionIdFrom(RK0)`) and the stand-in's own
 * second reading of a replayed block. The roots of every chain agree between the sides.
 * A sender that writes a block the braid did not give (the braid spec's tampering scenarios) is
 * played as a SENDER: its header and its body are sealed together; an attacker
 * who holds a header key and not the message key is played apart, and every rewrite of
 * its is `bad-body`. The clock moves a second a step.
 * V11 is the state, version 6: every state of every scenario survives the codec, and
 * each invariant of the state is refused by name.
 *
 * The steps and the roots are pinned in `tests/vectors/suite2-ratchet.json`, with the
 * V5 header:
 *
 *   WRITE_SUITE2_RATCHET_VECTORS=1 ./node_modules/.bin/jest specs/ratchet-session-s2 --maxWorkers=1
 *
 * RULE FOR THIS FILE: every assertion traces to a stated rule of the braid or the ratchet, and each MUTATION
 * line names what its removal breaks.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import nacl from "tweetnacl";

import * as core from "@/data/crypto/core";
import { secretboxOpen, secretboxSeal } from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { SuiteMismatchError, UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import {
  braidCoreCrypto,
  isStalled,
  PQ_KIND,
  PQ_STALL_ROUND_TRIPS,
  type BraidCrypto,
  type PqBlock,
  type SessionRole,
} from "@/data/crypto/v2/pqBraid";
import {
  HEADER_PLAINTEXT_BYTES_S2,
  headerPlaintextS2,
  initialHeaderKeys,
  openHeader,
  openHeaderS2,
  SEALED_HEADER_BYTES_S2,
  sealHeader,
  sealHeaderS2,
  type RatchetHeaderS2,
} from "@/data/crypto/v2/ratchetHeader";
import {
  decrypt,
  encrypt,
  sessionFromHandshake,
  sessionIdFrom,
} from "@/data/crypto/v2/ratchetSession";
import { stepChain } from "@/data/crypto/v2/ratchetChain";
import {
  decryptS2,
  encryptS2,
  messageAeadS2,
  recognisesHeaderS2,
  sessionFromHandshakeS2,
  sessionIdBytes,
  type RatchetSessionStateS2,
} from "@/data/crypto/v2/ratchetSessionS2";
import {
  parseSession,
  parseSessionS2,
  serializeSession,
  serializeSessionS2,
  SessionStateError,
} from "@/data/crypto/v2/ratchetSessionWire";
import { WIRE_SEALED_HEADER_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import { MlKem } from "@/data/crypto/pqc/MlKem";

/**
 * Every root turn the ratchet makes: its mix, `x` and `dh_out` as handed and the buffers
 * themselves, and the chain key it answered (the driver plays a sender that writes its
 * own block with it).
 */
const mockRootCalls: Array<{
  mixEpoch: number;
  xAtCall: string;
  x: Uint8Array;
  dh: Uint8Array;
  chainKey: Uint8Array;
}> = [];
jest.mock("@/data/crypto/v2/ratchetRoot", () => {
  const actual = jest.requireActual("@/data/crypto/v2/ratchetRoot");
  return {
    ...actual,
    deriveRootSuite2: (rk: Uint8Array, dh: Uint8Array, mixEpoch: number, x: Uint8Array) => {
      const xAtCall = Buffer.from(x).toString("hex");
      const out = actual.deriveRootSuite2(rk, dh, mixEpoch, x);
      mockRootCalls.push({ mixEpoch, xAtCall, x, dh, chainKey: out.chainKey });
      return out;
    },
  };
});

/** Every `x` the braid hands the ratchet (a copy of an epoch secret), as handed and itself. */
const mockXs: Array<{ from: string; atCall: string; x: Uint8Array }> = [];
/** How many blocks the braid has handed out (`nextBlock` calls): one per sealed message. */
const mockBlocks = { taken: 0 };
jest.mock("@/data/crypto/v2/pqBraid", () => {
  const actual = jest.requireActual("@/data/crypto/v2/pqBraid");
  const keep = (from: string, x: Uint8Array | null | undefined) => {
    if (x) mockXs.push({ from, atCall: Buffer.from(x).toString("hex"), x });
  };
  return {
    ...actual,
    nextBlock: (...a: unknown[]) => {
      mockBlocks.taken += 1;
      return actual.nextBlock(...a);
    },
    mixForTurn: (...a: unknown[]) => {
      const out = actual.mixForTurn(...a);
      keep("mixForTurn", out.x);
      return out;
    },
    acceptTurn: (...a: unknown[]) => {
      const out = actual.acceptTurn(...a);
      if (out.ok) keep("acceptTurn", out.x);
      return out;
    },
    receiveMessage: (...a: unknown[]) => {
      const out = actual.receiveMessage(...a);
      if (out.ok) keep("receiveMessage", out.x);
      return out;
    },
  };
});

beforeAll(() => runRngHealthCheck());

const FILE = path.join(__dirname, "..", "vectors", "suite2-ratchet.json");
const BRAID_FILE = path.join(__dirname, "..", "vectors", "suite2-braid.json");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const NOW = 1_800_000_000_000;
/** The driver's clock: a second a step (the skipped-key store ranks by time). */
let clock = NOW;
const RK0 = new Uint8Array(32).fill(0x5a);

/** A seeded byte stream: SHA-256 of (label, counter) — the braid spec's, so the draws match. */
function seeded(label: string) {
  let n = 0;
  return (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let at = 0; at < len; at += 32) {
      out.set(core.sha256(new TextEncoder().encode(`${label}:${n++}`)).subarray(0, len - at), at);
    }
    return out;
  };
}

/** The core's primitives with the seed and `m` drawn from the braid spec's seeded streams. */
function seededCrypto(label: string): BraidCrypto {
  const rng = seeded(label);
  return {
    ...braidCoreCrypto,
    drawSeed: () => rng(64),
    encapsulate1: header => {
      const m = rng(32);
      return { c1: core.mlkem768Encapsulate1Derand(header, m), m };
    },
  };
}

// ---------------------------------------------------------------------------
// Two real suite-2 sessions.

interface Sent {
  id: number;
  step: number;
  from: SessionRole;
  /** The chain, numbered as the braid spec's stand-in numbers it (the handshake's is 1). */
  chain: number;
  header: RatchetHeaderS2;
  message: { header: Uint8Array; body: Uint8Array };
  plaintext: Uint8Array;
  /** The chain's header key and this message's key: what a sender (or an attacker) holds. */
  headerKey: Uint8Array;
  messageKey: Uint8Array;
}

/**
 * The message with its header rewritten. `asSender`: by one who holds the message key
 * too, so the body is sealed again under the new header (a peer writing what it wants);
 * otherwise by one who holds the header key alone: the body is left as it was.
 */
function rewrite(m: Sent, edit: (h: RatchetHeaderS2) => RatchetHeaderS2, asSender: boolean): Sent {
  const header = edit(m.header);
  let body = m.message.body;
  if (asSender) {
    const aead = messageAeadS2(m.messageKey, headerPlaintextS2(header));
    body = secretboxSeal(aead.key, aead.nonce, m.plaintext);
  }
  return { ...m, header, message: { header: sealHeaderS2(header, m.headerKey), body } };
}

/** The message with its header's PLAINTEXT edited byte-wise and sealed again, the body kept. */
function rewriteBytes(m: Sent, edit: (plain: Uint8Array) => Uint8Array): Sent {
  const nonce = new Uint8Array(24).fill(7);
  const plain = edit(headerPlaintextS2(m.header));
  return {
    ...m,
    message: {
      header: new Uint8Array([...nonce, ...secretboxSeal(m.headerKey, nonce, plain)]),
      body: m.message.body,
    },
  };
}

interface Side {
  role: SessionRole;
  state: RatchetSessionStateS2;
  crypto: BraidCrypto;
  fresh: (n: number) => Uint8Array;
  sendChain: number;
  lastPeerChain: number;
  roots: Map<number, string>;
}

function pairOf(label: string): { I: Side; R: Side } {
  const hk = initialHeaderKeys(RK0);
  // The responder's handshake ratchet key: the initiator's first chain turns on it.
  const spk = nacl.box.keyPair.fromSecretKey(seeded(`${label}:spk`)(32));
  const handshakeI = nacl.box.keyPair.fromSecretKey(seeded(`${label}:hsI`)(32));
  const I: Side = {
    role: "initiator",
    state: sessionFromHandshakeS2({
      suite: 2,
      role: "initiator",
      rootKey: RK0,
      ourKeys: { x25519Secret: handshakeI.secretKey, x25519Public: handshakeI.publicKey },
      peerRatchetPublic: spk.publicKey,
      sendHeaderKey: hk.initiatorToResponder,
      receiveHeaderKey: hk.responderToInitiator,
      senderDeviceId: "initiator-device",
      installSalt: new Uint8Array(16).fill(1),
    }),
    crypto: seededCrypto(`${label}:initiator`),
    fresh: seeded(`${label}:freshI`),
    sendChain: 1,
    lastPeerChain: 0,
    roots: new Map(),
  };
  const R: Side = {
    role: "responder",
    state: sessionFromHandshakeS2({
      suite: 2,
      role: "responder",
      rootKey: RK0,
      ourKeys: { x25519Secret: spk.secretKey, x25519Public: spk.publicKey },
      peerRatchetPublic: null,
      sendHeaderKey: hk.responderToInitiator,
      receiveHeaderKey: hk.initiatorToResponder,
      senderDeviceId: "responder-device",
      installSalt: new Uint8Array(16).fill(2),
    }),
    crypto: seededCrypto(`${label}:responder`),
    fresh: seeded(`${label}:freshR`),
    sendChain: 0,
    lastPeerChain: 0,
    roots: new Map(),
  };
  return { I, R };
}

/** Facts the driver checks on every send and every state, read by the tests. */
interface Checks {
  /** A send whose braid did not take exactly ONE block. */
  blocksNotOne: number;
  /** States that did not survive the v6 codec unchanged (V11). */
  codecBroken: number;
  statesChecked: number;
}

let nextId = 0;
function send(p: Side, checks: Checks, step: number, tamper?: (b: PqBlock) => PqBlock): Sent {
  const before = p.state;
  const turns = before.send === null && before.receive !== null;
  if (turns) p.sendChain = p.lastPeerChain + 1;
  const kp = nacl.box.keyPair.fromSecretKey(p.fresh(32));
  const id = nextId++;
  const plaintext = new TextEncoder().encode(`message ${id}`);
  const rootCallsBefore = mockRootCalls.length;
  const blocksBefore = mockBlocks.taken;
  const out = encryptS2(
    before,
    plaintext,
    { x25519Secret: kp.secretKey, x25519Public: kp.publicKey },
    p.crypto,
    clock,
  );
  // The chain key this message's key was stepped from: the turn's, or the chain's.
  const chainKey = before.send ? before.send.chainKey : mockRootCalls[rootCallsBefore].chainKey;
  const messageKey = stepChain(chainKey).messageKey;
  // MUTATION: nextBlock called twice, or not at all — the count moves by 2 or 0.
  if (mockBlocks.taken !== blocksBefore + 1) checks.blocksNotOne += 1;
  p.state = out.state;
  if (before.send === null) p.roots.set(p.sendChain, hex(out.state.rootKey));
  const headerKey = out.state.send!.headerKey;
  const header = openHeaderS2(out.message.header, [headerKey])!.header;
  const sent: Sent = {
    id,
    step,
    from: p.role,
    chain: p.sendChain,
    header,
    message: out.message,
    plaintext,
    headerKey,
    messageKey,
  };
  // A sender that writes a block the braid did not give: header and body sealed together.
  return tamper ? rewrite(sent, h => ({ ...h, pq: tamper(h.pq) }), true) : sent;
}

type Delivery = { ok: true; events: unknown[] } | { ok: false; reason: string };

function deliver(p: Side, m: Sent): Delivery {
  const before = serializeSessionS2(p.state);
  const res = decryptS2(p.state, m.message, p.crypto, clock);
  // The state handed in is never changed, delivered or refused.
  expect(serializeSessionS2(p.state)).toBe(before);
  if (!res.ok) return { ok: false, reason: res.reason };
  expect(res.plaintext).toEqual(m.plaintext);
  p.state = res.state;
  if (m.chain > p.lastPeerChain) {
    p.lastPeerChain = m.chain;
    p.roots.set(m.chain, hex(res.state.rootKey));
  }
  return { ok: true, events: res.braid };
}

function checkCodec(s: RatchetSessionStateS2, checks: Checks): void {
  checks.statesChecked += 1;
  const blob = serializeSessionS2(s);
  // MUTATION: a field dropped, defaulted or misread by the codec — or an invariant
  // the parser holds that a reachable state breaks.
  try {
    const back = parseSessionS2(blob);
    expect(back).toEqual(s);
    expect(serializeSessionS2(back)).toBe(blob);
  } catch {
    checks.codecBroken += 1;
  }
}

/** The braid spec's step line, from a real header: `#id S cN mixM eE KINDi:hash | delivery | I e/m | R e/m`. */
function stepOf(m: Sent, delivered: string, I: Side, R: Side): string {
  const b = m.header.pq;
  const kind = ["none", "KEY", "C1", "C2"][b.kind];
  const chunk = b.kind === PQ_KIND.NONE ? "" : `:${hex(core.sha256(b.chunk)).slice(0, 8)}`;
  const side = (s: Side) =>
    `e${s.state.braid.epoch}/m${s.state.braid.lastMixed}${s.state.braid.failed ? `!${s.state.braid.failed}` : ""}`;
  return [
    `#${m.id} ${m.from[0].toUpperCase()} c${m.chain} mix${m.header.mixEpoch} e${b.epoch} ${kind}${b.kind ? b.index : ""}${chunk}`,
    delivered,
    `I ${side(I)}`,
    `R ${side(R)}`,
  ].join(" | ");
}

interface Run {
  steps: string[];
  messages: Sent[];
  I: Side;
  R: Side;
  checks: Checks;
  /** The step at which either side was first `pq-epoch-stalled` (1-based), or null. */
  firstStall: number | null;
  /** The most round trips either side counted within one epoch. */
  peak: number;
}

/** The braid spec's `run`, with the real ratchet: same senders, same fates, same seeded streams. */
function run(
  label: string,
  count: number,
  sender: (i: number) => SessionRole,
  opts: {
    fate?: (i: number) => "now" | "lost" | "later" | "twice";
    tamper?: (from: SessionRole, b: PqBlock) => PqBlock;
    release?: (held: Sent[], i: number) => Sent[];
  } = {},
): Run {
  nextId = 0;
  const { I, R } = pairOf(label);
  const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
  const steps: string[] = [];
  const messages: Sent[] = [];
  let held: Sent[] = [];
  let firstStall: number | null = null;
  let peak = 0;
  const to = (m: Sent) => (m.from === "initiator" ? R : I);
  const fate = opts.fate ?? (() => "now");
  for (let i = 0; i < count; i++) {
    clock = NOW + i * 1000;
    const from = sender(i) === "initiator" ? I : R;
    const f = fate(i);
    if (from === R && R.lastPeerChain === 0) {
      steps.push(`step ${i}: the responder has received nothing, sends nothing`);
      continue;
    }
    const m = send(from, checks, i, opts.tamper ? b => opts.tamper!(from.role, b) : undefined);
    messages.push(m);
    let delivered: string;
    if (f === "lost") delivered = "lost";
    else if (f === "later") {
      held.push(m);
      delivered = "held";
    } else {
      const d = deliver(to(m), m);
      delivered = d.ok ? "ok" : `refused:${d.reason}`;
      if (f === "twice") {
        const again = deliver(to(m), m);
        delivered += again.ok ? "+ok" : `+refused:${again.reason}`;
      }
    }
    if (opts.release) {
      const out = opts.release(held, i);
      held = held.filter(h => !out.includes(h));
      for (const h of out) {
        const d = deliver(to(h), h);
        delivered += ` [#${h.id} ${d.ok ? "ok" : `refused:${d.reason}`}]`;
      }
    }
    steps.push(stepOf(m, delivered, I, R));
    checkCodec(I.state, checks);
    checkCodec(R.state, checks);
    peak = Math.max(peak, I.state.braid.roundTripsInEpoch, R.state.braid.roundTripsInEpoch);
    if (firstStall === null && (isStalled(I.state.braid) || isStalled(R.state.braid))) {
      firstStall = i + 1;
    }
  }
  return { steps, messages, I, R, checks, firstStall, peak };
}

const alternate = (i: number): SessionRole => (i % 2 === 0 ? "initiator" : "responder");

const CROSSING_SENDERS: SessionRole[] = [
  ...Array<SessionRole>(7).fill("initiator"),
  ...Array<SessionRole>(5).fill("responder"),
  "initiator",
  "responder",
  "initiator",
  "responder",
];

/** A KEY stream of epoch 2 a dishonest responder sends before epoch 1 is mixed. */
let rogue: Uint8Array | null = null;
function rogueKey(): Uint8Array {
  if (!rogue) {
    const k = core.mlkem768SplitKeyFromSeed(seeded("rogue")(64));
    rogue = new Uint8Array(1344);
    rogue.set(k.header, 0);
    rogue.set(k.vector, 64);
  }
  return rogue;
}

/** All twelve of the braid spec's scenarios, played by the ratchet (its labels and streams). */
const SCENARIOS = {
  strictAlternation: () => run("alternation", 46, alternate),
  bursts: () =>
    run("bursts", 28, i => (i < 7 || i === 13 || (i >= 21 && i < 27) ? "initiator" : "responder")),
  loss30: () => {
    const lossy = seeded("loss");
    return run("loss", 400, alternate, { fate: () => (lossy(1)[0] < 77 ? "lost" : "now") });
  },
  reordering: () => {
    const reorder = seeded("reorder");
    return run("reorder", 200, alternate, {
      fate: () => (reorder(1)[0] < 96 ? "later" : "now"),
      release: (held, i) => held.filter(h => i - h.step >= 1 + (reorder(1)[0] % 4)),
    });
  },
  crossingEMixes: () =>
    run("crossE", 16, i => CROSSING_SENDERS[i], {
      fate: i => (i === 12 || i === 14 ? "later" : "now"),
      release: (held, i) => (i === 14 ? held : []),
    }),
  replay: () => run("replay", 30, alternate, { fate: i => (i === 9 ? "twice" : "now") }),
  macForged: () =>
    run("mac", 24, alternate, {
      tamper: (from, b) => {
        if (from !== "responder" || b.kind !== PQ_KIND.C2) return b;
        const chunk = b.chunk.slice();
        chunk[130] ^= 0x01;
        return { ...b, chunk };
      },
    }),
  neverC2: () =>
    run("stall", 2 * PQ_STALL_ROUND_TRIPS + 4, alternate, {
      tamper: (from, b) =>
        from === "responder" && b.kind === PQ_KIND.C2
          ? { epoch: b.epoch, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) }
          : b,
    }),
  door: () => {
    let n = 0;
    let rSends = 0;
    return run("door", 21, i => (i < 14 ? alternate(i) : "responder"), {
      tamper: (from, b) =>
        from === "responder" && ++rSends > 7 && n < 7
          ? { epoch: 2, kind: PQ_KIND.KEY, index: n, chunk: core.rsEncode(rogueKey(), n++) }
          : b,
    });
  },
  noticeBeforeC2: () =>
    run("noticeEarly", 14, i => (i < 13 ? alternate(i) : "initiator"), {
      tamper: (from, b) =>
        from === "initiator" && b.kind === PQ_KIND.KEY && b.index === 7
          ? { epoch: 2, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) }
          : b,
    }),
  c2PadEarly: () =>
    run("c2early", 5, i => (i < 4 ? alternate(i) : "responder"), {
      tamper: (from, b) => {
        if (from !== "responder" || b.kind !== PQ_KIND.C1 || b.index !== 2) return b;
        const chunk = new Uint8Array(192);
        chunk[180] = 1;
        return { epoch: 1, kind: PQ_KIND.C2, index: 0, chunk };
      },
    }),
  crossingGated: () =>
    run(
      "crossGated",
      19,
      i =>
        [...CROSSING_SENDERS.slice(0, 15), "responder", "responder", "initiator", "responder"][
          i
        ] as SessionRole,
      {
        fate: i => (i === 12 || i === 14 || i === 15 ? "later" : "now"),
        release: (held, i) =>
          i === 14
            ? held.filter(h => h.step === 12)
            : i === 15
              ? held.filter(h => h.step === 14)
              : i === 16
                ? held.filter(h => h.step === 15)
                : [],
      },
    ),
};
/** The scenarios whose refusals are the point (the braid spec pins them). */
const REFUSING: Scenario[] = ["replay", "door", "noticeBeforeC2"];
type Scenario = keyof typeof SCENARIOS;
const results = new Map<Scenario, Run>();
const result = (s: Scenario) => {
  if (!results.has(s)) results.set(s, SCENARIOS[s]());
  return results.get(s)!;
};

const mixOf = (r: Run, epoch: number) => r.messages.findIndex(m => m.header.mixEpoch === epoch) + 1;
const firstKeyOf = (r: Run, epoch: number) =>
  r.messages.findIndex(m => m.header.pq.epoch === epoch && m.header.pq.kind === PQ_KIND.KEY) + 1;

function expectRootsAgree(r: Run): number {
  let shared = 0;
  for (const [chain, root] of r.I.roots) {
    if (r.R.roots.has(chain)) {
      // MUTATION: x not mixed on one side, or mixed under another epoch — the roots split.
      expect({ chain, root: r.R.roots.get(chain) }).toEqual({ chain, root });
      shared += 1;
    }
  }
  return shared;
}

/**
 * A step without what is not the braid's: a C2's chunk name (its mac_e names the session
 * id, which differs from the braid spec's) and the stand-in's second reading of a replayed block.
 */
const sansC2 = (step: string) =>
  step.replace(/(C2\d+):[0-9a-f]{8}/g, "$1").replace(/\+module:[a-z-]+/g, "");

describe("V6 through the real ratchet", () => {
  it("every scenario: all delivered, one block per message, every state through the codec", () => {
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      const r = result(s);
      expect({ s, blocksNotOne: r.checks.blocksNotOne }).toEqual({ s, blocksNotOne: 0 });
      expect({ s, codecBroken: r.checks.codecBroken }).toEqual({ s, codecBroken: 0 });
      expect(r.checks.statesChecked).toBeGreaterThan(0);
      if (REFUSING.includes(s)) continue;
      // MUTATION: a rule of the ratchet that refuses an honest message (a mix_epoch
      // checked on the wrong chain, a late message's block read as a turn).
      expect({ s, refused: r.steps.filter(x => x.includes("refused")) }).toEqual({
        s,
        refused: [],
      });
    }
  });

  it("the braid behaves through the ratchet exactly as through the braid spec's stand-in, all twelve scripts", () => {
    const pinned = JSON.parse(fs.readFileSync(BRAID_FILE, "utf8")) as {
      scenarios: Record<string, { steps: string[] }>;
    };
    expect(Object.keys(SCENARIOS).sort()).toEqual(Object.keys(pinned.scenarios).sort());
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      // MUTATION: a mix_epoch the ratchet carries that is not the braid's, a block
      // dropped, sent twice or read before its turn — a step moves.
      expect({ s, steps: result(s).steps.map(sansC2) }).toEqual({
        s,
        steps: pinned.scenarios[s].steps.map(sansC2),
      });
    }
  });

  it("strict alternation: epoch 1 mixed at the 15th message, epoch 2 at the 30th; the roots agree", () => {
    const r = result("strictAlternation");
    expect(mixOf(r, 1)).toBe(15);
    expect(firstKeyOf(r, 2)).toBe(16);
    expect(mixOf(r, 2)).toBe(30);
    expect(expectRootsAgree(r)).toBeGreaterThan(40);
  });

  it("bursts, 30% loss, reordering and the E-mixes-first crossing: the roots agree", () => {
    expect(mixOf(result("bursts"), 1)).toBe(14);
    expectRootsAgree(result("bursts"));
    for (const s of ["loss30", "reordering"] as Scenario[]) {
      expect(result(s).I.state.braid.lastMixed).toBeGreaterThanOrEqual(2);
      expectRootsAgree(result(s));
    }
    const crossing = result("crossingEMixes");
    expect(crossing.R.state.braid.lastMixed).toBe(1);
    expect(expectRootsAgree(crossing)).toBeGreaterThan(2);
  });

  it("a replayed message is refused `replayed`, and the braid does not move", () => {
    const r = result("replay");
    // MUTATION: the skipped/used key not consumed — the message opens twice.
    expect(r.steps[9]).toContain("ok+refused:replayed");
    expect(mixOf(r, 1)).toBe(15);
  });

  it("the stall, the door, the early notice and the early C2 through the ratchet", () => {
    const stall = result("neverC2");
    expect(stall.I.state.braid.lastMixed).toBe(0);
    expect(stall.steps.filter(x => x.includes("refused"))).toEqual([]);
    // D5 (rule R): the ratchet's turns are the braid's round trips — K(1) has opened R's
    // 32nd chain answering one of its own at the 64th message, as through the braid spec's stand-in.
    // MUTATION: `mixForTurn` not called on a turn (the send chain's epoch never set), or a
    // turn not handed to the braid — never stalled.
    expect(stall.firstStall).toBe(2 * PQ_STALL_ROUND_TRIPS);
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      if (s !== "neverC2") expect({ s, stall: result(s).firstStall }).toEqual({ s, stall: null });
    }
    // MUTATION: a braid refusal answered after the body is ignored — the door lets KEY in.
    expect(result("door").steps.filter(x => x.includes("refused:pq-kind"))).toHaveLength(7);
    expect(result("noticeBeforeC2").steps.filter(x => x.includes("refused:pq-kind"))).toHaveLength(
      1,
    );
    expect(result("c2PadEarly").I.state.braid.failed).toBe("pq-chunk-malformed");
    expect(expectRootsAgree(result("crossingGated"))).toBeGreaterThan(2);
  });

  it("a forged mac_e: delivered, the failure named, never mixed, the roots agree", () => {
    const r = result("macForged");
    expect(r.I.state.braid.failed).toBe("pq-epoch-confirmation-failed");
    expect(r.messages.some(m => m.header.mixEpoch !== 0)).toBe(false);
    expectRootsAgree(r);
  });

  it("is pinned: every step, the roots of every chain, the V5 header", () => {
    const built: Record<string, unknown> = {};
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      const r = result(s);
      built[s] = {
        steps: r.steps,
        roots: Object.fromEntries(r.I.roots),
        responderRoots: Object.fromEntries(r.R.roots),
      };
    }
    const file = {
      _about:
        "V5 and V6 through the real ratchet, suite 2. `header`: a version-3 header, its 326-byte plaintext and its 366 sealed bytes under `key` and `nonce`. `aead`: the body's key and nonce for `messageKey` under that header (HKDF-SHA256, ikm = the message key, salt = SHA-256(header plaintext), info = 'anchat-msg-aead-s2-v1', 56 bytes, key = 0–31, nonce = 32–55). `message`: one whole message, its sealed header (`header.sealed`) and its body, XSalsa20-Poly1305 under `aead`, opening to `plaintext` (UTF-8). `scenarios`: all twelve of the braid vectors' scripts (tests/vectors/suite2-braid.json: same senders, fates and seeded ML-KEM randomness) played by two suite-2 sessions (sessionFromHandshakeS2, RK0 = 0x5a×32, header keys initialHeaderKeys(RK0); the responder's handshake ratchet key and each side's fresh ratchet keys are X25519 keys from SHA-256(label ':spk' / ':freshI' / ':freshR' ':' n)); `steps` as theirs (a C2's chunk differs: its mac_e names sessionIdFrom(RK0)); `roots` and `responderRoots`: each side's root key after the turn onto each chain. A block a script tampers with is written by the sender (header and body sealed together, C15). Written by tests/specs/ratchet-session-s2.test.ts.",
      header: headerVector(),
      ...messageVector(),
      scenarios: built,
    };
    if (process.env.WRITE_SUITE2_RATCHET_VECTORS === "1") {
      fs.writeFileSync(FILE, JSON.stringify(file, null, 2) + "\n");
    }
    // MUTATION: any change to the header layout, the root turn, the mixing rule or a
    // schedule moves a byte, a step or a root.
    expect(JSON.parse(fs.readFileSync(FILE, "utf8"))).toEqual(file);
  });
});

// ---------------------------------------------------------------------------
// The ratchet's own suite-2 rules.

describe("the ratchet's suite-2 rules", () => {
  it("erases x after every root turn, a mixed epoch's included", () => {
    mockRootCalls.length = 0;
    run("erase", 32, alternate);
    const mixed = mockRootCalls.filter(c => c.mixEpoch > 0);
    // Both sides turn on epoch 1's chain (sender and receiver), and so on.
    expect(mixed.length).toBeGreaterThanOrEqual(2);
    for (const c of mixed) expect(c.xAtCall).not.toBe("00".repeat(32));
    // MUTATION: x.fill(0) dropped from the root turn — the epoch secret outlives it.
    for (const c of mockRootCalls) expect(c.x.every(b => b === 0)).toBe(true);
    // MUTATION: dh_out not erased — as secret as x for the new root.
    for (const c of mockRootCalls) expect(c.dh.every(b => b === 0)).toBe(true);
  });

  it("erases every x the braid hands out, on a refused turn too", () => {
    mockXs.length = 0;
    const r = run("eraseRefused", 14, alternate);
    // I's 15th message mixes epoch 1; its sender writes PN = 50 000 on it.
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.I, checks, 14);
    expect(m.header.mixEpoch).toBe(1);
    const forged = rewrite(m, h => ({ ...h, previousChainLength: 50_000 }), true);
    mockXs.length = 0;
    expect(deliver(r.R, forged)).toMatchObject({ ok: false, reason: "skip-refused" });
    const accepted = mockXs.filter(c => c.from === "acceptTurn");
    expect(accepted).toHaveLength(1);
    expect(accepted[0].atCall).not.toBe("00".repeat(32));
    // MUTATION: x left unwiped when the PN skip is refused before the DH.
    for (const c of mockXs) expect(c.x.every(b => b === 0)).toBe(true);
    // The genuine message still mixes, and every copy is wiped.
    expect(deliver(r.R, m).ok).toBe(true);
    for (const c of mockXs) expect(c.x.every(b => b === 0)).toBe(true);
  });

  it("the handshake's chain carries mix_epoch 0, and a first chain naming another is refused", () => {
    const { I, R } = pairOf("first");
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(I, checks, 0);
    expect(m.header.mixEpoch).toBe(0);
    const forged = { ...m, header: { ...m.header, mixEpoch: 1 } };
    forged.message = {
      ...m.message,
      header: sealHeaderS2(forged.header, initialHeaderKeys(RK0).initiatorToResponder),
    };
    // MUTATION: the first chain read as a turn — mix_epoch 1 reaches acceptTurn.
    expect(deliver(R, forged)).toEqual({ ok: false, reason: "pq-mix-refused" });
    expect(deliver(R, m).ok).toBe(true);
  });

  it("every message of a chain carries the chain's mix_epoch, a late one from skipped keys included", () => {
    const r = run("chainMix", 4, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    // I's chain 3 (a turn, mix 0): two messages; the second claims mix 1.
    const first = send(r.I, checks, 4);
    const second = send(r.I, checks, 5);
    const headerKey = r.I.state.send!.headerKey;
    // A sender that writes another mix_epoch (header and body sealed together).
    const forge = (m: Sent, mixEpoch: number): Sent => rewrite(m, h => ({ ...h, mixEpoch }), true);
    // `second` is the first seen of the chain: a turn, whose mix_epoch keys the root
    // and so is read before the body can be (acceptTurn refuses it on the header key).
    expect(deliver(r.R, forge(second, 1))).toEqual({ ok: false, reason: "pq-mix-refused" });
    expect(deliver(r.R, second).ok).toBe(true);
    const next = send(r.I, checks, 5);
    // One that holds the header key alone: the body no longer opens.
    expect(
      deliver(
        r.R,
        rewrite(next, h => ({ ...h, mixEpoch: 1 }), false),
      ),
    ).toEqual({
      ok: false,
      reason: "bad-body",
    });
    // MUTATION: the chain's mix_epoch not compared on a later message of the chain.
    expect(deliver(r.R, forge(next, 1))).toEqual({ ok: false, reason: "pq-mix-refused" });
    expect(deliver(r.R, next).ok).toBe(true);
    expect(
      deliver(
        r.R,
        rewrite(first, h => ({ ...h, mixEpoch: 1 }), false),
      ),
    ).toEqual({
      ok: false,
      reason: "bad-body",
    });
    // `first` now opens from skipped keys: held to the chain's mix_epoch too.
    expect(deliver(r.R, forge(first, 1))).toEqual({ ok: false, reason: "pq-mix-refused" });
    // A third, held back while both sides turn: R reads it on a RETIRED chain.
    const third = send(r.I, checks, 6);
    expect(deliver(r.I, send(r.R, checks, 7)).ok).toBe(true);
    expect(deliver(r.R, send(r.I, checks, 8)).ok).toBe(true);
    expect(r.R.state.retiredReceiveHeaderKeys[0].headerKey).toEqual(headerKey);
    // MUTATION: a retired chain's mix_epoch not compared — a late message rewrites it.
    expect(deliver(r.R, forge(third, 1))).toEqual({ ok: false, reason: "pq-mix-refused" });
    expect(deliver(r.R, third).ok).toBe(true);
    expect(deliver(r.R, first).ok).toBe(true);
  });

  it("a block the braid refuses refuses the message, and nothing moves", () => {
    const r = run("refusal", 3, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.R, checks, 3, b => ({ ...b, epoch: b.epoch + 2 }));
    // MUTATION: the braid's refusal ignored — the body opens and the chain moves.
    expect(deliver(r.I, m)).toEqual({ ok: false, reason: "pq-epoch-ahead" });
  });

  it("a late message from skipped keys whose block the braid refuses is refused", () => {
    const r = run("lateRefusal", 4, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const early = send(r.I, checks, 4, b => ({ ...b, epoch: b.epoch + 2 }));
    const later = send(r.I, checks, 5);
    expect(deliver(r.R, later).ok).toBe(true);
    // MUTATION: fromBuffer ignores the braid's answer — the late message is delivered.
    expect(deliver(r.R, early)).toEqual({ ok: false, reason: "pq-epoch-ahead" });
  });

  it("keeps five chains moved past, never more", () => {
    const r = run("retired", 24, alternate);
    // MUTATION: the retired list kept to another bound.
    expect(r.I.state.retiredReceiveHeaderKeys).toHaveLength(5);
    expect(r.R.state.retiredReceiveHeaderKeys).toHaveLength(5);
  });

  it("a session that only receives (a retired one) never stalls: no turn of ours, no round trip", () => {
    // After 20 in alternation I stops sending; R sends 100 more on its one chain (the
    // ratchet takes no second turn onto a chain of I's it has not answered).
    const who = (i: number) => (i < 20 ? alternate(i) : "responder");
    const r = run("receive-only", 120, who);
    const at20 = run("receive-only", 20, who);
    // MUTATION: a round trip counted per message read — I stalled after 32 of R's.
    expect(r.firstStall).toBeNull();
    expect(r.I.state.braid.epoch).toBe(at20.I.state.braid.epoch);
    expect(r.I.state.braid.roundTripsInEpoch).toBe(at20.I.state.braid.roundTripsInEpoch);
    expect(r.steps.filter(x => x.includes("refused"))).toEqual([]);
  });

  it("a responder never sends first: its first chain is a turn", () => {
    const { I, R } = pairOf("respFirst");
    const early = { ...R.state, peerRatchetPublic: I.state.ourKeys!.x25519Public };
    const kp = nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(3));
    // MUTATION: the first chain decided by `receive === null` alone — the responder
    // opens a chain from RK0 as the initiator does.
    expect(() =>
      encryptS2(
        early,
        new Uint8Array([1]),
        { x25519Secret: kp.secretKey, x25519Public: kp.publicKey },
        R.crypto,
        NOW,
      ),
    ).toThrow(/a responder sends only after it has received/);
  });

  it("the session id is sessionIdFrom(RK0)'s 8 bytes, and the braid's role is the session's", () => {
    const { I, R } = pairOf("id");
    expect(I.state.sessionId).toBe(sessionIdFrom(RK0));
    // MUTATION: the braid keyed on another id — every mac_e differs from the peer's.
    expect(hex(I.state.braid.sessionId)).toBe(sessionIdFrom(RK0));
    expect(hex(sessionIdBytes(R.state.sessionId))).toBe(R.state.sessionId);
    expect([I.state.braid.role, R.state.braid.role]).toEqual(["initiator", "responder"]);
    expect(() => sessionIdBytes("ABCDEF0123456789")).toThrow(/16 lowercase hex/);
  });
});

// ---------------------------------------------------------------------------
// The header bound to the body, the body before the block, and
// a header that opens and does not parse.

describe("the header is bound to the body: a header key alone rewrites nothing", () => {
  /** R's genuine C2 message (its 7th), sealed after 13 messages of strict alternation. */
  function atC2() {
    const r = run("bound", 13, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.R, checks, 13);
    expect(m.header.pq.kind).toBe(PQ_KIND.C2);
    return { r, m };
  }

  it("a rewritten PQ block, one pad bit, or PN on a genuine message no longer opens", () => {
    const { r, m } = atC2();
    const flip = (at: number) => (h: RatchetHeaderS2) => {
      const chunk = h.pq.chunk.slice();
      chunk[at] ^= 0x01;
      return { ...h, pq: { ...h.pq, chunk } };
    };
    // MUTATION: the body's AEAD not salted with the header — each of these is delivered,
    // the braid fails by name (pad), splits in silence (stream) or the chain is rewritten (PN).
    expect(deliver(r.I, rewrite(m, flip(180), false))).toEqual({ ok: false, reason: "bad-body" });
    expect(deliver(r.I, rewrite(m, flip(5), false))).toEqual({ ok: false, reason: "bad-body" });
    expect(
      deliver(
        r.I,
        rewrite(m, h => ({ ...h, pq: { ...h.pq, kind: PQ_KIND.C1 } }), false),
      ),
    ).toEqual({ ok: false, reason: "bad-body" });
    expect(
      deliver(
        r.I,
        rewrite(m, h => ({ ...h, previousChainLength: h.previousChainLength + 3 }), false),
      ),
    ).toEqual({ ok: false, reason: "bad-body" });
    expect(
      deliver(
        r.I,
        rewrite(m, h => ({ ...h, senderDeviceId: "someone-else" }), false),
      ),
    ).toEqual({ ok: false, reason: "bad-body" });
    // The genuine message opens and the epoch completes as it should.
    expect(deliver(r.I, m)).toMatchObject({ ok: true });
    expect(r.I.state.braid.failed).toBeNull();
    expect(r.I.state.braid.unmixed?.epoch).toBe(1);
  });

  it("PN rewritten on a genuine turn stores nothing and loses nothing", () => {
    const r = run("boundPN", 4, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const late = send(r.I, checks, 4);
    const turnOn = send(r.R, checks, 5);
    void late;
    // R's turn says PN; an attacker with the turn's header key writes 20 000.
    const forged = rewrite(turnOn, h => ({ ...h, previousChainLength: 20_000 }), false);
    expect(deliver(r.I, forged)).toEqual({ ok: false, reason: "bad-body" });
    expect(r.I.state.skipped).toHaveLength(0);
    expect(deliver(r.I, turnOn).ok).toBe(true);
  });

  it("the body key is HKDF(message key, SHA-256(header plaintext)), never suite 1's", () => {
    const mk = new Uint8Array(32).fill(9);
    const plain = headerPlaintextS2(V5_HEADER);
    const a = messageAeadS2(mk, plain);
    const material = core.hkdfSha256(
      mk,
      core.sha256(plain),
      new TextEncoder().encode("anchat-msg-aead-s2-v1"),
      56,
    );
    expect([hex(a.key), hex(a.nonce)]).toEqual([
      hex(material.slice(0, 32)),
      hex(material.slice(32)),
    ]);
    const other = plain.slice();
    other[50] ^= 1;
    expect(hex(messageAeadS2(mk, other).key)).not.toBe(hex(a.key));
  });
});

describe("which refusals the peer wrote: `authenticated`", () => {
  const refusal = (p: Side, m: Sent) => {
    const res = decryptS2(p.state, m.message, p.crypto, clock);
    return res.ok ? res : { reason: res.reason, authenticated: res.authenticated };
  };

  it("true only once the body opened: a later message's mix_epoch, the braid's own refusals", () => {
    const r = run("authFlags", 4, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const first = send(r.I, checks, 4);
    const second = send(r.I, checks, 5);
    // A turn's mix_epoch: the header key's word alone.
    // MUTATION: every refusal marked authenticated — the replacement path blames the peer for what a
    // stale header key wrote.
    expect(
      refusal(
        r.R,
        rewrite(first, h => ({ ...h, mixEpoch: 3 }), true),
      ),
    ).toEqual({
      reason: "pq-mix-refused",
      authenticated: false,
    });
    expect(deliver(r.R, first).ok).toBe(true);
    // A later message of the chain, its mix_epoch judged after the body opened.
    expect(
      refusal(
        r.R,
        rewrite(second, h => ({ ...h, mixEpoch: 3 }), true),
      ),
    ).toEqual({
      reason: "pq-mix-refused",
      authenticated: true,
    });
    // The braid's own refusal of a block the sender wrote.
    expect(
      refusal(
        r.R,
        rewrite(second, h => ({ ...h, pq: { ...h.pq, epoch: h.pq.epoch + 2 } }), true),
      ),
    ).toEqual({ reason: "pq-epoch-ahead", authenticated: true });
    // The same block under the header key alone: the body is what fails.
    expect(
      refusal(
        r.R,
        rewrite(second, h => ({ ...h, pq: { ...h.pq, epoch: h.pq.epoch + 2 } }), false),
      ),
    ).toEqual({ reason: "bad-body", authenticated: false });
    // The layout, and PN / N past the bound: before any key is derived.
    expect(
      refusal(
        r.R,
        rewriteBytes(second, p => ((p[55] = 1), p)),
      ),
    ).toEqual({
      reason: "pq-block-malformed",
      authenticated: false,
    });
    expect(
      refusal(
        r.R,
        rewrite(second, h => ({ ...h, messageNumber: 60_000 }), true),
      ),
    ).toMatchObject({
      reason: "skip-refused",
      authenticated: false,
    });
    expect(deliver(r.R, second).ok).toBe(true);
  });

  it("a message with no body is refused by name, never thrown", () => {
    const r = run("noBody", 2, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.I, checks, 2);
    const noBody = { header: m.message.header } as unknown as Sent["message"];
    // MUTATION: the body read as it comes — a TypeError out of decryptS2.
    expect(decryptS2(r.R.state, noBody, r.R.crypto, clock)).toEqual({
      ok: false,
      reason: "body-missing",
      authenticated: false,
    });
    expect(deliver(r.R, m).ok).toBe(true);
  });
});

describe("the body is authenticated before the braid reads the block", () => {
  it("a forged body under a known header key: bad-body, no ML-KEM work, no braid refusal named", () => {
    const r = run("forgedBody", 2, alternate);
    let calls = 0;
    r.R.crypto = {
      ...r.R.crypto,
      encapsulate1: h => {
        calls += 1;
        return braidCoreCrypto.encapsulate1(h);
      },
      decapsulate: (...a) => {
        calls += 1;
        return braidCoreCrypto.decapsulate(...a);
      },
    };
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.I, checks, 2);
    const garbage = {
      ...m,
      message: { ...m.message, body: new Uint8Array(m.message.body.length) },
    };
    // A block the braid would refuse, under the header key, with a body nobody wrote.
    const ahead = rewrite(garbage, h => ({ ...h, pq: { ...h.pq, epoch: h.pq.epoch + 2 } }), false);
    // MUTATION: receiveMessage before the body — `pq-epoch-ahead`, named for a message
    // the peer never wrote.
    expect(deliver(r.R, ahead)).toEqual({ ok: false, reason: "bad-body" });
    expect(deliver(r.R, garbage)).toEqual({ ok: false, reason: "bad-body" });
    expect(calls).toBe(0);
  });
});

describe("a header that opens and does not parse is a refusal by name", () => {
  function opened() {
    const r = run("malformed", 3, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    return { r, m: send(r.I, checks, 3) };
  }
  const at = (i: number, v: number) => (p: Uint8Array) => ((p[i] = v), p);

  it("each shape: named, the state unchanged, never a throw", () => {
    const { r, m } = opened();
    const cases: Array<[string, (p: Uint8Array) => Uint8Array, string]> = [
      ["reserved byte", at(55, 1), "pq-block-malformed"],
      ["kind 4", at(54, 4), "pq-block-malformed"],
      ["chunk length", p => (new DataView(p.buffer).setUint32(58, 191), p), "pq-block-malformed"],
      ["pad", at(325, 1), "header-malformed"],
      ["version 4", at(0, 4), "header-malformed"],
      ["suite 0", at(1, 0), "header-malformed"],
      ["trailing byte", p => new Uint8Array([...p, 0]), "header-malformed"],
      ["suite 9", at(1, 9), "suite-unsupported"],
      ["version 2", at(0, 2), "suite-mismatch"],
    ];
    for (const [name, edit, reason] of cases) {
      const bad = rewriteBytes(m, edit);
      // MUTATION: the parser's error rethrown — the delivery pipeline stops the page.
      expect({ name, got: deliver(r.R, bad) }).toEqual({ name, got: { ok: false, reason } });
      // Opened under the session's key and does not parse: the third answer, as suite 1's,
      // never "ours" (a session awaiting its proof would be blamed).
      expect(recognisesHeaderS2(r.R.state, bad.message)).toBe("ours-malformed");
    }
    // A `none` block that carries an index.
    const none = rewrite(
      m,
      h => ({
        ...h,
        pq: { epoch: h.pq.epoch, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) },
      }),
      false,
    );
    expect(deliver(r.R, rewriteBytes(none, at(57, 1)))).toEqual({
      ok: false,
      reason: "pq-block-malformed",
    });
    expect(deliver(r.R, m).ok).toBe(true);
  });

  it("a turn naming a small-order ratchet key: ratchet-key-invalid, never a throw", () => {
    const { r } = opened();
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const turn = send(r.R, checks, 4);
    const zero = rewrite(turn, h => ({ ...h, ratchetPublic: new Uint8Array(32) }), true);
    // MUTATION: agree's refusal thrown through decryptS2.
    expect(deliver(r.I, zero)).toEqual({ ok: false, reason: "ratchet-key-invalid" });
    expect(deliver(r.I, turn).ok).toBe(true);
  });

  it("a small-order key on the turn that mixes epoch 1: refused, and its x erased", () => {
    const r = run("smallOrderMix", 14, alternate);
    const checks: Checks = { blocksNotOne: 0, codecBroken: 0, statesChecked: 0 };
    const m = send(r.I, checks, 14);
    expect(m.header.mixEpoch).toBe(1);
    const zero = rewrite(m, h => ({ ...h, ratchetPublic: new Uint8Array(32) }), true);
    mockXs.length = 0;
    expect(deliver(r.R, zero)).toEqual({ ok: false, reason: "ratchet-key-invalid" });
    const accepted = mockXs.filter(c => c.from === "acceptTurn");
    expect(accepted).toHaveLength(1);
    expect(accepted[0].atCall).not.toBe("00".repeat(32));
    // MUTATION: x not erased when the DH refuses on a received turn (C-4's exact case).
    // (Its twin on the send path, d05, is unreachable: a peer ratchet key is committed
    // only after a DH with it succeeded, so no state the module makes sends to one.)
    for (const c of mockXs) expect(c.x.every(b => b === 0)).toBe(true);
    expect(deliver(r.R, m).ok).toBe(true);
  });

  it("recognisesHeaderS2 answers suite 1's three values and never throws", () => {
    const { r, m } = opened();
    expect(recognisesHeaderS2(r.R.state, m.message)).toBe("ours");
    expect(recognisesHeaderS2(r.I.state, m.message)).toBe("not-ours");
    expect(recognisesHeaderS2(r.R.state, { header: new Uint8Array(3), body: m.message.body })).toBe(
      "not-ours",
    );
    expect(
      recognisesHeaderS2(r.R.state, { header: "x" as unknown as Uint8Array, body: m.message.body }),
    ).toBe("not-ours");
  });
});

// ---------------------------------------------------------------------------
// V5: the version-3 header.

const V5_KEY = new Uint8Array(32).fill(0x33);
const V5_NONCE = new Uint8Array(24).fill(0x44);
const V5_HEADER: RatchetHeaderS2 = {
  suite: 2,
  ratchetPublic: new Uint8Array(32).fill(0x11),
  previousChainLength: 7,
  messageNumber: 3,
  mixEpoch: 2,
  pq: {
    epoch: 3,
    kind: PQ_KIND.KEY,
    index: 0x0102,
    chunk: Uint8Array.from({ length: 192 }, (_, i) => i),
  },
  senderDeviceId: "device-v5",
};

function plaintextOf(sealed: Uint8Array, key = V5_KEY): Uint8Array {
  return secretboxOpen(key, sealed.slice(0, 24), sealed.slice(24));
}
const reseal = (plain: Uint8Array, key = V5_KEY) =>
  new Uint8Array([...V5_NONCE, ...secretboxSeal(key, V5_NONCE, plain)]);

function headerVector() {
  const plain = plaintextOf(sealHeaderS2(V5_HEADER, V5_KEY));
  return {
    key: hex(V5_KEY),
    nonce: hex(V5_NONCE),
    fields: {
      ratchetPublic: hex(V5_HEADER.ratchetPublic),
      previousChainLength: V5_HEADER.previousChainLength,
      messageNumber: V5_HEADER.messageNumber,
      mixEpoch: V5_HEADER.mixEpoch,
      pq: { ...V5_HEADER.pq, chunk: hex(V5_HEADER.pq.chunk) },
      senderDeviceId: V5_HEADER.senderDeviceId,
    },
    plaintext: hex(plain),
    sealed: hex(reseal(plain)),
  };
}

/** One whole suite-2 message under V5's header: its body key, nonce and bytes. */
const V5_MESSAGE_KEY = new Uint8Array(32).fill(0x09);
const V5_TEXT = "suite 2, header bound to body";
function messageVector() {
  const plain = plaintextOf(sealHeaderS2(V5_HEADER, V5_KEY));
  const aead = messageAeadS2(V5_MESSAGE_KEY, plain);
  return {
    aead: { messageKey: hex(V5_MESSAGE_KEY), key: hex(aead.key), nonce: hex(aead.nonce) },
    message: {
      header: hex(reseal(plain)),
      body: hex(secretboxSeal(aead.key, aead.nonce, new TextEncoder().encode(V5_TEXT))),
      plaintext: V5_TEXT,
    },
  };
}

describe("C15 pinned: the body key and one whole message", () => {
  const pinned = () =>
    JSON.parse(fs.readFileSync(FILE, "utf8")) as ReturnType<typeof messageVector> & {
      header: { plaintext: string };
    };

  it("the body key and nonce are RFC 5869 HKDF over the header, as an independent HKDF says", () => {
    const v = pinned();
    // node:crypto's HKDF, not the core's: the derivation as both ends must compute it.
    const material = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(v.aead.messageKey, "hex"),
        crypto.createHash("sha256").update(Buffer.from(v.header.plaintext, "hex")).digest(),
        Buffer.from("anchat-msg-aead-s2-v1"),
        56,
      ),
    );
    // MUTATION: another salt, label or split — the pinned key and nonce move.
    expect([v.aead.key, v.aead.nonce]).toEqual([
      material.subarray(0, 32).toString("hex"),
      material.subarray(32).toString("hex"),
    ]);
  });

  it("the pinned message opens: its header under V5's key, its body under the header it came with", () => {
    const v = pinned();
    const opened = openHeaderS2(new Uint8Array(Buffer.from(v.message.header, "hex")), [V5_KEY])!;
    expect(opened.header).toEqual(V5_HEADER);
    const aead = messageAeadS2(
      new Uint8Array(Buffer.from(v.aead.messageKey, "hex")),
      opened.plaintext,
    );
    expect(
      new TextDecoder().decode(
        secretboxOpen(aead.key, aead.nonce, new Uint8Array(Buffer.from(v.message.body, "hex"))),
      ),
    ).toBe(v.message.plaintext);
  });
});

describe("V5: the version-3 header", () => {
  it("is 326 bytes in the clear and 366 sealed, the wire size of suite 2", () => {
    const sealed = sealHeaderS2(V5_HEADER, V5_KEY);
    expect(HEADER_PLAINTEXT_BYTES_S2).toBe(326);
    // MUTATION: a field added or resized — the sealed header is not suite 2's wire size.
    expect(sealed.length).toBe(SEALED_HEADER_BYTES_S2);
    expect(SEALED_HEADER_BYTES_S2).toBe(WIRE_SEALED_HEADER_BYTES[2]);
    // Whatever the block carries, the same size.
    const none = sealHeaderS2(
      { ...V5_HEADER, pq: { epoch: 1, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) } },
      V5_KEY,
    );
    expect(none.length).toBe(366);
    expect(openHeaderS2(sealed, [new Uint8Array(32), V5_KEY])).toEqual({
      header: V5_HEADER,
      keyIndex: 1,
      plaintext: plaintextOf(sealed),
    });
  });

  it("lays the fields out as the version-3 header has them", () => {
    const plain = plaintextOf(sealHeaderS2(V5_HEADER, V5_KEY));
    const view = new DataView(plain.buffer, plain.byteOffset);
    expect([plain[0], plain[1]]).toEqual([3, 2]);
    expect(view.getUint32(2)).toBe(32);
    expect(plain.slice(6, 38)).toEqual(V5_HEADER.ratchetPublic);
    expect([
      view.getUint32(38),
      view.getUint32(42),
      view.getUint32(46),
      view.getUint32(50),
    ]).toEqual([7, 3, 2, 3]);
    expect([plain[54], plain[55], view.getUint16(56)]).toEqual([PQ_KIND.KEY, 0, 0x0102]);
    expect(view.getUint32(58)).toBe(192);
    expect(plain.slice(62, 254)).toEqual(V5_HEADER.pq.chunk);
    expect(view.getUint32(254)).toBe(9);
    expect(new TextDecoder().decode(plain.slice(258, 267))).toBe("device-v5");
    expect(plain.length).toBe(326);
    expect(openHeaderS2(reseal(plain), [V5_KEY])!.header).toEqual(V5_HEADER);
  });

  const refused = (edit: (p: Uint8Array) => Uint8Array, base = V5_HEADER) => {
    const plain = plaintextOf(sealHeaderS2(base, V5_KEY));
    return () => openHeaderS2(reseal(edit(plain.slice())), [V5_KEY]);
  };
  const set = (at: number, v: number) => (p: Uint8Array) => ((p[at] = v), p);
  const NONE_HEADER: RatchetHeaderS2 = {
    ...V5_HEADER,
    pq: { epoch: 1, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) },
  };

  it("holds the version and the suite to one pair: crossed is a suite mismatch, unknown is named", () => {
    // MUTATION: the version not tied to the suite — a v2 layout read with suite 2's parser.
    expect(refused(set(0, 2))).toThrow(SuiteMismatchError);
    expect(refused(set(1, 1))).toThrow(SuiteMismatchError);
    expect(refused(set(1, 9))).toThrow(UnsupportedSuiteError);
    expect(refused(set(0, 4))).toThrow(/unsupported header version 4/);
  });

  it("refuses the reserved byte, an unknown kind, and a `none` that carries anything", () => {
    // MUTATION: each check removed — a header no honest sender writes is read.
    expect(refused(set(55, 1))).toThrow(/reserved byte/);
    expect(refused(set(54, 4))).toThrow(/pq_kind 4/);
    expect(refused(set(57, 1), NONE_HEADER)).toThrow(/`none` block/);
    expect(refused(set(100, 1), NONE_HEADER)).toThrow(/`none` block/);
    expect(() =>
      sealHeaderS2({ ...NONE_HEADER, pq: { ...NONE_HEADER.pq, index: 1 } }, V5_KEY),
    ).toThrow(/`none` block/);
  });

  it("refuses a chunk not 192 bytes, a non-zero pad, a trailing byte and a truncation", () => {
    const len = (n: number) => (p: Uint8Array) => (new DataView(p.buffer).setUint32(58, n), p);
    // MUTATION: the chunk's length taken from the field — a short chunk shifts every field after it.
    expect(refused(len(191))).toThrow();
    expect(refused(set(325, 1))).toThrow(/pad is not zero/);
    expect(refused(p => new Uint8Array([...p, 0]))).toThrow();
    expect(refused(p => p.slice(0, 325))).toThrow();
  });

  it("each suite's header is refused by the other suite's parser as a mismatch, never as unknown", () => {
    const v3 = sealHeaderS2(V5_HEADER, V5_KEY);
    // MUTATION: suite 1's parser reads version 3 as an unknown version.
    expect(() => openHeader(v3, [V5_KEY])).toThrow(SuiteMismatchError);
    const v2 = sealHeader(
      {
        suite: 1,
        ratchetPublic: new Uint8Array(32).fill(1),
        mlkemRatchetPublic: new Uint8Array(1184).fill(2),
        kemCiphertext: new Uint8Array(1088).fill(3),
        previousChainLength: 0,
        messageNumber: 0,
        senderDeviceId: "ios-device",
      },
      V5_KEY,
    );
    expect(() => openHeaderS2(v2, [V5_KEY])).toThrow(SuiteMismatchError);
  });
});

// ---------------------------------------------------------------------------
// Suite 1 and suite 2 apart.

const suiteOneKeys = (b: number) => {
  const x25519Secret = new Uint8Array(32).fill(b);
  const mlkemSeed = new Uint8Array(64).fill(b);
  return {
    x25519Secret,
    x25519Public: nacl.scalarMult.base(x25519Secret),
    mlkemSeed,
    mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
  };
};

function suiteOneSession() {
  const keys = suiteOneKeys;
  const hk = initialHeaderKeys(RK0);
  return sessionFromHandshake({
    suite: 1,
    rootKey: RK0,
    ourKeys: keys(1),
    peerKeys: { x25519Public: keys(2).x25519Public, mlkemPublic: keys(2).mlkemPublic },
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: new Uint8Array(16).fill(4),
  });
}

describe("suite 1 and suite 2 never read each other's objects", () => {
  it("each factory refuses the other suite by name", () => {
    // MUTATION: suite 1's factory runs a suite-2 session with suite 1's ratchet.
    expect(() => sessionFromHandshake({ ...suiteOneArgs(), suite: 2 })).toThrow(SuiteMismatchError);
    const { I } = pairOf("factory");
    expect(() =>
      sessionFromHandshakeS2({
        suite: 1,
        role: "initiator",
        rootKey: RK0,
        ourKeys: I.state.ourKeys!,
        peerRatchetPublic: null,
        sendHeaderKey: RK0,
        receiveHeaderKey: RK0,
        senderDeviceId: "d",
        installSalt: RK0,
      }),
    ).toThrow(SuiteMismatchError);
  });

  it("a suite-1 session handed a version-3 header, and a suite-2 one a version-2 header: suite-mismatch", () => {
    const s1 = suiteOneSession();
    const hk = initialHeaderKeys(RK0);
    // A version-3 header under the key a suite-1 responder would try (its turn key).
    const v3 = sealHeaderS2(V5_HEADER, hk.responderToInitiator);
    // MUTATION: the SuiteMismatchError thrown through — the delivery pipeline sees a crash.
    expect(decrypt(s1, { header: v3, body: new Uint8Array(40) }, NOW)).toEqual({
      ok: false,
      reason: "suite-mismatch",
    });
    const sent = encrypt(s1, new Uint8Array([1]), suiteOneKeys(3), NOW);
    const { R } = pairOf("mismatch");
    expect(decryptS2(R.state, sent.message, R.crypto, NOW)).toEqual({
      ok: false,
      reason: "suite-mismatch",
      authenticated: false,
    });
  });

  it("a stored state: version 5 is suite 1's, version 6 suite 2's; each parser refuses the other", () => {
    const v5 = serializeSession(suiteOneSession());
    const { I } = pairOf("stored");
    const v6 = serializeSessionS2(I.state);
    // MUTATION: a version-6 blob read by suite 1's parser as an unknown version.
    expect(() => parseSession(v6)).toThrow(SuiteMismatchError);
    expect(() => parseSessionS2(v5)).toThrow(SuiteMismatchError);
    const edit = (blob: string, f: (w: Record<string, unknown>) => void) => {
      const w = JSON.parse(blob) as Record<string, unknown>;
      f(w);
      return JSON.stringify(w);
    };
    expect(() => parseSession(edit(v5, w => (w.suite = 2)))).toThrow(SuiteMismatchError);
    expect(() => parseSessionS2(edit(v6, w => (w.suite = 1)))).toThrow(SuiteMismatchError);
    expect(() => parseSessionS2(edit(v6, w => (w.suite = 9)))).toThrow(UnsupportedSuiteError);
    expect(() => parseSessionS2(edit(v6, w => (w.version = 7)))).toThrow(
      /unsupported state version 7/,
    );
    // Suite 1's state is byte-for-byte what it was.
    expect(serializeSession(parseSession(v5))).toBe(v5);
  });
});

function suiteOneArgs() {
  const s = suiteOneSession();
  const hk = initialHeaderKeys(RK0);
  return {
    suite: 1,
    rootKey: RK0,
    ourKeys: s.ourKeys!,
    peerKeys: s.peerKeys!,
    sendHeaderKey: hk.initiatorToResponder,
    receiveHeaderKey: hk.responderToInitiator,
    senderDeviceId: "alice-device",
    installSalt: new Uint8Array(16).fill(4),
  };
}

// ---------------------------------------------------------------------------
// V11: the version-6 codec refuses every broken invariant by name.

type Wire = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("V11: the version-6 state, strictly", () => {
  /** States at the points the invariants speak of, from strict alternation. */
  const at = (count: number) => {
    const r = run(`v11-${count}`, count, alternate);
    return { I: serializeSessionS2(r.I.state), R: serializeSessionS2(r.R.state) };
  };
  let mid: { I: string; R: string };
  let dec: { I: string; R: string };
  let c2: { I: string; R: string };
  let late: { I: string; R: string };
  beforeAll(() => {
    // After 24: five chains moved past on each side.
    late = at(24);
    // After 5 messages: I is K(1), KEY sampled, two C1 codewords held, sending on a
    // chain; R is E(1) with the header, c1, m and three KEY codewords.
    mid = at(5);
    // After 11: I has decoded c1.
    dec = at(11);
    // After 14: R made C2 and I decapsulated it (each holds epoch 1 unmixed); I receives.
    c2 = at(14);
  });

  const b64 = (n: number, fill = 1) => Buffer.from(new Uint8Array(n).fill(fill)).toString("base64");
  const refusedBy = (blob: string, edit: (w: Wire) => void, pattern: RegExp | string) => {
    const w = JSON.parse(blob) as Wire;
    edit(w);
    let thrown: unknown;
    try {
      parseSessionS2(JSON.stringify(w));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(SessionStateError);
    expect((thrown as Error).message).toMatch(pattern);
  };

  it("the states the cases start from are the ones they name", () => {
    const iMid = JSON.parse(mid.I) as Wire;
    const rMid = JSON.parse(mid.R) as Wire;
    const rC2 = JSON.parse(c2.R) as Wire;
    const iC2 = JSON.parse(c2.I) as Wire;
    const iDec = JSON.parse(dec.I) as Wire;
    expect(iMid.braid.owner.key_data).not.toBeNull();
    expect(iMid.braid.owner.c1_words).toHaveLength(2);
    expect(iMid.send.mix_epoch).toBe(0);
    expect(rMid.braid.encapsulator.header).not.toBeNull();
    expect(rMid.braid.encapsulator.m).not.toBeNull();
    expect(rMid.braid.encapsulator.key_words).toHaveLength(3);
    expect(rMid.braid.encapsulator.c1_next).toBeGreaterThan(0);
    expect(iDec.braid.owner.c1).not.toBeNull();
    expect(rC2.braid.encapsulator.c2_block).not.toBeNull();
    expect(rC2.braid.unmixed.epoch).toBe(1);
    expect([iC2.braid.last_mixed, iC2.braid.unmixed.epoch, iC2.receive.mix_epoch]).toEqual([
      0, 1, 0,
    ]);
  });

  it("refuses a missing field: never defaulted, a counter included", () => {
    // MUTATION: a missing counter defaulted to 0 — a stall bound or a stream restarted.
    refusedBy(mid.R, w => delete w.braid.encapsulator.c2_next, /c2_next is missing/);
    refusedBy(mid.R, w => delete w.braid.round_trips_in_epoch, /round_trips_in_epoch is missing/);
    refusedBy(mid.R, w => delete w.braid.encapsulator, /encapsulator is missing/);
    refusedBy(mid.I, w => delete w.braid.owner.c2_seen, /c2_seen is missing/);
    refusedBy(mid.I, w => delete w.braid, /braid is missing/);
    refusedBy(mid.I, w => delete w.send.mix_epoch, /send.mix_epoch is missing/);
    refusedBy(c2.I, w => delete w.receive.mix_epoch, /receive.mix_epoch is missing/);
  });

  it("the stall rule's two fields (D5 rule R): present, never defaulted, held to the epoch", () => {
    const iMid = JSON.parse(mid.I) as Wire;
    const iC2 = JSON.parse(c2.I) as Wire;
    // After 5: I's chain began in epoch 1 and R has answered two of I's chains.
    expect([iMid.braid.send_chain_epoch, iMid.braid.round_trips_in_epoch]).toEqual([1, 2]);
    // After 14: I decapsulated (epoch 2), its count reset, its chain still epoch 1's.
    expect([iC2.braid.epoch, iC2.braid.send_chain_epoch, iC2.braid.round_trips_in_epoch]).toEqual([
      2, 1, 0,
    ]);
    // MUTATION: a field defaulted — a stall count restarted on resume, or a chain's epoch guessed.
    refusedBy(mid.I, w => delete w.braid.round_trips_in_epoch, /round_trips_in_epoch is missing/);
    refusedBy(mid.I, w => delete w.braid.send_chain_epoch, /send_chain_epoch is missing/);
    refusedBy(
      mid.I,
      w => (w.braid.round_trips_in_epoch = -1),
      /round_trips_in_epoch must be a non-negative integer/,
    );
    refusedBy(
      mid.I,
      w => (w.braid.send_chain_epoch = -1),
      /send_chain_epoch must be a non-negative integer/,
    );
    // MUTATION: each relation dropped — a state `mixForTurn`, `acceptTurn` and `enterEpoch`
    // never make is resumed.
    refusedBy(mid.I, w => (w.braid.send_chain_epoch = 2), /send_chain_epoch is past/);
    refusedBy(
      mid.I,
      w => ((w.braid.send_chain_epoch = 0), (w.braid.round_trips_in_epoch = 0)),
      /initiator is at least 1/,
    );
    refusedBy(
      c2.I,
      w => (w.braid.round_trips_in_epoch = 3),
      /counted while the send chain began before this epoch/,
    );
    // After 14 R has just sent (C2): its chain is a turn of epoch 1.
    refusedBy(
      c2.R,
      w => ((w.braid.send_chain_epoch = 0), (w.braid.round_trips_in_epoch = 0)),
      /send is set while braid.send_chain_epoch is 0/,
    );
  });

  it("refuses a braid that is not the session's: its role, its session id", () => {
    refusedBy(mid.I, w => (w.braid.role = "responder"), /braid.role/);
    refusedBy(mid.I, w => (w.braid.session_id = b64(8)), /braid.session_id/);
    refusedBy(mid.I, w => (w.session_id = "ABCDEF0123456789"), /session_id must be 16/);
  });

  it("holds exactly one part, the role's in the epoch; a failed braid holds nothing", () => {
    const enc = (JSON.parse(mid.R) as Wire).braid.encapsulator;
    // MUTATION: both parts kept — nextBlock picks one, a resumed session the other.
    refusedBy(mid.I, w => (w.braid.encapsulator = enc), /exactly one part/);
    refusedBy(mid.I, w => (w.braid.owner = null), /exactly one part/);
    refusedBy(mid.I, w => ((w.braid.owner = null), (w.braid.encapsulator = enc)), /not its role/);
    refusedBy(mid.I, w => (w.braid.failed = "pq-ek-invalid"), /failed braid holds no part/);
    refusedBy(mid.I, w => (w.braid.failed = "tired"), /not a failure/);
  });

  it("the owner: seed and key together, nothing before the key, no C1 words past c1, no C2 unseen", () => {
    refusedBy(
      mid.I,
      w => (w.braid.owner.key_data = null),
      /seed without its key|key without its seed/,
    );
    refusedBy(mid.I, w => (w.braid.owner.seed = null), /seed without its key|key without its seed/);
    refusedBy(
      mid.I,
      w => ((w.braid.owner.seed = null), (w.braid.owner.key_data = null)),
      /before its key was sampled/,
    );
    const word = { index: 4, chunk: b64(192) };
    refusedBy(dec.I, w => w.braid.owner.c1_words.push(word), /past a decoded C1/);
    refusedBy(mid.I, w => (w.braid.owner.c2_block = b64(192, 0)), /a C2 it has not seen/);
  });

  it("the encapsulator: c1 with the header, then exactly one of m and C2; C2 only with its secret", () => {
    refusedBy(mid.R, w => (w.braid.encapsulator.c1 = null), /header without c1/);
    // MUTATION: m kept beside C2 — the encapsulation secret outlives c2.
    refusedBy(c2.R, w => (w.braid.encapsulator.m = b64(32)), /exactly one of m and C2/);
    refusedBy(mid.R, w => (w.braid.encapsulator.m = null), /exactly one of m and C2/);
    refusedBy(c2.R, w => (w.braid.unmixed = null), /without holding the epoch's secret/);
    refusedBy(
      c2.R,
      w => w.braid.encapsulator.key_words.push({ index: 0, chunk: b64(192) }),
      /past a decoded KEY/,
    );
    refusedBy(
      mid.R,
      w => (
        (w.braid.encapsulator.header = null),
        (w.braid.encapsulator.c1 = null),
        (w.braid.encapsulator.m = null)
      ),
      /exchange state before the header/,
    );
    refusedBy(
      mid.R,
      w => ((w.braid.encapsulator.c2_next = 0), (w.braid.encapsulator.last_was_c2 = true)),
      /says its last was one/,
    );
  });

  it("refuses every wrong length", () => {
    // MUTATION: a length unchecked — a resumed braid hands ML-KEM a wrong-sized input.
    refusedBy(mid.I, w => (w.braid.owner.seed = b64(63)), /seed must be 64 bytes/);
    refusedBy(mid.I, w => (w.braid.owner.key_data = b64(1343)), /key_data must be 1344 bytes/);
    refusedBy(mid.R, w => (w.braid.encapsulator.header = b64(63)), /header must be 64 bytes/);
    refusedBy(mid.R, w => (w.braid.encapsulator.m = b64(31)), /m must be 32 bytes/);
    refusedBy(mid.R, w => (w.braid.encapsulator.c1 = b64(959)), /c1 must be 960 bytes/);
    refusedBy(c2.R, w => (w.braid.encapsulator.c2_block = b64(191)), /c2_block must be 192 bytes/);
    refusedBy(c2.R, w => (w.braid.unmixed.secret = b64(31)), /secret must be 32 bytes/);
    refusedBy(mid.I, w => (w.braid.owner.c1_words[0].chunk = b64(191)), /chunk must be 192 bytes/);
    refusedBy(mid.I, w => (w.root_key = b64(31)), /root_key must be 32 bytes/);
  });

  it("the epochs: unmixed is last_mixed + 1, last_mixed in epoch − 2 … epoch, a sampled owner holds none", () => {
    refusedBy(c2.R, w => (w.braid.unmixed.epoch = 2), /last_mixed \+ 1/);
    refusedBy(mid.I, w => (w.braid.last_mixed = 2), /epoch − 2 … epoch/);
    refusedBy(mid.I, w => (w.braid.epoch = 4), /epoch − 2 … epoch/);
    refusedBy(mid.I, w => (w.braid.epoch = 0), /at least 1/);
    // MUTATION: the gate not held on resume — a second secret beside an unmixed one.
    refusedBy(
      mid.I,
      w => (w.braid.unmixed = { epoch: 1, secret: b64(32), peer_holds: false }),
      /the gate/,
    );
    refusedBy(mid.I, w => (w.send.mix_epoch = 1), /send.mix_epoch names an epoch/);
    refusedBy(c2.I, w => (w.receive.mix_epoch = 1), /receive.mix_epoch names an epoch/);
  });

  it("at most five C1 and seven KEY codewords, each index once", () => {
    const words = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ index: i, chunk: b64(192) }));
    // MUTATION: the bound not held on resume — a stored state holds more than the bound allows.
    // Fewer than k: the module decodes on the codeword that reaches k.
    refusedBy(mid.I, w => (w.braid.owner.c1_words = words(5)), /at most 4/);
    refusedBy(mid.R, w => (w.braid.encapsulator.key_words = words(7)), /at most 6/);
    refusedBy(
      mid.I,
      w => (w.braid.owner.c1_words = [...words(2), { index: 1, chunk: b64(192) }]),
      /repeats an index/,
    );
    refusedBy(mid.I, w => (w.braid.owner.c1_words[0].index = 65536), /must be a u16/);
  });

  it("holds the epochs' relations to the unmixed slot", () => {
    // MUTATION: each relation dropped — a state the module never makes is resumed, and
    // the session dies or stalls on its next step.
    refusedBy(
      c2.R,
      w => ((w.braid.last_mixed = 1), (w.braid.unmixed.epoch = 2)),
      /past the braid's epoch/,
    );
    refusedBy(
      c2.R,
      w => ((w.braid.encapsulator.c2_block = null), (w.braid.encapsulator.m = b64(32))),
      /held only by an encapsulator that made C2/,
    );
    refusedBy(c2.R, w => (w.braid.unmixed.peer_holds = true), /cannot be known to the peer yet/);
    refusedBy(c2.I, w => (w.braid.unmixed.peer_holds = false), /the peer is known to hold/);
    refusedBy(
      c2.I,
      w => (w.braid.encapsulator.key_words = [{ index: 0, chunk: b64(192) }]),
      /started before epoch − 1 was mixed/,
    );
    refusedBy(c2.I, w => (w.braid.unmixed = null), /epoch − 2 without epoch − 1's secret/);
    // MUTATION: a known header alone not counted as a started exchange.
    refusedBy(
      c2.I,
      w => {
        w.braid.encapsulator.header = b64(64);
        w.braid.encapsulator.c1 = b64(960);
        w.braid.encapsulator.m = b64(32);
      },
      /started before epoch − 1 was mixed/,
    );
  });

  it("holds the chains' relations", () => {
    refusedBy(mid.I, w => (w.our_keys = null), /send is set without our_keys/);
    refusedBy(
      c2.I,
      w => (w.peer_ratchet_public = null),
      /receive is set without peer_ratchet_public/,
    );
    refusedBy(c2.I, w => (w.receive.chain_id = "00".repeat(32)), /chain_id is not hex/);
    refusedBy(
      c2.I,
      w => (w.next_receive_header_key = w.receive.header_key),
      /receive header keys .* repeat/,
    );
    refusedBy(
      late.I,
      w =>
        w.retired_receive_header_keys.push({
          chain_id: "ab",
          header_key: b64(32, 9),
          mix_epoch: 0,
        }),
      /more than 5 chains/,
    );
  });

  it("a retired chain: its mix_epoch present and mixed, its keys 32 bytes", () => {
    expect((JSON.parse(late.I) as Wire).retired_receive_header_keys).toHaveLength(5);
    // MUTATION: a retired chain's mix_epoch defaulted, or not held to last_mixed.
    refusedBy(
      late.I,
      w => delete w.retired_receive_header_keys[0].mix_epoch,
      /mix_epoch is missing/,
    );
    refusedBy(
      late.I,
      w => (w.retired_receive_header_keys[0].mix_epoch = w.braid.last_mixed + 1),
      /retired\[0\].mix_epoch names an epoch/,
    );
    // MUTATION: a chain key's length unchecked.
    refusedBy(mid.I, w => (w.send.chain_key = b64(31)), /send.chain_key must be 32 bytes/);
    refusedBy(late.I, w => (w.receive.chain_key = b64(33)), /receive.chain_key must be 32 bytes/);
  });

  it("a malformed pending handshake is version 6's refusal", () => {
    refusedBy(mid.I, w => (w.pending_handshake = "soon"), /pending_handshake/);
  });

  it("a failed braid round-trips with nothing in it", () => {
    const w = JSON.parse(mid.I) as Wire;
    w.braid.failed = "pq-c1-mismatch";
    w.braid.owner = null;
    w.braid.unmixed = null;
    const blob = JSON.stringify(w);
    expect(serializeSessionS2(parseSessionS2(blob))).toBe(blob);
    expect(() => parseSessionS2("{")).toThrow(SessionStateError);
  });
});
