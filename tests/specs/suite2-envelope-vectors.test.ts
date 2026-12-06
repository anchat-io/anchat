/**
 * V9: the suite of each envelope (a mixed pair), pinned in `tests/vectors/suite2-envelope.json`. TypeScript only: no
 * Go or Rust reader exists to hold it — the server reads no plaintext and no call
 * frame's envelope, and the direct payload it once read is deleted, not
 * versioned.
 *
 * Regenerate only when the format changes, deliberately:
 *
 *   WRITE_SUITE2_ENVELOPE_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/suite2-envelope-vectors -w 1
 *
 * THE FILE: `{ version, deposits, comparisons, call_frames, call_frame_refusals,
 * sender_key_carrier }`.
 *
 * `deposits`: a DM event's plan form (written under `DM_EVENT_SUITE`) and the
 *   plaintext its seal puts in a session of `session_suite` (`withSenderExtensions`,
 *   a fixed certificate and `sealed_at`): the suite field names the session's suite,
 *   and nothing else differs.
 * `comparisons`: a sealed plaintext naming `body_suite`, opened by a session of
 *   `session_suite` (`decodeDmEvent`): `read`, or the refusal by name.
 * `call_frames`: a version-2 frame whose envelopes declare suites 1 and 2.
 * `call_frame_refusals`: frames the reader refuses, with the words it refuses them in.
 * `sender_key_carrier`: a `group.sender-key` carrier sealed in a suite-2 session: the
 *   carrier names suite 2, the distribution inside keeps suite 1 (a sender-key
 *   context).
 *
 * Every value is the production code's output from fixed inputs (the sealed layer
 * and the canonical encoding draw no randomness); the reader regenerates each and
 * compares, then runs each comparison. A live suite-2 session (`suite2Pair`) carries
 * the pinned deposit plaintext and its reader opens it under the session's suite.
 */
import fs from "node:fs";
import path from "node:path";

import {
  DM_EVENT_SUITE,
  decodeDmEvent,
  encodeDmControl,
  encodeDmMessage,
  withSenderExtensions,
} from "@/data/crypto/v2/dmEvent";
import { encodeGroupSenderKey } from "@/data/crypto/v2/groupEvent";
import {
  LABEL_SENDER_KEY_DISTRIBUTION,
  SENDER_KEY_DISTRIBUTION_SUITE,
  openLabelled,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import { encodeCallFrame, parseCallFrame } from "@/data/crypto/v2/callFrame";
import { SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";
import { decryptSession, encryptSession } from "@/data/crypto/v2/sessionOps";
import { suite2Draw, suite2Pair } from "../helpers/suite2Session";

const FILE = path.join(__dirname, "..", "vectors", "suite2-envelope.json");
const WRITE = process.env.WRITE_SUITE2_ENVELOPE_VECTORS === "1";

const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));

/** A fixed certificate's bytes and seal time: the layer carries them, nothing reads them here. */
const EXTENSIONS = { senderCert: new Uint8Array(64).fill(0xce), sealedAtMs: 1_790_000_000_000 };

interface Deposit {
  name: string;
  session_suite: number;
  plan: string;
  sealed: string;
}
interface Comparison {
  name: string;
  body_suite: number;
  session_suite: number;
  plaintext: string;
  expect: "read" | "DM_EVENT_SUITE_MISMATCH";
}
interface FrameRefusal {
  name: string;
  frame: unknown;
  error: string;
}
interface File {
  version: number;
  deposits: Deposit[];
  comparisons: Comparison[];
  call_frames: Array<{ name: string; frame: unknown; suites: Record<string, number> }>;
  call_frame_refusals: FrameRefusal[];
  sender_key_carrier: { session_suite: number; sealed: string; distribution_suite: number };
}

const plans = (): Array<{ name: string; plan: Uint8Array }> => [
  {
    name: "a message (the bound body)",
    plan: encodeDmMessage(
      {
        suite: DM_EVENT_SUITE,
        senderUserId: "alice",
        conversationId: "dm-1",
        messageId: "m-1",
        versionId: "a".repeat(32),
        purpose: "message",
        sentAtMs: 1_790_000_000_000,
        addressed: ["bob-phone"],
        rosterVersions: [{ userId: "bob", version: 3 }],
      },
      { text: "hello from a mixed pair", position: 7 },
    ),
  },
  {
    name: "a control (dm.close)",
    plan: encodeDmControl("dm.close", { event_id: "e".repeat(32), conversation_id: "dm-1" }),
  },
];

