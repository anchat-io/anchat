/**
 * The braid as a pure module:
 * V6 without the ratchet, and V12.
 *
 * V6 plays two parties through scripted sessions from a seeded RNG — strict
 * alternation, bursts, 30% loss, reordering, a replayed message, a peer that never
 * sends C2, a forged `mac_e` — with a stand-in for the ratchet that does only what
 * the braid needs of it: a side TURNS on a send when it has received the peer's latest
 * chain, mixes through `mixForTurn`, and advances a root with the production root
 * turn (`deriveRootSuite2`) over a scripted DH output per chain; a receiver takes the
 * chain's `mix_epoch` through `acceptTurn`. Each step's epochs and the roots of every
 * chain are pinned in `tests/vectors/suite2-braid.json` (written by this spec, as
 * `ratchet.json` is by the ratchet's; the crate reads it when the ratchet moves), and
 * the schedule's claims about them are asserted here independently of the file.
 *
 * V12 is the adversarial half: a turn whose `mix_epoch` is not held, a codeword over
 * the cap or of another epoch, a kind no role writes, a replay — the state does not
 * move, and the module never changes the state it was handed.
 *
 *   WRITE_SUITE2_BRAID_VECTORS=1 ./node_modules/.bin/jest specs/pq-braid --maxWorkers=1
 *
 * RULE FOR THIS FILE: every assertion traces to a stated rule of the braid, and each MUTATION line
 * names what its removal breaks.
 */
import fs from "node:fs";
import path from "node:path";

import * as core from "@/data/crypto/core";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  acceptTurn,
  braidCoreCrypto,
  deriveEpoch,
  heldCodewords,
  isStalled,
  mixForTurn,
  newBraid,
  nextBlock,
  ownsKeyOf,
  PQ_KIND,
  PQ_STALL_ROUND_TRIPS,
  receiveBlock,
  receiveMessage,
  type BraidCrypto,
  type BraidState,
  type PqBlock,
  type SessionRole,
} from "@/data/crypto/v2/pqBraid";
import { deriveRootSuite2 } from "@/data/crypto/v2/ratchetRoot";

beforeAll(() => runRngHealthCheck());

const FILE = path.join(__dirname, "..", "vectors", "suite2-braid.json");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const SESSION_ID = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

/** A seeded byte stream: SHA-256 of (label, counter). */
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

/** One draw of a party's randomness, in order: written into the vector file (T-9). */
interface Draw {
  kind: "seed" | "m";
  hex: string;
}

/** The core's primitives with the randomness seeded: the seed and `m` replayable. */
function seededCrypto(label: string, draws: Draw[] = []): BraidCrypto {
  const rng = seeded(label);
  return {
    ...braidCoreCrypto,
    drawSeed: () => {
      const seed = rng(64);
      draws.push({ kind: "seed", hex: hex(seed) });
      return seed;
    },
    encapsulate1: header => {
      const m = rng(32);
      draws.push({ kind: "m", hex: hex(m) });
      return { c1: core.mlkem768Encapsulate1Derand(header, m), m };
    },
  };
}

// ---------------------------------------------------------------------------
// A two-party session, with a stand-in for the ratchet's turns.

interface Message {
  id: number;
  /** The step of the script it was sent at. */
  step: number;
  from: SessionRole;
  chain: number;
  mixEpoch: number;
  block: PqBlock;
}

interface Party {
  role: SessionRole;
  braid: BraidState;
  crypto: BraidCrypto;
  /** The root after the last chain this side turned onto (its own or the peer's). */
  root: Uint8Array;
  sendChain: number;
  /** The mix_epoch of the chain this side sends on: in every message of it. */
  sendChainMix: number;
  lastPeerChain: number;
  peerChainMix: Map<number, number>;
  seen: Set<number>;
  /** The root of each chain, as this side computed it. */
  roots: Map<number, string>;
  /** This side's draws, in order. */
  draws: Draw[];
}

const RK0 = new Uint8Array(32).fill(0x5a);
const dhOf = (chain: number) => core.sha256(new TextEncoder().encode(`dh:${chain}`));

function party(role: SessionRole, label: string, crypto?: BraidCrypto): Party {
  const draws: Draw[] = [];
  return {
    role,
    draws,
    braid: newBraid(role, SESSION_ID),
    crypto: crypto ?? seededCrypto(`${label}:${role}`, draws),
    root: RK0,
    // The initiator's first chain comes from the handshake (chain 1, no turn).
    sendChain: role === "initiator" ? 1 : 0,
    sendChainMix: 0,
    lastPeerChain: 0,
    peerChainMix: new Map(),
    seen: new Set(),
    roots: new Map([[0, hex(RK0)]]),
  };
}

let nextId = 0;
function send(p: Party, tamper?: (b: PqBlock) => PqBlock, step = nextId): Message {
  if (p.lastPeerChain > p.sendChain) {
    // A turn: this side has processed the peer's latest chain.
    p.sendChain = p.lastPeerChain + 1;
    const mixed = mixForTurn(p.braid);
    p.braid = mixed.state;
    p.sendChainMix = mixed.mixEpoch;
    p.root = deriveRootSuite2(p.root, dhOf(p.sendChain), mixed.mixEpoch, mixed.x).rootKey;
    p.roots.set(p.sendChain, hex(p.root));
  }
  const out = nextBlock(p.braid, p.crypto);
  p.braid = out.state;
  const block = tamper ? tamper(out.block) : out.block;
  return { id: nextId++, step, from: p.role, chain: p.sendChain, mixEpoch: p.sendChainMix, block };
}

type Delivery = { ok: true; events: unknown[] } | { ok: false; reason: string };

function deliver(p: Party, m: Message): Delivery {
  // The ratchet refuses a replay before anything is read.
  if (p.seen.has(m.id)) return { ok: false, reason: "replayed" };
  let turn: { mixEpoch: number } | null = null;
  if (m.chain > p.lastPeerChain) {
    if (m.chain === 1) {
      // The handshake's chain: no turn, nothing mixed.
      if (m.mixEpoch !== 0) return { ok: false, reason: "pq-mix-refused" };
    } else {
      turn = { mixEpoch: m.mixEpoch };
    }
  } else if (m.chain === p.lastPeerChain || p.peerChainMix.has(m.chain)) {
    // Every message of a chain carries the chain's mix_epoch.
    if (p.peerChainMix.get(m.chain) !== m.mixEpoch) return { ok: false, reason: "pq-mix-refused" };
  }
  // The module's one receive entry point: the turn first, then the block.
  const got = receiveMessage(p.braid, turn, m.block, p.crypto);
  if (!got.ok) return got;
  const root = got.x ? deriveRootSuite2(p.root, dhOf(m.chain), m.mixEpoch, got.x).rootKey : p.root;
  // Both moved: commit together.
  p.braid = got.state;
  p.seen.add(m.id);
  if (m.chain > p.lastPeerChain) {
    p.lastPeerChain = m.chain;
    p.peerChainMix.set(m.chain, m.mixEpoch);
    p.root = root;
    p.roots.set(m.chain, hex(root));
  }
  return { ok: true, events: got.events };
}

/** A step of a trace, compact enough to pin: sender, chain, mix, block, both epochs. */
function stepOf(m: Message, delivered: string, I: Party, R: Party): string {
  const b = m.block;
  const kind = ["none", "KEY", "C1", "C2"][b.kind];
  const chunk = b.kind === PQ_KIND.NONE ? "" : `:${hex(core.sha256(b.chunk)).slice(0, 8)}`;
  return [
    `#${m.id} ${m.from[0].toUpperCase()} c${m.chain} mix${m.mixEpoch} e${b.epoch} ${kind}${b.kind ? b.index : ""}${chunk}`,
    delivered,
    `I e${I.braid.epoch}/m${I.braid.lastMixed}${I.braid.failed ? `!${I.braid.failed}` : ""}`,
    `R e${R.braid.epoch}/m${R.braid.lastMixed}${R.braid.failed ? `!${R.braid.failed}` : ""}`,
  ].join(" | ");
}

interface Run {
  steps: string[];
  /** Each step's sender and fate, as the script played it (T-9). */
  script: string[];
  messages: Message[];
  I: Party;
  R: Party;
  maxHeld: number;
  firstStall: number | null;
  /** After each step: the larger of the two sides' round trips in their epoch. */
  roundTrips: number[];
  /** The most round trips either side counted within one epoch, over the whole run. */
  peak: number;
}

/**
 * Run a script: `sender(i)` names who sends the i-th message, `fate(m, i)` whether it is
 * delivered now ("now"), lost ("lost"), held back ("later"), or delivered twice
 * ("twice"). Held messages are delivered in the order `release` picks.
 */