function generate(): File {
  const deposits: Deposit[] = [];
  for (const { name, plan } of plans()) {
    for (const suite of [1, 2]) {
      deposits.push({
        name: `${name}, sealed in a suite-${suite} session`,
        session_suite: suite,
        plan: hex(plan),
        sealed: hex(withSenderExtensions(plan, EXTENSIONS, suite)),
      });
    }
  }
  const comparisons: Comparison[] = [];
  for (const body of [1, 2]) {
    for (const session of [1, 2]) {
      comparisons.push({
        name: `a message naming suite ${body}, opened by a suite-${session} session`,
        body_suite: body,
        session_suite: session,
        plaintext: hex(withSenderExtensions(plans()[0].plan, EXTENSIONS, body)),
        expect: body === session ? "read" : "DM_EVENT_SUITE_MISMATCH",
      });
    }
  }
  const frame = encodeCallFrame(
    new Map([
      ["alice-tablet", { suite: 1, envelope: new Uint8Array([2, 1, 1]) }],
      ["bob-phone", { suite: 2, envelope: new Uint8Array([2, 2, 2]) }],
    ]),
    "message",
  );
  const carrierPlan = encodeGroupSenderKey({
    eventId: "f".repeat(32),
    conversationId: "group-1",
    inner: sealLabelled(
      LABEL_SENDER_KEY_DISTRIBUTION,
      new Uint8Array(32).fill(0xd1),
      SENDER_KEY_DISTRIBUTION_SUITE,
    ),
  });
  return {
    version: 1,
    deposits,
    comparisons,
    call_frames: [
      {
        name: "a group call's control frame to a mixed pair (version 2)",
        frame,
        suites: { "alice-tablet": 1, "bob-phone": 2 },
      },
    ],
    call_frame_refusals: [
      {
        name: "version 1: one suite for every envelope",
        frame: { type: "call", v: 1, suite: 1, channel: "call", to: { d: "AQ==" } },
        error: "unsupported call frame version 1",
      },
      {
        name: "version 2 with a top-level suite",
        frame: { type: "call", v: 2, suite: 1, channel: "call", to: { d: { s: 1, e: "AQ==" } } },
        error: "declares a suite per envelope",
      },
      {
        name: "an envelope that declares no suite",
        frame: { type: "call", v: 2, channel: "call", to: { d: { e: "AQ==" } } },
        error: "is not { s, e }",
      },
      {
        name: "an envelope declaring a suite this build does not know",
        frame: { type: "call", v: 2, channel: "call", to: { d: { s: 9, e: "AQ==" } } },
        error: "UNSUPPORTED_CIPHER_SUITE",
      },
    ],
    sender_key_carrier: {
      session_suite: 2,
      sealed: hex(withSenderExtensions(carrierPlan, EXTENSIONS, 2)),
      distribution_suite: SENDER_KEY_DISTRIBUTION_SUITE,
    },
  };
}

describe("V9: the suite of each envelope (TS only)", () => {
  const generated = generate();
  if (WRITE) fs.writeFileSync(FILE, `${JSON.stringify(generated, null, 2)}\n`);
  const file = JSON.parse(fs.readFileSync(FILE, "utf8")) as File;

  it("the file is what the code makes now", () => {
    // MUTATION: any change to the plan form, the seal's suite, the frame or the carrier.
    expect(file).toEqual(JSON.parse(JSON.stringify(generated)));
  });

  it.each(file.deposits.map(d => [d.name, d] as const))(
    "%s: the seal names the session's suite, and nothing else differs",
    (_n, d) => {
      const sealed = unhex(d.sealed);
      const event = decodeDmEvent(sealed, d.session_suite);
      expect(event.type === "message.new" || event.type === "dm.close").toBe(true);
      if (event.type === "message.new") {
        expect(event.bound.fields.suite).toBe(d.session_suite);
        expect(event.bound.body.text).toBe("hello from a mixed pair");
      }
    },
  );

  it.each(file.comparisons.map(c => [c.name, c] as const))("%s", (_n, c) => {
    const read = () => decodeDmEvent(unhex(c.plaintext), c.session_suite);
    if (c.expect === "read") expect(read().type).toBe("message.new");
    // MUTATION: the reader not comparing the body's suite with its session's.
    else expect(read).toThrow(new RegExp(c.expect));
  });

  it("a call frame declares each envelope's suite", () => {
    for (const f of file.call_frames) {
      const parsed = parseCallFrame(f.frame);
      for (const [device, suite] of Object.entries(f.suites)) {
        expect(parsed.envelopes.get(device)!.suite).toBe(suite);
      }
    }
  });

  it.each(file.call_frame_refusals.map(r => [r.name, r] as const))(
    "a call frame refused: %s",
    (_n, r) => {
      expect(() => parseCallFrame(r.frame)).toThrow(r.error);
    },
  );

  it("a sender-key carrier over a suite-2 session: the carrier names 2, its distribution keeps 1", () => {
    const c = file.sender_key_carrier;
    const sealed = unhex(c.sealed);
    const event = decodeDmEvent(sealed, c.session_suite);
    expect(event.type).toBe("group.sender-key");
    // MUTATION: the carrier's seal keeping the plan form's suite — a suite-2 session refuses it.
    expect(() => decodeDmEvent(sealed, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
    const inner = (event as { inner: Uint8Array }).inner;
    expect(openLabelled(inner, LABEL_SENDER_KEY_DISTRIBUTION, c.distribution_suite)).toHaveLength(
      32,
    );
    // MUTATION: the distribution re-suited with its carrier — a context object under suite 2.
    expect(() => openLabelled(inner, LABEL_SENDER_KEY_DISTRIBUTION, 2)).toThrow(SuiteMismatchError);
  });

  it("a live suite-2 session carries the pinned deposit, and its reader opens it under its own suite", () => {
    const { alice, bob } = suite2Pair();
    const d = file.deposits.find(x => x.session_suite === 2)!;
    const sent = encryptSession(alice, unhex(d.sealed), suite2Draw, 1);
    const opened = decryptSession(bob, sent.message, 1);
    if (!opened.ok) throw new Error(`refused: ${opened.reason}`);
    // The session's suite, as the deposit pipeline hands it to the decode (`Judged.sessionSuite`).
    expect(opened.state.suite).toBe(2);
    expect(decodeDmEvent(opened.plaintext, opened.state.suite).type).toBe("message.new");
    expect(() => decodeDmEvent(opened.plaintext, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
  });
});