function run(
  label: string,
  count: number,
  sender: (i: number) => SessionRole,
  opts: {
    fate?: (i: number) => "now" | "lost" | "later" | "twice";
    tamper?: (from: SessionRole, b: PqBlock) => PqBlock;
    release?: (held: Message[], i: number) => Message[];
    /** No step lines (the long seeded profiles): only the counts. */
    quiet?: boolean;
  } = {},
): Run {
  nextId = 0;
  const I = party("initiator", label);
  const R = party("responder", label);
  const steps: string[] = [];
  const script: string[] = [];
  const messages: Message[] = [];
  let held: Message[] = [];
  let maxHeld = 0;
  let firstStall: number | null = null;
  const roundTrips: number[] = [];
  const to = (m: Message) => (m.from === "initiator" ? R : I);
  const fate = opts.fate ?? (() => "now");
  for (let i = 0; i < count; i++) {
    const from = sender(i) === "initiator" ? I : R;
    const f = fate(i);
    if (from === R && R.lastPeerChain === 0) {
      // A responder has no session before the initiator's first message (T-5).
      script.push(`${i} responder skip`);
      steps.push(`step ${i}: the responder has received nothing, sends nothing`);
      continue;
    }
    const m = send(from, opts.tamper ? b => opts.tamper!(from.role, b) : undefined, i);
    messages.push(m);
    script.push(`${i} ${from.role} ${f}`);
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
        // The module itself, handed the same block again (a copy opened from the
        // skipped-key store): nothing is applied twice (T-6).
        const twice = receiveBlock(to(m).braid, m.block, to(m).crypto);
        delivered += twice.ok ? `+module:${twice.events.join(",")}` : `+module:${twice.reason}`;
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
    if (!opts.quiet) steps.push(stepOf(m, delivered, I, R));
    maxHeld = Math.max(maxHeld, heldCodewords(I.braid), heldCodewords(R.braid));
    roundTrips.push(Math.max(I.braid.roundTripsInEpoch, R.braid.roundTripsInEpoch));
    if (firstStall === null && (isStalled(I.braid) || isStalled(R.braid))) firstStall = i + 1;
  }
  const peak = Math.max(0, ...roundTrips);
  return { steps, script, messages, I, R, maxHeld, firstStall, roundTrips, peak };
}

const alternate = (i: number): SessionRole => (i % 2 === 0 ? "initiator" : "responder");
/** The roots both sides computed for every chain both computed: they agree. */
function expectRootsAgree(r: Run): number {
  let shared = 0;
  for (const [chain, root] of r.I.roots) {
    if (r.R.roots.has(chain)) {
      // MUTATION: an epoch mixed on one side and not the other — the roots split.
      expect({ chain, root: r.R.roots.get(chain) }).toEqual({ chain, root });
      shared += 1;
    }
  }
  return shared;
}

// ---------------------------------------------------------------------------
// The scenarios (V6).

const lossy = seeded("loss");

/** I×7, R×5, I (held), R (the C2), I (held, the notice), R: the crossing's senders. */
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
function rogueKey(): Uint8Array | null {
  if (!rogue) {
    const k = core.mlkem768SplitKeyFromSeed(seeded("rogue")(64));
    rogue = new Uint8Array(1344);
    rogue.set(k.header, 0);
    rogue.set(k.vector, 64);
  }
  return rogue;
}
const reorder = seeded("reorder");

const SCENARIOS = {
  strictAlternation: () => run("alternation", 46, alternate),
  bursts: () =>
    run("bursts", 28, i =>
      // Epoch 1: I (K) ×7, R (E) ×6, I ×1 mixes it. Epoch 2: R (K) ×7, I (E) ×6, R ×1 mixes it.
      i < 7 || i === 13 || (i >= 21 && i < 27) ? "initiator" : "responder",
    ),
  loss30: () => run("loss", 400, alternate, { fate: () => (lossy(1)[0] < 77 ? "lost" : "now") }),
  reordering: () =>
    run("reorder", 200, alternate, {
      fate: () => (reorder(1)[0] < 96 ? "later" : "now"),
      // Each held message is delivered within the next four sends, in a seeded order.
      release: (held, i) => held.filter(h => i - h.step >= 1 + (reorder(1)[0] % 4)),
    }),
  replay: () => run("replay", 30, alternate, { fate: i => (i === 9 ? "twice" : "now") }),
  neverC2: () =>
    run("stall", 2 * PQ_STALL_ROUND_TRIPS + 4, alternate, {
      // A broken responder that never sends C2: its C2 slot goes out as `none`.
      tamper: (from, b) =>
        from === "responder" && b.kind === PQ_KIND.C2
          ? { epoch: b.epoch, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) }
          : b,
    }),
  macForged: () =>
    run("mac", 24, alternate, {
      // A C2 whose mac_e is not the exchange's: one byte of the mac flipped.
      tamper: (from, b) => {
        if (from !== "responder" || b.kind !== PQ_KIND.C2) return b;
        const chunk = b.chunk.slice();
        chunk[130] ^= 0x01;
        return { ...b, chunk };
      },
    }),
  // The rules the reviews added, as scenarios a reader of the file meets.
  // The door: after I decapsulated (14 messages), a dishonest R sends epoch 2's KEY
  // before epoch 1 is mixed anywhere — refused pq-kind, seven times.
  door: () => {
    let n = 0;
    let rSends = 0;
    return run("door", 21, i => (i < 14 ? alternate(i) : "responder"), {
      // R's first seven sends are honest (C1 ×6, C2); its next seven are the rogue KEY.
      tamper: (from, b) =>
        from === "responder" && ++rSends > 7 && n < 7 && rogueKey() !== null
          ? { epoch: 2, kind: PQ_KIND.KEY, index: n, chunk: core.rsEncode(rogueKey()!, n++) }
          : b,
    });
  },
  // A notice before E(1) sent any C2 (it holds all of KEY after 13 messages).
  noticeBeforeC2: () =>
    run("noticeEarly", 14, i => (i < 13 ? alternate(i) : "initiator"), {
      tamper: (from, b) =>
        from === "initiator" && b.kind === PQ_KIND.KEY && b.index === 7
          ? { epoch: 2, kind: PQ_KIND.NONE, index: 0, chunk: new Uint8Array(192) }
          : b,
    }),
  // A C2 with a non-zero pad while K(1) holds only two C1 codewords.
  c2PadEarly: () =>
    run("c2early", 5, i => (i < 4 ? alternate(i) : "responder"), {
      tamper: (from, b) => {
        if (from !== "responder" || b.kind !== PQ_KIND.C1 || b.index !== 2) return b;
        const chunk = new Uint8Array(192);
        chunk[180] = 1;
        return { epoch: 1, kind: PQ_KIND.C2, index: 0, chunk };
      },
    }),
  // T-1: E(1) mixes first — the notice on a chain that is not a turn.
  crossingEMixes: () =>
    run("crossE", 16, i => CROSSING_SENDERS[i], {
      fate: i => (i === 12 || i === 14 ? "later" : "now"),
      release: (held, i) => (i === 14 ? held : []),
    }),
  // T-1: K(2) gated — the notice on a chain its receiver had already turned past.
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
        // m3 (step 12) after m4 is sent; the notice (step 14) after R turned (step 15); R's
        // turned message (step 15) after R's gated `none` (step 16).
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
type Scenario = keyof typeof SCENARIOS;

const results = new Map<Scenario, Run>();
const result = (s: Scenario) => {
  if (!results.has(s)) results.set(s, SCENARIOS[s]());
  return results.get(s)!;
};

const mixOf = (r: Run, epoch: number) => r.messages.findIndex(m => m.mixEpoch === epoch) + 1;
const firstKeyOf = (r: Run, epoch: number) =>
  r.messages.findIndex(m => m.block.epoch === epoch && m.block.kind === PQ_KIND.KEY) + 1;

describe("V6: scripted sessions", () => {
  it("strict alternation: epoch 1 is in the root by the 15th message, epoch 2 begins in the 16th", () => {
    const r = result("strictAlternation");
    // The landmarks of strict alternation. (Each rule of the schedule is
    // pinned by the test that bites on it: C2 before five C1 by "bursts" and the pin, KEY
    // after a C2 by the pin, the gate by "the gate" and the crossing scenarios — T-7.)
    expect(mixOf(r, 1)).toBe(15);
    expect(firstKeyOf(r, 2)).toBe(16);
    // And by symmetry epoch 2 is mixed at the 30th, epoch 3 starts at the 31st.
    expect(mixOf(r, 2)).toBe(30);
    expect(firstKeyOf(r, 3)).toBe(31);
    // K(e) sends KEY in its first seven; E(e) sends c1 across its first five,
    // holds KEY after K's seventh (C1 meanwhile), and sends C2 in its seventh.
    const epoch1 = r.messages.filter(m => m.block.epoch === 1 && m.block.kind !== PQ_KIND.NONE);
    expect(epoch1.filter(m => m.from === "initiator").map(m => m.block.kind)).toEqual(
      Array(7).fill(PQ_KIND.KEY),
    );
    expect(epoch1.filter(m => m.from === "responder").map(m => m.block.kind)).toEqual([
      ...Array(6).fill(PQ_KIND.C1),
      PQ_KIND.C2,
    ]);
    expect(expectRootsAgree(r)).toBeGreaterThan(20);
  });

  it("bursts: K(e)'s burst of 7, E(e)'s burst of 6, K(e)'s next message mixes the epoch", () => {
    const r = result("bursts");
    expect(mixOf(r, 1)).toBe(14);
    // Without loss and in bursts an epoch costs 7 messages from K(e) and 6 from E(e).
    const epoch1 = r.messages.filter(m => m.block.epoch === 1 && m.block.kind !== PQ_KIND.NONE);
    expect(epoch1.filter(m => m.from === "initiator")).toHaveLength(7);
    expect(epoch1.filter(m => m.from === "responder")).toHaveLength(6);
    expect(mixOf(r, 2)).toBe(28);
    expectRootsAgree(r);
  });

  it("30% loss: epochs still complete, the roots agree, nothing held over the bound", () => {
    const r = result("loss30");
    expect(r.I.braid.lastMixed).toBeGreaterThanOrEqual(3);
    expect(r.R.braid.lastMixed).toBeGreaterThanOrEqual(3);
    expectRootsAgree(r);
    // MUTATION: codewords kept beyond k per stream, or of another epoch — over 7.
    expect(r.maxHeld).toBeLessThanOrEqual(7);
  });

  it("reordering: a codeword is filed by (epoch, stream, index); the roots agree", () => {
    const r = result("reordering");
    expect(r.I.braid.lastMixed).toBeGreaterThanOrEqual(2);
    expectRootsAgree(r);
    expect(r.maxHeld).toBeLessThanOrEqual(7);
  });

  it("a replayed message is refused before its block is read, and nothing moves", () => {
    const r = result("replay");
    expect(r.steps[9]).toContain("ok+refused:replayed");
    // MUTATION: a codeword applied again by the module — held twice, or a stream moved.
    expect(r.steps[9]).toContain("+module:duplicate");
    expect(mixOf(r, 1)).toBe(15);
  });

  it("a peer that never sends C2: stalled at its 32nd round trip, not at its 31st", () => {
    const r = result("neverC2");
    // In alternation every message is a chain: K(1) has opened R's 32nd chain answering
    // one of its own at the 64th message (R's first answers the handshake's chain).
    // MUTATION: the bound not 32, or a round trip counted per message — stalled early or never.
    expect(PQ_STALL_ROUND_TRIPS).toBe(32);
    expect(r.firstStall).toBe(2 * PQ_STALL_ROUND_TRIPS);
    expect(r.roundTrips[2 * PQ_STALL_ROUND_TRIPS - 2]).toBe(PQ_STALL_ROUND_TRIPS - 1);
    expect(r.I.braid.lastMixed).toBe(0);
    expect(r.I.braid.epoch).toBe(1);
    // The key owner kept sending KEY all along: the stall is the round trips, not a schedule.
    expect(
      r.messages.filter(m => m.from === "initiator" && m.block.kind === PQ_KIND.KEY),
    ).toHaveLength(PQ_STALL_ROUND_TRIPS + 2);
  });

  it("a forged mac_e: the message is delivered, the epoch is never mixed, the failure is named", () => {
    const r = result("macForged");
    // MUTATION: the mac not checked — a wrong K mixed, the roots split at the next turn.
    expect(r.I.braid.failed).toBe("pq-epoch-confirmation-failed");
    // T-4: nothing of the exchange kept at a failure.
    expect([r.I.braid.owner, r.I.braid.encapsulator, r.I.braid.unmixed]).toEqual([
      null,
      null,
      null,
    ]);
    expect(r.steps.find(s => s.includes("!pq-epoch-confirmation-failed"))).toMatch(/\| ok \|/);
    expect(r.messages.some(m => m.mixEpoch !== 0)).toBe(false);
    expect(r.I.braid.lastMixed).toBe(0);
    expect(r.R.braid.lastMixed).toBe(0);
    expectRootsAgree(r);
  });

  it("is pinned: every step of every scenario, and the roots of every chain", () => {
    const built: Record<
      string,
      {
        script: string[];
        draws: { initiator: Draw[]; responder: Draw[] };
        steps: string[];
        roots: Record<string, string>;
        responderRoots: Record<string, string>;
      }
    > = {};
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      const r = result(s);
      built[s] = {
        script: r.script,
        draws: { initiator: r.I.draws, responder: r.R.draws },
        steps: r.steps,
        roots: Object.fromEntries(r.I.roots),
        responderRoots: Object.fromEntries(r.R.roots),
      };
    }
    const file = {
      _about:
        "V6, without the ratchet: two parties through scripted sessions. Per scenario: `script` (each step's sender and fate: now / lost / later (held, released where a step says [#id …]) / twice; a responder sends nothing before it has received), `draws` (each side's ML-KEM seeds and m in draw order: the only randomness), `steps` (`#id sender chain mix_epoch block | delivery | I epoch/last_mixed | R epoch/last_mixed`; a chunk is named by the first 4 bytes of its SHA-256), `roots` and `responderRoots` (each side's root per chain it computed: deriveRootSuite2 over dh_out = SHA-256('dh:' chain), RK0 = 0x5a×32; the turn rule: a side turns on a send when it has received the peer's latest chain; the handshake's chain 1 is no turn; session id 0102030405060708). Written by tests/specs/pq-braid.test.ts.",
      scenarios: built,
    };
    if (process.env.WRITE_SUITE2_BRAID_VECTORS === "1") {
      fs.writeFileSync(FILE, JSON.stringify(file, null, 2) + "\n");
    }
    // MUTATION: any change to a schedule, a derivation or a rule moves a step or a root.
    expect(JSON.parse(fs.readFileSync(FILE, "utf8"))).toEqual(file);
  });
});

// ---------------------------------------------------------------------------
// V12 and the module's rules, one by one.

/** A braid driven to a given point by a strict-alternation script. */
function after(label: string, count: number): { I: Party; R: Party } {
  const r = run(label, count, alternate);
  return { I: r.I, R: r.R };
}

const someBlock = (over: Partial<PqBlock>): PqBlock => ({
  epoch: 1,
  kind: PQ_KIND.NONE,
  index: 0,
  chunk: new Uint8Array(192),
  ...over,
});

describe("roles and the start", () => {
  it("the initiator owns odd epochs, the responder even; epoch 1 starts the session", () => {
    // MUTATION: roles not alternating — both sides sample, or neither does.
    expect([1, 2, 3, 4].map(e => ownsKeyOf("initiator", e))).toEqual([true, false, true, false]);
    expect([1, 2, 3, 4].map(e => ownsKeyOf("responder", e))).toEqual([false, true, false, true]);
    const i = newBraid("initiator", SESSION_ID);
    expect({ epoch: i.epoch, lastMixed: i.lastMixed, owner: !!i.owner }).toEqual({
      epoch: 1,
      lastMixed: 0,
      owner: true,
    });
    // The initiator's first message carries epoch 1's first codeword (the gate is open:
    // epoch 0, the handshake, is "mixed").
    expect(nextBlock(i, seededCrypto("start")).block).toMatchObject({
      epoch: 1,
      kind: PQ_KIND.KEY,
      index: 0,
    });
    expect(() => newBraid("initiator", new Uint8Array(7))).toThrow(/session id/);
  });
});

describe("the gate", () => {
  it("K(e+1) samples only once epoch e is mixed on its side", () => {
    // Strict alternation, 15 messages: R has the notice and epoch 1 mixed by I's turn.
    const { R } = after("gate", 14);
    // After 14: R holds s_1 (C2 made), I has decapsulated; nothing mixed yet.
    expect(R.braid.lastMixed).toBe(0);
    // A notice delivered WITHOUT the mix (a burst, not a turn): R becomes K(2), gated.
    const notice = someBlock({ epoch: 2 });
    const got = receiveBlock(R.braid, notice, R.crypto);
    expect(got.ok).toBe(true);
    const gated = (got as { state: BraidState }).state;
    expect(gated.epoch).toBe(2);
    expect(gated.unmixed).toMatchObject({ epoch: 1, peerHolds: true });
    // MUTATION: the gate removed — R samples epoch 2's key with epoch 1 unmixed, and a
    // second secret would need the one slot.
    expect(nextBlock(gated, R.crypto).block.kind).toBe(PQ_KIND.NONE);
    // Its own turn mixes epoch 1; the same send then carries KEY 0 of epoch 2.
    const mixed = mixForTurn(gated);
    expect(mixed.mixEpoch).toBe(1);
    expect(nextBlock(mixed.state, R.crypto).block).toMatchObject({
      epoch: 2,
      kind: PQ_KIND.KEY,
      index: 0,
    });
  });
});

describe("mixing", () => {
  it("a side mixes only a secret the peer is known to hold, once", () => {
    const { R } = after("mix", 14); // R holds s_1, peerHolds false (no notice yet)
    expect(R.braid.unmixed).toMatchObject({ epoch: 1, peerHolds: false });
    // MUTATION: mixing on holding alone — E(e) mixes before K(e) decapsulated.
    expect(mixForTurn(R.braid).mixEpoch).toBe(0);
    const { I } = after("mix2", 14); // I decapsulated at message 14
    const m = mixForTurn(I.braid);
    expect(m.mixEpoch).toBe(1);
    expect(m.state.unmixed).toBeNull();
    // MUTATION: the secret kept after the mix — mixed twice.
    expect(mixForTurn(m.state).mixEpoch).toBe(0);
  });

  it("a received turn is 0 or last_mixed + 1 with that secret held; else refused, nothing moves (V12)", () => {
    const { R } = after("accept", 14);
    const before = JSON.stringify(R.braid, (_k, v) => (v instanceof Uint8Array ? hex(v) : v));
    // MUTATION: mix_epoch taken without holding the secret — the roots split.
    expect(acceptTurn(R.braid, 2)).toEqual({ ok: false, reason: "pq-mix-refused" });
    expect(acceptTurn(newBraid("responder", SESSION_ID), 1)).toEqual({
      ok: false,
      reason: "pq-mix-refused",
    });
    expect(acceptTurn(R.braid, 1.5)).toEqual({ ok: false, reason: "pq-mix-refused" });
    const ok = acceptTurn(R.braid, 1);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.state.lastMixed).toBe(1);
      expect(ok.x).toEqual(R.braid.unmixed!.secret);
      expect(acceptTurn(ok.state, 1)).toEqual({ ok: false, reason: "pq-mix-refused" });
    }
    // The state handed in never moved.
    expect(JSON.stringify(R.braid, (_k, v) => (v instanceof Uint8Array ? hex(v) : v))).toBe(before);
    expect(acceptTurn(R.braid, 0)).toMatchObject({ ok: true, x: new Uint8Array(32) });
  });

  it("the root turn names the epoch, and refuses a secret named as nothing", () => {
    const x = new Uint8Array(32).fill(7);
    const a = deriveRootSuite2(RK0, dhOf(2), 1, x).rootKey;
    const b = deriveRootSuite2(RK0, dhOf(2), 2, x).rootKey;
    expect(hex(a)).not.toBe(hex(b));
    // MUTATION: a secret accepted under mix_epoch 0 — "nothing" and "epoch e" one reading.
    expect(() => deriveRootSuite2(RK0, dhOf(2), 0, x)).toThrow(/zero block/);
  });
});

describe("receiving: refusals move nothing (V12)", () => {
  it("a block no role writes is refused by name", () => {
    const I = newBraid("initiator", SESSION_ID); // K(1)
    const R = newBraid("responder", SESSION_ID); // E(1)
    const crypto = seededCrypto("kinds");
    // MUTATION: kinds not held to the sender's role — an E(e) block read as a K(e) one.
    expect(receiveBlock(I, someBlock({ kind: PQ_KIND.KEY }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
    expect(receiveBlock(R, someBlock({ kind: PQ_KIND.C1 }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
    expect(receiveBlock(R, someBlock({ kind: PQ_KIND.C2 }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
    // A C1 to a key owner that has sent no key yet: no honest E(e) has a header.
    expect(receiveBlock(I, someBlock({ kind: PQ_KIND.C1 }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
    // A newer epoch: only K(current)'s notice, only `none`.
    expect(receiveBlock(R, someBlock({ epoch: 2, kind: PQ_KIND.KEY }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
    expect(receiveBlock(R, someBlock({ epoch: 3 }), crypto)).toEqual({
      ok: false,
      reason: "pq-epoch-ahead",
    });
    expect(receiveBlock(I, someBlock({ epoch: 2 }), crypto)).toEqual({
      ok: false,
      reason: "pq-epoch-ahead",
    });
    // A notice for an exchange this side never completed.
    expect(receiveBlock(R, someBlock({ epoch: 2 }), crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
  });

  it("a malformed block: `none` with an index or a chunk, a chunk not 192 bytes, a kind out of range", () => {
    const R = newBraid("responder", SESSION_ID);
    const crypto = seededCrypto("malformed");
    const chunk = new Uint8Array(192);
    chunk[5] = 1;
    for (const b of [
      someBlock({ index: 1 }),
      someBlock({ chunk }),
      someBlock({ kind: PQ_KIND.KEY, chunk: new Uint8Array(191) }),
      someBlock({ kind: 4 as never }),
      someBlock({ kind: PQ_KIND.KEY, index: 65536 }),
      someBlock({ epoch: -1 }),
    ]) {
      // MUTATION: a malformed `none` accepted — the idle slot carries a covert byte.
      expect(receiveBlock(R, b, crypto)).toEqual({ ok: false, reason: "pq-block-malformed" });
    }
  });

  it("an older epoch's codeword is ignored and never stored; a duplicate is dropped", () => {
    const { I, R } = after("older", 16); // epoch 2 under way: R is K(2), I is E(2)
    expect(I.braid.epoch).toBe(2);
    const c = I.crypto;
    const old = someBlock({
      epoch: 1,
      kind: PQ_KIND.KEY,
      index: 3,
      chunk: new Uint8Array(192).fill(9),
    });
    const got = receiveBlock(I.braid, old, c);
    expect(got.ok && got.events).toEqual(["ignored"]);
    // MUTATION: an older epoch's codeword filed — held beyond the current epoch.
    expect(got.ok && heldCodewords(got.state)).toBe(heldCodewords(I.braid));
    // Applying the same block twice moves nothing the second time (a late copy opened
    // from the skipped-key store).
    const last = R.braid;
    const key = nextBlock(last, R.crypto).block;
    const once = receiveBlock(I.braid, key, c);
    expect(once.ok).toBe(true);
    if (once.ok) {
      const twice = receiveBlock(once.state, key, c);
      expect(twice.ok && twice.events).toEqual(["duplicate"]);
      expect(twice.ok && heldCodewords(twice.state)).toBe(heldCodewords(once.state));
    }
  });

  it("K(e) holds at most five C1 codewords and one C2: a repeated index, or one past a decoded stream, is not stored", () => {
    // After 12 messages of strict alternation: I (K(1)) has five C1 from R and no C2.
    const { I, R } = after("cap", 12);
    expect(I.braid.owner!.c1).not.toBeNull();
    expect(heldCodewords(I.braid)).toBe(0);
    // R's next C1 codewords (indices 6, 7, …) arrive after the stream decoded.
    let r = R.braid;
    let i = I.braid;
    for (let n = 0; n < 3; n++) {
      const out = nextBlock(r, R.crypto);
      r = out.state;
      if (out.block.kind !== PQ_KIND.C1) continue;
      const got = receiveBlock(i, out.block, I.crypto);
      // MUTATION: codewords filed past a decoded stream — held beyond the bound.
      expect(got.ok && got.events).toEqual(["duplicate"]);
      if (got.ok) i = got.state;
      expect(heldCodewords(i)).toBe(0);
    }
    // Before decoding: the same index twice is filed once.
    const fresh = after("cap2", 4); // I has two C1 (indices 0, 1)
    const c1Again = run("cap2", 4, alternate).messages[3].block;
    const again = receiveBlock(fresh.I.braid, c1Again, fresh.I.crypto);
    expect(again.ok && again.events).toEqual(["duplicate"]);
    expect(again.ok && heldCodewords(again.state)).toBe(heldCodewords(fresh.I.braid));
  });

  it("a C2 whose pad is not zero is pq-chunk-malformed at K(e)", () => {
    const r = run("c2pad", 16, alternate, {
      tamper: (from, b) => {
        if (from !== "responder" || b.kind !== PQ_KIND.C2) return b;
        const chunk = b.chunk.slice();
        chunk[170] ^= 0x01; // the 32 zero bytes after c2 ∥ mac_e
        return { ...b, chunk };
      },
    });
    // MUTATION: the C2 pad not checked — a covert tail rides an accepted stream.
    expect(r.I.braid.failed).toBe("pq-chunk-malformed");
    expect([r.I.braid.owner, r.I.braid.encapsulator, r.I.braid.unmixed]).toEqual([
      null,
      null,
      null,
    ]);
    expect(r.I.braid.lastMixed).toBe(0);
  });

  it("erases what it must: m once c2 is made, the seed and the streams when the epoch ends", () => {
    const early = after("erase", 2); // R (E(1)) has the header: c1 made, m held
    expect(early.R.braid.encapsulator!.m).toHaveLength(32);
    const made = after("erase", 13); // R holds all of KEY: c2 made
    // MUTATION: m kept after c2 — the epoch's secret derivable from the state.
    expect(made.R.braid.encapsulator!.m).toBeNull();
    expect(made.R.braid.encapsulator!.c2Block).not.toBeNull();
    const done = after("erase", 14); // I decapsulated: it is E(2), nothing of epoch 1 kept
    expect(done.I.braid.owner).toBeNull();
    expect(done.I.braid.encapsulator).toMatchObject({
      keyWords: [],
      header: null,
      m: null,
      c1: null,
    });
  });

  it("counts the round trips within ONE epoch: a session whose epochs complete never stalls", () => {
    const r = run("counts", 600, alternate, { quiet: true });
    // MUTATION: the count not reset when an epoch ends (`enterEpoch`) — every long session
    // "stalls" at its 32nd round trip.
    expect(r.firstStall).toBeNull();
    expect(r.peak).toBeLessThanOrEqual(10);
    expect(r.I.braid.lastMixed).toBeGreaterThan(30);
  });

  it("never changes the state it was handed", () => {
    const { I } = after("pure", 9);
    const snapshot = JSON.stringify(I.braid, (_k, v) => (v instanceof Uint8Array ? hex(v) : v));
    const c = I.crypto;
    nextBlock(I.braid, c);
    mixForTurn(I.braid);
    acceptTurn(I.braid, 0);
    receiveBlock(
      I.braid,
      someBlock({ kind: PQ_KIND.C1, chunk: new Uint8Array(192).fill(3), index: 7 }),
      c,
    );
    // MUTATION: a function changing its argument — a refused message would leave a moved state.
    expect(JSON.stringify(I.braid, (_k, v) => (v instanceof Uint8Array ? hex(v) : v))).toBe(
      snapshot,
    );
  });
});

describe("failures of an exchange: delivered, never mixed, named", () => {
  /** Run strict alternation with E's crypto for encapsulate2 replaced. */
  function encapsulatorFails(err: Error) {
    nextId = 0;
    const I = party("initiator", "fail");
    const R = party("responder", "fail");
    R.crypto = {
      ...R.crypto,
      encapsulate2: () => {
        throw err;
      },
    };
    let failed: unknown = null;
    for (let i = 0; i < 14 && failed === null; i++) {
      const from = alternate(i) === "initiator" ? I : R;
      const to = from === I ? R : I;
      const d = deliver(to, send(from));
      if (d.ok) failed = (d.events as unknown[]).find(e => typeof e === "object") ?? null;
    }
    return { R, failed };
  }

  it.each([
    [new core.PqEkMismatchError(), "pq-ek-mismatch"],
    [new core.PqEkInvalidError(), "pq-ek-invalid"],
    [new core.PqC1MismatchError(), "pq-c1-mismatch"],
  ] as const)("E(e): %p is %s", (err, name) => {
    const { R, failed } = encapsulatorFails(err);
    // MUTATION: the core's refusal folded into a fault, or the epoch kept going.
    expect(failed).toEqual({ failed: name });
    expect(R.braid.failed).toBe(name);
    expect(R.braid.unmixed).toBeNull();
    // T-4: m and the streams erased at the failure (m once c2 is made, or now).
    // MUTATION: fail() keeping the parts — the seed or m outlive the exchange.
    expect([R.braid.owner, R.braid.encapsulator]).toEqual([null, null]);
    // A failed braid sends `none` and mixes nothing.
    expect(nextBlock(R.braid, R.crypto).block.kind).toBe(PQ_KIND.NONE);
    expect(mixForTurn(R.braid).mixEpoch).toBe(0);
  });

  it("E(e): an error that is not one of the three named is thrown, never folded", () => {
    expect(() => encapsulatorFails(new Error("a fault"))).toThrow("a fault");
  });

  it("a KEY whose pad is not zero is pq-chunk-malformed", () => {
    nextId = 0;
    const I = party("initiator", "pad");
    const R = party("responder", "pad");
    // A key owner whose KEY stream carries a non-zero pad byte.
    I.crypto = {
      ...I.crypto,
      rsEncode: (data, index) => {
        const d = data.slice();
        if (d.length === 1344) d[1343] = 1;
        return core.rsEncode(d, index);
      },
    };
    for (let i = 0; i < 13; i++) {
      const from = alternate(i) === "initiator" ? I : R;
      deliver(from === I ? R : I, send(from));
    }
    // MUTATION: the pad not checked — a stream with a covert tail accepted.
    expect(R.braid.failed).toBe("pq-chunk-malformed");
    expect([R.braid.owner, R.braid.encapsulator, R.braid.unmixed]).toEqual([null, null, null]);
  });
});

describe("the epoch derivation through the module (V3)", () => {
  it("is the vectors' H_e, s_e and mac_e", () => {
    const v3 = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "vectors", "suite2-epoch.json"), "utf8"),
    ) as { base: Record<string, any> };
    const b = v3.base;
    const u = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
    const d = deriveEpoch(
      {
        sessionId: u(b.session_id),
        epoch: b.epoch,
        rho: u(b.rho),
        ekHash: u(b.ek_hash),
        c1: u(b.c1),
        c2: u(b.c2),
      },
      u(b.k),
    );
    expect([hex(d.transcriptHash), hex(d.secret), hex(d.mac)]).toEqual([
      b.transcript_hash,
      b.epoch_secret,
      b.mac,
    ]);
  });
});

// ---------------------------------------------------------------------------
// Each rule a review asked to hold, with its MUTATION.

const snap = (s: BraidState) =>
  JSON.stringify(s, (_k, v) => (v instanceof Uint8Array ? hex(v) : v));

/** A driver for hand-placed crossings: deliver now, or hold a message for later. */
function crossing(label: string) {
  nextId = 0;
  const I = party("initiator", label);
  const R = party("responder", label);
  const ok = (to: Party, m: Message) => {
    const d = deliver(to, m);
    expect({ id: m.id, d }).toMatchObject({ id: m.id, d: { ok: true } });
    return d;
  };
  return { I, R, ok };
}

describe("crossing messages close the gate between two parties", () => {
  /** Epoch 1 up to the point both crossings start from: I has KEY 7 held, then the C2. */
  function upToTheNotice(label: string) {
    const c = crossing(label);
    const { I, R, ok } = c;
    for (let n = 0; n < 7; n++) ok(R, send(I)); // KEY 0..6, chain 1
    for (let n = 0; n < 5; n++) ok(I, send(R)); // C1 0..4, chain 2 (R's turn, mix 0)
    const m3 = send(I); // I's turn: chain 3, mix 0, KEY 7 (no C2 seen yet) — HELD
    expect(m3).toMatchObject({ chain: 3, mixEpoch: 0, block: { kind: PQ_KIND.KEY } });
    const c2 = send(R); // still chain 2 (R has not seen chain 3): the C2
    expect(c2).toMatchObject({ chain: 2, block: { kind: PQ_KIND.C2 } });
    ok(I, c2); // I decapsulates: it is E(2), holds s_1 with peerHolds
    expect(I.braid).toMatchObject({ epoch: 2, unmixed: { epoch: 1, peerHolds: true } });
    const m4 = send(I); // chain 3 again, NOT a turn: mix 0, and the notice (none, e2)
    expect(m4).toMatchObject({ chain: 3, mixEpoch: 0, block: { epoch: 2, kind: PQ_KIND.NONE } });
    ok(R, m3); // R takes chain 3 (acceptTurn 0); KEY 7 is a duplicate
    return { ...c, m4 };
  }

  it("E(e) mixes first: the notice on a chain that is not a turn, then E(e)'s own turn", () => {
    const { I, R, ok, m4 } = upToTheNotice("crossE");
    ok(R, m4); // the notice: R becomes K(2), gated, s_1 known held by I
    expect(R.braid).toMatchObject({
      epoch: 2,
      lastMixed: 0,
      unmixed: { epoch: 1, peerHolds: true },
    });
    const m5 = send(R); // R's turn (chain 4): R mixes epoch 1, and KEY 0 of epoch 2 rides it
    // MUTATION: E(e) not mixing on the notice (peerHolds unset) — epoch 1 never mixed here.
    expect(m5).toMatchObject({
      chain: 4,
      mixEpoch: 1,
      block: { epoch: 2, kind: PQ_KIND.KEY, index: 0 },
    });
    // THE RECEIVE ORDER: the first KEY of epoch 2 rides the turn that
    // mixes epoch 1. Its block alone, before the turn, is a gate passed …
    expect(receiveBlock(I.braid, m5.block, I.crypto)).toEqual({ ok: false, reason: "pq-kind" });
    // … and through the one entry point, which takes the turn first, it is accepted,
    // with the secret the root turn mixes.
    // MUTATION: receiveMessage reading the block before the turn — refused, and every
    // later message of the chain with it (the session dead one way).
    const through = receiveMessage(I.braid, { mixEpoch: m5.mixEpoch }, m5.block, I.crypto);
    expect(through.ok && through.state.lastMixed).toBe(1);
    expect(through.ok && through.x).toEqual(I.braid.unmixed!.secret);
    ok(I, m5); // the harness delivers through receiveMessage too
    expect([I.braid.lastMixed, R.braid.lastMixed]).toEqual([1, 1]);
    expect(I.roots.get(4)).toBe(R.roots.get(4));
  });

  it("K(e+1) is gated: the notice on a chain its receiver had already turned past sends none", () => {
    const { I, R, ok, m4 } = upToTheNotice("crossGated");
    const mA = send(R); // R turned (chain 4) before the notice: mix 0 (it does not know)
    expect(mA).toMatchObject({ chain: 4, mixEpoch: 0 });
    ok(R, m4); // the notice, on chain 3: no turn for R now
    const mB = send(R); // R sends on chain 4 again: no turn, epoch 1 unmixed — GATED
    // MUTATION: the gate removed — K(2) samples with epoch 1 unmixed (two secrets, one slot).
    expect(mB).toMatchObject({ chain: 4, mixEpoch: 0, block: { epoch: 2, kind: PQ_KIND.NONE } });
    ok(I, mA);
    ok(I, mB);
    const mC = send(I); // I's turn (chain 5): K(1) mixes epoch 1
    expect(mC).toMatchObject({ chain: 5, mixEpoch: 1 });
    ok(R, mC);
    const mD = send(R); // R's turn (chain 6): the gate is open, KEY 0 of epoch 2
    expect(mD).toMatchObject({
      chain: 6,
      mixEpoch: 0,
      block: { epoch: 2, kind: PQ_KIND.KEY, index: 0 },
    });
    ok(I, mD);
    expect([I.braid.lastMixed, R.braid.lastMixed]).toEqual([1, 1]);
    for (const chain of [3, 4, 5, 6]) expect(I.roots.get(chain)).toBe(R.roots.get(chain));
  });
});

describe("the receive contract and a gate the peer passes", () => {
  it("a KEY of epoch e+1 before epoch e is mixed here is pq-kind: nothing stored, no m drawn", () => {
    const { I } = after("passed", 14); // I is E(2) holding s_1, epoch 1 unmixed
    // A dishonest R samples epoch 2's key at once (skipping its notice and its turn).
    const crypto = seededCrypto("rogue");
    const seed = crypto.drawSeed();
    const k = crypto.splitKey(seed);
    const keyData = new Uint8Array(1344);
    keyData.set(k.header, 0);
    keyData.set(k.vector, 64);
    for (let index = 0; index < 7; index++) {
      const block: PqBlock = {
        epoch: 2,
        kind: PQ_KIND.KEY,
        index,
        chunk: core.rsEncode(keyData, index),
      };
      // MUTATION: the door not checking last_mixed — six stored, m drawn, then a throw.
      expect(receiveBlock(I.braid, block, I.crypto)).toEqual({ ok: false, reason: "pq-kind" });
    }
  });
});

describe("the notice, the C2 pad and the invariants", () => {
  it("a notice before any C2 was sent is pq-kind (K(e) cannot have decapsulated it)", () => {
    const { R } = after("noticeEarly", 13); // R holds all of KEY: s_1 made, no C2 sent yet
    expect(R.braid.encapsulator!.c2Next).toBe(0);
    expect(R.braid.unmixed).toMatchObject({ epoch: 1 });
    // MUTATION: "completed" on holding s_e alone — peerHolds set, then a mix the peer lacks.
    expect(receiveBlock(R.braid, someBlock({ epoch: 2 }), R.crypto)).toEqual({
      ok: false,
      reason: "pq-kind",
    });
  });

  it("a C2 with a non-zero pad fails on the message that carried it, C1 complete or not", () => {
    const { I } = after("c2early", 4); // I (K(1)) holds two C1 codewords
    const c2 = new Uint8Array(192);
    c2[180] = 1;
    const got = receiveBlock(I.braid, someBlock({ kind: PQ_KIND.C2, chunk: c2 }), I.crypto);
    // MUTATION: the pad judged only at decapsulation — the C2 stored, KEY stopped, no failure named.
    expect(got.ok && got.events).toEqual([{ failed: "pq-chunk-malformed" }]);
    expect(got.ok && got.state.failed).toBe("pq-chunk-malformed");
  });

  it("mixForTurn throws on a held secret that is not last_mixed + 1, as holdSecret does", () => {
    const { I } = after("invariant", 14);
    const broken: BraidState = { ...I.braid, unmixed: { ...I.braid.unmixed!, epoch: 3 } };
    // MUTATION: answered 0 — an epoch silently never mixed.
    expect(() => mixForTurn(broken)).toThrow(/gate was passed/);
  });

  it("nextBlock refuses a running braid with neither part, by name", () => {
    const broken: BraidState = { ...newBraid("responder", SESSION_ID), encapsulator: null };
    expect(() => nextBlock(broken, braidCoreCrypto)).toThrow(
      /neither a key owner's nor an encapsulator's part/,
    );
  });

  it("a failure clears an unmixed secret too", () => {
    // White-box: an honest peer never makes a failure while a secret is unmixed (the
    // gate). A K(1) state given one, then a C2 with a bad pad.
    const { I } = after("s4", 9);
    const held: BraidState = {
      ...I.braid,
      unmixed: { epoch: 1, secret: new Uint8Array(32).fill(7), peerHolds: false },
    };
    const c2 = new Uint8Array(192);
    c2[170] = 1;
    const got = receiveBlock(held, someBlock({ kind: PQ_KIND.C2, chunk: c2 }), I.crypto);
    // MUTATION: fail() keeping unmixed — a secret that can never be mixed kept for 30 days.
    expect(got.ok && got.state.unmixed).toBeNull();
  });
});

describe("the stall rule R: round trips, never messages", () => {
  /** A new peer chain, as the ratchet hands it over: its turn (`mix_epoch` 0), then its block. */
  function turnOnto(s: BraidState, block: PqBlock, crypto: BraidCrypto): BraidState {
    const got = receiveMessage(s, { mixEpoch: 0 }, block, crypto);
    expect(got.ok).toBe(true);
    return got.ok ? got.state : s;
  }

  it("one-way traffic never counts, however long", () => {
    const r = run("oneway", 600, () => "initiator", { quiet: true });
    // MUTATION: a round trip counted per message read (in `receiveBlock`) — R stalls at 32.
    expect(r.firstStall).toBeNull();
    expect([r.I.braid.roundTripsInEpoch, r.R.braid.roundTripsInEpoch]).toEqual([0, 0]);
  });

  it("two honest bursts of 300, twice over: never stalled, and the epochs complete", () => {
    // K(1) sends 300; E(1) answers 300 before K(1) reads any (held, then released at once);
    // and again. The 256/256 counters stalled E(1) at its 256th send.
    const burst = (i: number): SessionRole =>
      Math.floor(i / 300) % 2 === 0 ? "initiator" : "responder";
    const r = run("bursts300", 1200, burst, {
      quiet: true,
      fate: i => (burst(i) === "responder" ? "later" : "now"),
      release: (held, i) => (i % 600 === 599 ? held : []),
    });
    // MUTATION: a round trip counted per message of a peer chain, not per chain — stalled
    // inside the first burst.
    expect(r.firstStall).toBeNull();
    expect(r.peak).toBeLessThanOrEqual(2);
    expect(r.I.braid.lastMixed).toBeGreaterThanOrEqual(1);
    expect(r.I.braid.epoch).toBeGreaterThanOrEqual(2);
  });

  it("a direction held back never counts: 600 alternating sends, every one of R's held", () => {
    const r = run("held", 600, alternate, {
      quiet: true,
      fate: i => (i % 2 === 1 ? "later" : "now"),
      // The network lets R's 300 through at the end: one chain, one round trip.
      release: (held, i) => (i === 599 ? held : []),
    });
    // MUTATION: messages counted each way (the 256/256 rule) — R, 300 sent and 300 read,
    // stalled at its 256th; or a round trip per message — I stalled on the release.
    expect(r.firstStall).toBeNull();
    expect(r.roundTrips[598]).toBe(0);
    // Released, R's chain is one round trip for K(1), which reads its C1 and C2 and
    // decapsulates: the epoch ends for it and its count starts again.
    expect(r.peak).toBe(0);
    expect([r.I.braid.epoch, r.I.braid.roundTripsInEpoch]).toEqual([2, 0]);
  });

  it("a peer that answers only `none` of the current epoch: K(1) stalled at its 32nd round trip, not its 31st", () => {
    let s = newBraid("initiator", SESSION_ID);
    const crypto = seededCrypto("r3");
    s = nextBlock(s, crypto).state; // the handshake's chain: epoch 1's
    for (let n = 1; n <= PQ_STALL_ROUND_TRIPS + 8; n++) {
      s = turnOnto(s, someBlock({ epoch: 1 }), crypto);
      // MUTATION: only codeword-carrying blocks counted — a peer that answers `none` never
      // stalls; or the bound off by one — stalled at 31 or 33.
      expect({ n, roundTrips: s.roundTripsInEpoch, stalled: isStalled(s) }).toEqual({
        n,
        roundTrips: n,
        stalled: n >= PQ_STALL_ROUND_TRIPS,
      });
      s = mixForTurn(s).state;
      s = nextBlock(s, crypto).state;
    }
    expect(s.epoch).toBe(1);
  });

  it("a peer that keeps naming the previous epoch is stalled at its 32nd round trip", () => {
    const { I } = after("r1", 14); // I decapsulated: it is E(2); its chain began in epoch 1
    let s = I.braid;
    expect([s.epoch, s.sendChainEpoch, s.roundTripsInEpoch]).toEqual([2, 1, 0]);
    for (let n = 1; n <= PQ_STALL_ROUND_TRIPS + 8; n++) {
      s = mixForTurn(s).state; // I turns (the first mixes epoch 1): its chain begins in 2
      s = nextBlock(s, I.crypto).state;
      s = turnOnto(s, someBlock({ epoch: 1 }), I.crypto); // the peer answers, naming epoch 1
      // MUTATION: the round trip counted from the block (after `receiveBlock`'s older-epoch
      // return) — 600 round trips and never stalled, as before D5.
      expect({ n, stalled: isStalled(s) }).toEqual({ n, stalled: n >= PQ_STALL_ROUND_TRIPS });
    }
    expect([s.epoch, s.lastMixed]).toEqual([2, 1]);
  });

  it("a peer chain answering a chain begun before this epoch is no round trip of it; the count resets at the epoch's end", () => {
    const before = after("reset", 13); // I is K(1), about to decapsulate
    expect(before.I.braid.roundTripsInEpoch).toBeGreaterThan(0);
    const { I } = after("reset", 14); // decapsulated: E(2)
    // MUTATION: the count not reset in `enterEpoch` — carried into the next epoch; or
    // `sendChainEpoch` moved there — a chain begun in epoch 1 counted in epoch 2.
    expect([I.braid.epoch, I.braid.roundTripsInEpoch, I.braid.sendChainEpoch]).toEqual([2, 0, 1]);
    let s = I.braid;
    for (let n = 0; n < 40; n++) {
      const got = acceptTurn(s, 0);
      expect(got.ok).toBe(true);
      if (got.ok) s = got.state;
    }
    // MUTATION: every accepted turn counted, whatever chain it answers.
    expect(s.roundTripsInEpoch).toBe(0);
    s = mixForTurn(s).state;
    expect(s.sendChainEpoch).toBe(2);
    const got = acceptTurn(s, 0);
    expect(got.ok && got.state.roundTripsInEpoch).toBe(1);
  });

  it("the responder has no chain before its first turn; the initiator's first is epoch 1's", () => {
    // MUTATION: the responder starting at epoch 1 — the initiator's chain 3 counted before
    // the responder sent anything; the initiator at 0 — its handshake chain never answered.
    expect(newBraid("responder", SESSION_ID).sendChainEpoch).toBe(0);
    expect(newBraid("initiator", SESSION_ID).sendChainEpoch).toBe(1);
    const r = run("first", 2, alternate);
    expect([r.I.braid.roundTripsInEpoch, r.R.braid.sendChainEpoch]).toEqual([1, 1]);
  });

  it("a failed braid is never stalled: its failure drives its own replacement", () => {
    const r = result("macForged");
    const counted: BraidState = { ...r.I.braid, roundTripsInEpoch: PQ_STALL_ROUND_TRIPS + 1 };
    expect(counted.failed).toBe("pq-epoch-confirmation-failed");
    // MUTATION: `failed` not read by isStalled — one session replaced twice for one fault.
    expect(isStalled(counted)).toBe(false);
  });

  it("every one of the twelve scripts and the seeded random schedules, delivered in order: at most 10", () => {
    const senders = (s: Scenario): SessionRole[] =>
      result(s).script.map(line => line.split(" ")[1] as SessionRole);
    const schedules: Array<[string, SessionRole[]]> = (Object.keys(SCENARIOS) as Scenario[]).map(
      s => [s, senders(s)],
    );
    for (const seed of [1, 2, 3]) {
      const rng = seeded(`in-order-${seed}`);
      const out: SessionRole[] = [];
      while (out.length < 900) {
        const who: SessionRole = rng(1)[0] < 128 ? "initiator" : "responder";
        for (let n = 1 + (rng(1)[0] % 12); n > 0; n--) out.push(who);
      }
      schedules.push([`random-${seed}`, out.slice(0, 900)]);
    }
    const peaks = schedules.map(([name, who]) => {
      // Honest senders, every message delivered at once: the proof's ordinary case.
      const r = run(`in-order-${name}`, who.length, i => who[i], { quiet: true });
      return { name, peak: r.peak, mixed: r.I.braid.lastMixed };
    });
    // MUTATION: a round trip counted per message, or the count not reset when an epoch
    // ends — a peak past the proof's 10 (at most 8 for K(e), 10 for E(e)).
    for (const p of peaks)
      expect({ name: p.name, over: p.peak > 10 }).toEqual({ name: p.name, over: false });
    // The long ones complete their epochs (the bound is not met by nothing happening).
    expect(peaks.filter(p => p.mixed >= 3).length).toBeGreaterThanOrEqual(5);
  });

  it("the twelve scripts as played: only the peer that never sends C2 reaches 32", () => {
    for (const s of Object.keys(SCENARIOS) as Scenario[]) {
      const r = result(s);
      // MUTATION: the bound not met by `neverC2`, or met by an honest script.
      expect({ s, stalled: r.firstStall !== null }).toEqual({ s, stalled: s === "neverC2" });
      if (s !== "neverC2") expect({ s, under: r.peak < 16 }).toEqual({ s, under: true });
    }
  });

  it("codeword 0 lost, single-message chains: the worst honest case found, under 32", () => {
    // The first KEY message lost: E(1) has the header only at the seventh codeword, so its
    // C1 start late and the C2 later still (13 to 15 round trips).
    const r = run("lost0", 60, alternate, { fate: i => (i === 0 ? "lost" : "now") });
    expect(r.firstStall).toBeNull();
    expect(r.peak).toBeLessThan(PQ_STALL_ROUND_TRIPS);
    expect(r.I.braid.lastMixed).toBeGreaterThanOrEqual(1);
  });

  /**
   * The stress profiles (11 × 25 seeds, its 612,500 sends: crossing, bursts, loss to
   * 60%, delay to 40 sends, duplicates), seeded: no honest run stalls, and none comes near 32.
   */
  const PROFILES: Array<{
    name: string;
    sends: number;
    burst: number;
    loss: number;
    later: number;
    delay: number;
    twice: number;
  }> = [
    {
      name: "near-alternation, crossing, delay <= 3",
      sends: 600,
      burst: 2,
      loss: 0,
      later: 0.3,
      delay: 3,
      twice: 0,
    },
    {
      name: "bursty, 30% loss, delay <= 12",
      sends: 1200,
      burst: 12,
      loss: 0.3,
      later: 0.2,
      delay: 12,
      twice: 0,
    },
    {
      name: "bursty, delay <= 40",
      sends: 1500,
      burst: 12,
      loss: 0,
      later: 0.4,
      delay: 40,
      twice: 0,
    },
    {
      name: "mixed, 20% loss, delay <= 10",
      sends: 1200,
      burst: 6,
      loss: 0.2,
      later: 0.2,
      delay: 10,
      twice: 0,
    },
    { name: "bursts mean 100", sends: 4000, burst: 200, loss: 0, later: 0, delay: 0, twice: 0 },
    { name: "bursts mean 50", sends: 4000, burst: 100, loss: 0, later: 0, delay: 0, twice: 0 },
    { name: "bursts mean 20", sends: 4000, burst: 40, loss: 0, later: 0, delay: 0, twice: 0 },
    { name: "60% loss", sends: 2500, burst: 3, loss: 0.6, later: 0, delay: 0, twice: 0 },
    {
      name: "45% loss, delay <= 25, 30% duplicates",
      sends: 2500,
      burst: 4,
      loss: 0.45,
      later: 0.2,
      delay: 25,
      twice: 0.3,
    },
    { name: "40% duplicates", sends: 1500, burst: 4, loss: 0, later: 0, delay: 0, twice: 0.4 },
    {
      name: "pure crossing, no loss, delay <= 2",
      sends: 1500,
      burst: 1,
      loss: 0,
      later: 0.5,
      delay: 2,
      twice: 0,
    },
  ];

  it("the 275 stress runs, seeded: 0 stalls, every peak under 32", () => {
    const table: Array<{
      name: string;
      runs: number;
      stalls: number;
      peak: number;
      mixed: number;
    }> = [];
    for (const p of PROFILES) {
      const row = { name: p.name, runs: 0, stalls: 0, peak: 0, mixed: 0 };
      for (let seed = 0; seed < 25; seed++) {
        const rng = seeded(`profile:${p.name}:${seed}`);
        const u = () => rng(2).reduce((a, b) => a * 256 + b, 0) / 65536;
        let left = 0;
        let who: SessionRole = "initiator";
        const r = run(
          `profile:${p.name}:${seed}`,
          p.sends,
          () => {
            if (left === 0) {
              who = u() < 0.5 ? "initiator" : "responder";
              left = 1 + Math.floor(u() * p.burst);
            }
            left -= 1;
            return who;
          },
          {
            quiet: true,
            fate: () => {
              const x = u();
              return x < p.loss
                ? "lost"
                : x < p.loss + p.later
                  ? "later"
                  : x < p.loss + p.later + p.twice
                    ? "twice"
                    : "now";
            },
            release: (held, i) => held.filter(h => i - h.step >= 1 + Math.floor(u() * p.delay)),
          },
        );
        row.runs += 1;
        if (r.firstStall !== null) row.stalls += 1;
        row.peak = Math.max(row.peak, r.peak);
        row.mixed += Math.min(r.I.braid.lastMixed, r.R.braid.lastMixed);
        // Honest traffic: no braid refusal, no failure.
        expect([r.I.braid.failed, r.R.braid.failed]).toEqual([null, null]);
      }
      table.push(row);
    }
    // MUTATION: a round trip counted per message, the count not reset when an epoch ends,
    // or `mixForTurn` not marking the chain's epoch — stalls, or the peaks move; the bound
    // at 13 or below — the 60% loss profile stalls.
    expect(table.map(t => ({ name: t.name, stalls: t.stalls }))).toEqual(
      PROFILES.map(p => ({ name: p.name, stalls: 0 })),
    );
    for (const t of table)
      expect({ name: t.name, under: t.peak < PQ_STALL_ROUND_TRIPS }).toEqual({
        name: t.name,
        under: true,
      });
    expect(table.reduce((n, t) => n + t.runs, 0)).toBe(275);
    // Epochs do complete in every profile: a peak is not small because nothing happened.
    for (const t of table)
      expect({ name: t.name, mixed: t.mixed > 0 }).toEqual({ name: t.name, mixed: true });
    // The instrument could have shown a stall: the 60% loss profile goes past the lossless
    // bound (10), and stays in the worst honest region the proof names (13 to 15).
    const lossiest = table.find(t => t.name === "60% loss")!;
    expect(lossiest.peak).toBeGreaterThan(10);
    expect(lossiest.peak).toBeLessThan(16);
  });
});

describe("purity on every shape", () => {
  it("no function changes its input, and nothing it returns aliases it — with a secret held", () => {
    const { I, R } = after("pure2", 14); // I holds s_1 unmixed (peerHolds); R holds s_1 too
    for (const p of [I, R]) {
      const before = snap(p.braid);
      const outs = [
        mixForTurn(p.braid),
        acceptTurn(p.braid, 1),
        nextBlock(p.braid, p.crypto),
        receiveBlock(p.braid, someBlock({ epoch: p.braid.epoch }), p.crypto),
      ];
      // Scribble over every buffer of every result.
      const scribble = (v: unknown): void => {
        if (v instanceof Uint8Array) v.fill(0xee);
        else if (v && typeof v === "object") Object.values(v).forEach(scribble);
      };
      outs.forEach(scribble);
      // MUTATION: mixForTurn dropping the secret from its argument, or clone sharing
      // unmixed.secret — the caller's committed state changes under it.
      expect(snap(p.braid)).toBe(before);
    }
  });
});

describe("the production randomness through the braid", () => {
  it("braidCoreCrypto on both sides: epoch 1 completes, mixed at the 15th message, the roots agree", () => {
    nextId = 0;
    const I = party("initiator", "core", braidCoreCrypto);
    const R = party("responder", "core", braidCoreCrypto);
    const messages: Message[] = [];
    for (let i = 0; i < 16; i++) {
      const from = alternate(i) === "initiator" ? I : R;
      const m = send(from);
      messages.push(m);
      expect(deliver(from === I ? R : I, m)).toMatchObject({ ok: true });
    }
    expect(messages.findIndex(m => m.mixEpoch === 1) + 1).toBe(15);
    expect([I.braid.lastMixed, R.braid.lastMixed]).toEqual([1, 1]);
    for (const [chain, root] of I.roots)
      if (R.roots.has(chain)) expect(R.roots.get(chain)).toBe(root);
  });
});

describe("the root turn's fixed layout", () => {
  it("holds dh_out to 32 bytes and refuses the zero block named as an epoch", () => {
    const x = new Uint8Array(32).fill(7);
    // MUTATION: dh_out unheld — LP wraps above 65 535 and the encoding stops being one-to-one.
    for (const n of [0, 31, 33, 65568]) {
      expect(() => deriveRootSuite2(RK0, new Uint8Array(n), 1, x)).toThrow(/dh output/);
    }
    // MUTATION: a zero x accepted under mix_epoch > 0 — "epoch e mixed" over nothing.
    expect(() => deriveRootSuite2(RK0, dhOf(2), 1, new Uint8Array(32))).toThrow(
      /not the zero block/,
    );
    expect(deriveRootSuite2(RK0, dhOf(2), 0, new Uint8Array(32)).rootKey).toHaveLength(32);
  });
});

// ---------------------------------------------------------------------------
// The rules added on review (R-1 … R-6).

describe("the scenarios of the added rules, pinned in the file", () => {
  it("the door: epoch 2's KEY before epoch 1 is mixed is refused seven times, nothing moves", () => {
    const r = result("door");
    const refused = r.steps.slice(14).filter(s => s.includes("refused:pq-kind"));
    expect(refused).toHaveLength(7);
    expect(r.I.braid).toMatchObject({ epoch: 2, lastMixed: 0, unmixed: { epoch: 1 } });
    expect(r.I.braid.encapsulator).toMatchObject({ keyWords: [], header: null });
  });

  it("a notice before any C2 was sent is refused", () => {
    const r = result("noticeBeforeC2");
    expect(r.steps[13]).toMatch(/e2 none \| refused:pq-kind/);
    expect(r.R.braid.epoch).toBe(1);
  });

  it("a C2 with a non-zero pad fails on the message that carried it", () => {
    const r = result("c2PadEarly");
    expect(r.steps[4]).toMatch(/C20.*\| ok \| I e1\/m0!pq-chunk-malformed/);
  });

  it("the two crossings: E(1) mixes first; K(2) is gated, then K(1) mixes; the roots agree", () => {
    const e = result("crossingEMixes");
    expect(e.messages[e.messages.length - 1]).toMatchObject({
      from: "responder",
      mixEpoch: 1,
      block: { epoch: 2, kind: PQ_KIND.KEY, index: 0 },
    });
    expect(e.steps[15]).toMatch(/\| ok \| I e2\/m1 \| R e2\/m1/);
    expectRootsAgree(e);
    const g = result("crossingGated");
    // MUTATION: the gate removed — step 16 carries KEY 0 instead of a gated `none`.
    expect(g.steps[16]).toMatch(/R c4 mix0 e2 none/);
    expect(g.messages.find(m => m.mixEpoch === 1)).toMatchObject({ from: "initiator" });
    expect(g.steps[18]).toMatch(/R c6 mix0 e2 KEY0/);
    expectRootsAgree(g);
  });
});

describe("receiveMessage: the one receive entry point", () => {
  it("takes the turn, then the block; a refused turn or block moves nothing", () => {
    const { I } = after("rm", 14); // E(2), s_1 unmixed (peerHolds)
    const before = snap(I.braid);
    // MUTATION: the turn not taken first, or a refusal half-applied.
    expect(receiveMessage(I.braid, { mixEpoch: 2 }, someBlock({ epoch: 2 }), I.crypto)).toEqual({
      ok: false,
      reason: "pq-mix-refused",
    });
    expect(receiveMessage(I.braid, { mixEpoch: 1 }, someBlock({ epoch: 4 }), I.crypto)).toEqual({
      ok: false,
      reason: "pq-epoch-ahead",
    });
    expect(snap(I.braid)).toBe(before);
    // No turn: `x` is null; a turn of 0: the zero block.
    const plain = receiveMessage(I.braid, null, someBlock({ epoch: 2 }), I.crypto);
    expect(plain.ok && plain.x).toBeNull();
    const zero = receiveMessage(I.braid, { mixEpoch: 0 }, someBlock({ epoch: 2 }), I.crypto);
    expect(zero.ok && zero.x).toEqual(new Uint8Array(32));
  });

  it("a turn taken and its block refused: the copy of the epoch secret is erased", () => {
    const { I } = after("rmWipe", 14); // E(2), s_1 unmixed
    const secret = I.braid.unmixed!.secret;
    const copies: Uint8Array[] = [];
    const slice = Uint8Array.prototype.slice;
    const spy = jest.spyOn(Uint8Array.prototype, "slice").mockImplementation(function (
      this: Uint8Array,
      ...args: [number?, number?]
    ) {
      const out = slice.apply(this, args);
      if (out.length === 32 && out.every((b, i) => b === secret[i])) copies.push(out);
      return out;
    });
    try {
      const got = receiveMessage(I.braid, { mixEpoch: 1 }, someBlock({ epoch: 4 }), I.crypto);
      expect(got).toEqual({ ok: false, reason: "pq-epoch-ahead" });
    } finally {
      spy.mockRestore();
    }
    expect(copies.length).toBeGreaterThan(0);
    // MUTATION: the early return keeps x — a copy of s_1 left in the heap.
    for (const c of copies) expect(c.every(b => b === 0)).toBe(true);
    expect(I.braid.unmixed!.secret.some(b => b !== 0)).toBe(true);
  });
});

describe("every C2 codeword's pad is judged", () => {
  it("a second C2 with a non-zero pad, after a good one was stored, fails the braid", () => {
    const { R } = after("r4", 13); // R holds all of KEY: its next send is the C2
    let r = R.braid;
    let c2: PqBlock | null = null;
    for (let n = 0; n < 6 && !c2; n++) {
      const out = nextBlock(r, R.crypto);
      r = out.state;
      if (out.block.kind === PQ_KIND.C2) c2 = out.block;
    }
    // K(1) has not decapsulated: give it a C2 before its C1 is complete — use a fresh K.
    const k = after("r4", 4).I; // two C1 held
    const good = receiveBlock(k.braid, c2 ?? someBlock({}), k.crypto);
    expect(good.ok && good.events).toEqual(["stored"]);
    const bad = c2!.chunk.slice();
    bad[175] = 1;
    // MUTATION: only the first stored C2 judged — the repeat is a "duplicate" naming nothing.
    const second = good.ok
      ? receiveBlock(good.state, { ...c2!, index: 1, chunk: bad }, k.crypto)
      : null;
    expect(second && second.ok && second.events).toEqual([{ failed: "pq-chunk-malformed" }]);
  });
});

describe("misbehaviour pinned, and a randomized schedule", () => {
  /** Strict alternation with R's (or I's) blocks bent by `tamper`; the first failure. */
  function bent(label: string, tamper: (from: SessionRole, b: PqBlock) => PqBlock, count = 20) {
    const r = run(label, count, alternate, { tamper });
    return r;
  }

  it("a flipped C1 codeword: implicit rejection, caught by mac_e", () => {
    const r = bent("flipC1", (from, b) => {
      if (from !== "responder" || b.kind !== PQ_KIND.C1 || b.index !== 2) return b;
      const chunk = b.chunk.slice();
      chunk[10] ^= 1;
      return { ...b, chunk };
    });
    // MUTATION: mac_e unchecked — a wrong K mixed, the roots split.
    expect(r.I.braid.failed).toBe("pq-epoch-confirmation-failed");
    expect(r.messages.some(m => m.mixEpoch !== 0)).toBe(false);
  });

  it("a flipped byte of c2: the same", () => {
    const r = bent("flipC2", (from, b) => {
      if (from !== "responder" || b.kind !== PQ_KIND.C2) return b;
      const chunk = b.chunk.slice();
      chunk[5] ^= 1;
      return { ...b, chunk };
    });
    expect(r.I.braid.failed).toBe("pq-epoch-confirmation-failed");
  });

  it("the same exchange under another session id: another H_e, caught by mac_e", () => {
    nextId = 0;
    const I = party("initiator", "sid");
    const R = party("responder", "sid");
    R.braid = newBraid("responder", new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]));
    for (let i = 0; i < 16; i++) {
      const from = alternate(i) === "initiator" ? I : R;
      deliver(from === I ? R : I, send(from));
    }
    // MUTATION: the session id left out of H_e — an exchange replays into another session.
    expect(I.braid.failed).toBe("pq-epoch-confirmation-failed");
  });

  it("a key owner that samples twice in one epoch: the decoded KEY fails H(ek)", () => {
    const r = bent("twice", (from, b) => {
      if (from !== "initiator" || b.kind !== PQ_KIND.KEY || b.index < 3) return b;
      // From index 3 on, the codewords of another key (a second sampling).
      return { ...b, chunk: core.rsEncode(rogueKey()!, b.index) };
    });
    // MUTATION: H(ek) not checked against the decoded vector — c2 made to a key nobody named.
    expect(r.R.braid.failed).toBe("pq-ek-mismatch");
  });

  it.each([1, 2, 3])(
    "seeded random schedule %i: random senders and bursts, loss, delay, duplicates — nothing honest refused, no failure, the roots agree",
    seed => {
      const rng = seeded(`fuzz-${seed}`);
      let burstLeft = 0;
      let current: SessionRole = "initiator";
      const r = run(
        `fuzz-${seed}`,
        900,
        () => {
          if (burstLeft === 0) {
            current = rng(1)[0] < 128 ? "initiator" : "responder";
            burstLeft = 1 + (rng(1)[0] % 12);
          }
          burstLeft -= 1;
          return current;
        },
        {
          fate: () => {
            const x = rng(1)[0];
            return x < 64 ? "lost" : x < 104 ? "later" : x < 116 ? "twice" : "now";
          },
          release: (held, i) => held.filter(h => i - h.step >= 1 + (rng(1)[0] % 10)),
        },
      );
      // Only the stand-in ratchet's replay refusal; no braid refusal of an honest message.
      const refusals = r.steps.flatMap(s => s.match(/refused:[a-z-]+/g) ?? []);
      expect(refusals.filter(x => x !== "refused:replayed")).toEqual([]);
      expect([r.I.braid.failed, r.R.braid.failed]).toEqual([null, null]);
      expect(Math.abs(r.I.braid.epoch - r.R.braid.epoch)).toBeLessThanOrEqual(1);
      expect(Math.abs(r.I.braid.lastMixed - r.R.braid.lastMixed)).toBeLessThanOrEqual(1);
      expect(r.I.braid.lastMixed).toBeGreaterThanOrEqual(3);
      expect(r.maxHeld).toBeLessThanOrEqual(7);
      expectRootsAgree(r);
    },
  );
});
