/**
 * The readers of a pairwise session's objects, and suite 2.
 *
 * Suite 2 is a session suite. Every reader of a session's object now reads it:
 *
 * - the ratchet header (version 3) and the session state (version 6):
 *   suite 1's parser handed a suite-2 object names it as the other suite's
 *   (`SuiteMismatchError`, the session's `suite-mismatch`), never as unknown.
 * - the handshake (header version 3, the transcript with both sets, the
 *   seal under the handshake's suite).
 * - the rest: a labelled plaintext, a message body, a DM event and a call
 *   frame name the suite of the session they are sealed in, and the reader compares
 *   that with the suite of the session that opened them. Under its own session a
 *   suite-2 object is read; under another it is a named mismatch, never "update the
 *   app" (the build reads it) and never read by the other suite's rules. A group's
 *   body and content keep suite 1 (`requireKnownSuite`: suite 2 is the scope).
 *
 * The door that reads a session suite, `requireSessionSuite`, has a frozen list of
 * callers, and no reader is left on the "cannot read it yet" door earlier builds used.
 *
 * RULE FOR THIS FILE: each case is one reader of a session's objects, and each MUTATION
 * line names what its removal breaks.
 */
import fs from "node:fs";
import path from "node:path";

import nacl from "tweetnacl";

import { secretboxOpen, secretboxSeal } from "@/data/crypto/core";
import { MlKem } from "@/data/crypto/pqc/MlKem";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  decodeBoundBody,
  encodeBoundBody,
  LABEL_CALL_FRAME,
  LABEL_SESSION_CONFIRM,
  openLabelled,
  sealLabelled,
  type BoundFields,
} from "@/data/crypto/v2/boundPlaintext";
import { openHandshake, sealHandshake } from "@/data/crypto/v2/bootstrapEnvelope";
import { doorFrame, encodeCallFrame, parseCallFrame } from "@/data/crypto/v2/callFrame";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  CURRENT_SUITE,
  SuiteMismatchError,
  SuiteScopeError,
  requireKnownSuite,
  requireSessionSuite,
} from "@/data/crypto/v2/cipherSuite";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { DmEventError, decodeDmEvent, withSenderExtensions } from "@/data/crypto/v2/dmEvent";
import { readGroupContent } from "@/data/crypto/v2/groupEvent";
import { initiateHandshake, respondToHandshake, transcriptHash } from "@/data/crypto/v2/pqxdh";
import {
  encodeHandshakeOffer,
  handshakeSuiteOf,
  parseHandshakeOffer,
} from "@/data/crypto/v2/pqxdhWire";
import { initialHeaderKeys, openHeader, sealHeader } from "@/data/crypto/v2/ratchetHeader";
import { sessionFromHandshake } from "@/data/crypto/v2/ratchetSession";
import { parseSession, serializeSession } from "@/data/crypto/v2/ratchetSessionWire";
import { sealLayer } from "@/data/crypto/v2/sealedLayer";
import { testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());

const SUITE_2 = 2;

const x = (b: number) => nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(b));

describe("the ratchet's readers: suite 1's ratchet header and session state name suite 2 as the other suite's", () => {
  it("a ratchet header naming suite 2, inside its authenticated box", () => {
    const key = new Uint8Array(32).fill(9);
    const sealed = sealHeader(
      {
        suite: CURRENT_SUITE.id,
        ratchetPublic: new Uint8Array(32).fill(1),
        mlkemRatchetPublic: new Uint8Array(1184).fill(2),
        kemCiphertext: new Uint8Array(1088).fill(3),
        previousChainLength: 0,
        messageNumber: 0,
        senderDeviceId: "ios-device",
      },
      key,
    );
    // The same header with its suite byte (the second, after the version) at 2,
    // sealed again under the same key: a header a suite-2 sender would write.
    const nonce = sealed.slice(0, 24);
    const plain = secretboxOpen(key, nonce, sealed.slice(24));
    plain[1] = SUITE_2;
    const edited = new Uint8Array([...nonce, ...secretboxSeal(key, nonce, plain)]);
    // Version 2 is suite 1's header: naming suite 2 inside it is a crossed pair.
    // MUTATION: the suite byte read through requireSessionObjectSuite — "update the
    // app" for a header this build can read, sent wrong.
    expect(() => openHeader(edited, [key])).toThrow(SuiteMismatchError);
  });

  const keys = (b: number) => {
    const x25519Secret = new Uint8Array(32).fill(b);
    const mlkemSeed = new Uint8Array(64).fill(b);
    return {
      x25519Secret,
      x25519Public: nacl.scalarMult.base(x25519Secret),
      mlkemSeed,
      mlkemPublic: MlKem.keygenFromSeed(mlkemSeed).publicKey,
    };
  };
  const params = (suite: number) => {
    const rootKey = new Uint8Array(32).fill(7);
    const hk = initialHeaderKeys(rootKey);
    return {
      suite,
      rootKey,
      ourKeys: keys(1),
      peerKeys: { x25519Public: keys(2).x25519Public, mlkemPublic: keys(2).mlkemPublic },
      sendHeaderKey: hk.initiatorToResponder,
      receiveHeaderKey: hk.responderToInitiator,
      senderDeviceId: "alice-device",
      installSalt: new Uint8Array(16).fill(4),
    };
  };

  it("a suite-1 session made, or a version-5 state stored, under suite 2", () => {
    // A suite-2 session is ratchetSessionS2's (tests/specs/ratchet-session-s2.test.ts).
    expect(() => sessionFromHandshake(params(SUITE_2))).toThrow(SuiteMismatchError);
    const stored = JSON.parse(serializeSession(sessionFromHandshake(params(1)))) as Record<
      string,
      unknown
    >;
    stored.suite = SUITE_2;
    // Version 5 is suite 1's state; suite 2's is version 6 (parseSessionS2).
    expect(() => parseSession(JSON.stringify(stored))).toThrow(SuiteMismatchError);
  });
});

describe("the handshake's readers: the handshake header, the offer, the transcript and the seal read suite 2", () => {
  // The suite-2 handshake exists (pqxdhWire version 3, the transcript with both
  // sets, the seal under the handshake's suite): each reader reads suite 2 now, and
  // a suite-2 object of the wrong shape is named by what is wrong with it — never
  // "update the app" (`expectNotReadableYet` no longer applies to any of them).
  const idI = x(1);
  const idR = x(2);
  const eph = x(3);
  const spk = x(4);
  const spkMlkem = MlKem.keygenFromSeed(new Uint8Array(64).fill(5));
  const bundle = {
    sessionSuites: 0b11,
    identityPub: idR.publicKey,
    spkId: "spk-1",
    signedPrekeyPub: spk.publicKey,
    signedPrekeyMlkemPub: spkMlkem.publicKey,
  };
  const self = {
    identitySecret: idI.secretKey,
    identityPub: idI.publicKey,
    ephemeralSecret: eph.secretKey,
    ephemeralPub: eph.publicKey,
  };
  const responder = {
    identitySecret: idR.secretKey,
    identityPub: idR.publicKey,
    signedPrekeySecret: spk.secretKey,
    signedPrekeyPub: spk.publicKey,
    signedPrekeyMlkemSecret: spkMlkem.secretKey,
    signedPrekeyMlkemPub: spkMlkem.publicKey,
  };
  const initiated = initiateHandshake(bundle, self, "msg", {
    suite: SUITE_2,
    initiatorSuites: 0b11,
  });

  it("a handshake header and offer naming suite 2 are read, and answered", () => {
    const header = encodeHandshakeOffer(initiated.offer);
    expect(handshakeSuiteOf(header)).toBe(SUITE_2);
    const parsed = parseHandshakeOffer(header);
    expect(parsed.suite).toBe(SUITE_2);
    const answered = respondToHandshake(parsed, responder, "msg", {
      accepted: 0b11,
      floor: 1,
      responderSuites: 0b11,
    });
    expect(answered.rootKey).toEqual(initiated.rootKey);
    // MUTATION: the version not tied to the suite — a version-2 header naming
    // suite 2 is a crossed pair, not "update the app".
    const crossed = encodeHandshakeOffer(
      initiateHandshake({ ...bundle, sessionSuites: 0b01 }, self, "msg", {
        suite: CURRENT_SUITE.id,
        initiatorSuites: 0b01,
      }).offer,
    );
    crossed[1] = SUITE_2;
    expect(() => parseHandshakeOffer(crossed)).toThrow(SuiteMismatchError);
  });

  it("a transcript under suite 2 binds both sets, and refuses to be made without them", () => {
    const input = {
      domain: "msg" as const,
      suite: SUITE_2,
      initiatorIdentityPub: idI.publicKey,
      responderIdentityPub: idR.publicKey,
      ephemeralPub: eph.publicKey,
      signedPrekeyPub: spk.publicKey,
      signedPrekeyMlkemPub: spkMlkem.publicKey,
      signedPrekeyCiphertext: new Uint8Array(1088),
    };
    expect(() => transcriptHash(input)).toThrow(/binds both sets/);
    expect(transcriptHash({ ...input, suites: { initiator: 0b11, responder: 0b11 } })).toHaveLength(
      32,
    );
  });

  it("the seal of a handshake naming suite 2 opens, under suite 2", () => {
    const rx = x(6);
    const rm = MlKem.keygenFromSeed(new Uint8Array(64).fill(7));
    const outer = x(8);
    const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x11);
    const phone = testDevice(alice, "ios-phone", 0x21);
    const sealed = sealHandshake(
      {
        suite: SUITE_2,
        headerBytes: encodeHandshakeOffer(initiated.offer),
        senderCredential: encodeCredential(signDeviceCredential(phone.credential, alice.identity)),
      },
      { x25519PublicKey: rx.publicKey, mlkemPublicKey: rm.publicKey },
      { x25519SecretKey: outer.secretKey, x25519PublicKey: outer.publicKey },
    );
    expect(sealed[1]).toBe(SUITE_2);
    const opened = openHandshake(sealed, {
      x25519SecretKey: rx.secretKey,
      mlkemSecretKey: rm.secretKey,
    });
    expect(parseHandshakeOffer(opened.headerBytes).suite).toBe(SUITE_2);
    // The seal's suite byte edited to 1: its key was derived under 2, so it does
    // not open at all (the suite is the hybrid KDF's info).
    const edited = Uint8Array.from(sealed);
    edited[1] = 1;
    expect(() =>
      openHandshake(edited, { x25519SecretKey: rx.secretKey, mlkemSecretKey: rm.secretKey }),
    ).toThrow(/did not open/);
  });
});

describe("the other readers: each object names its session's suite, and the reader compares it", () => {
  const fields: BoundFields = {
    suite: SUITE_2,
    senderUserId: "alice",
    conversationId: "dm-1",
    messageId: "m-1",
    versionId: "a".repeat(32),
    purpose: "message",
    sentAtMs: 1_790_000_000_000,
    addressed: ["ios-bob"],
    rosterVersions: [{ userId: "bob", version: 3 }],
  };

  it("a DM body naming suite 2 is read in a suite-2 session, refused by name in a suite-1 one", () => {
    const body = encodeBoundBody(fields, { text: "hi", position: 1 }, requireSessionSuite);
    expect(decodeBoundBody(body, requireSessionSuite).fields.suite).toBe(SUITE_2);
    // The DM event decode: the session that opened it is the judge.
    expect(decodeDmEvent(body, SUITE_2).type).toBe("message.new");
    // MUTATION: the decode not comparing — a suite-1 session carries a suite-2 body.
    expect(() => decodeDmEvent(body, 1)).toThrow(DmEventError);
    expect(() => decodeDmEvent(body, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
  });

  it("a group body naming suite 2 is the scope: a sender chain's object keeps suite 1", () => {
    // MUTATION: the group writer or reader on requireSessionSuite — the 0x20 path
    // accepts a group body under suite 2.
    expect(() => encodeBoundBody(fields, { text: "hi" }, requireKnownSuite)).toThrow(
      SuiteScopeError,
    );
    const body = encodeBoundBody(fields, { text: "hi" }, requireSessionSuite);
    expect(() => decodeBoundBody(body, requireKnownSuite)).toThrow(SuiteScopeError);
    expect(() => readGroupContent(body)).toThrow(SuiteScopeError);
  });

  it("a labelled plaintext names the session's suite, content-padded and control-padded", () => {
    for (const label of [LABEL_CALL_FRAME, LABEL_SESSION_CONFIRM]) {
      const sealed = sealLabelled(label, "", SUITE_2);
      expect(openLabelled(sealed, label, SUITE_2)).toHaveLength(0);
      // MUTATION: openLabelled not comparing — a suite-1 session reads a suite-2 plaintext.
      expect(() => openLabelled(sealed, label, 1)).toThrow(SuiteMismatchError);
    }
  });

  it("the seal names its session's suite in a planner's plan form (withSenderExtensions)", () => {
    const plan = sealLabelled(
      "anchat-dm-dm.close-v1",
      JSON.stringify({ event_id: "e".repeat(32) }),
      1,
    );
    const sealed = withSenderExtensions(
      plan,
      { senderCert: new Uint8Array([1]), sealedAtMs: 1 },
      SUITE_2,
    );
    expect(decodeDmEvent(sealed, SUITE_2).type).toBe("dm.close");
    // MUTATION: the plan form's suite kept — every event of a suite-2 session refused.
    expect(() => decodeDmEvent(sealed, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
  });

  it("a call frame declares each envelope's suite (version 2)", () => {
    const frame = encodeCallFrame(
      new Map([
        ["d1", { suite: 1, envelope: new Uint8Array([1]) }],
        ["d2", { suite: SUITE_2, envelope: new Uint8Array([2]) }],
      ]),
      "call",
    );
    const parsed = parseCallFrame(frame);
    expect(parsed.envelopes.get("d1")!.suite).toBe(1);
    expect(parsed.envelopes.get("d2")!.suite).toBe(SUITE_2);
    // MUTATION: version 1's one top-level suite tolerated.
    expect(() => parseCallFrame({ ...frame, suite: 1 })).toThrow(/a suite per envelope/);
  });

  it("a door frame is read only as built here, never off the wire", () => {
    const local = doorFrame("d1", new Uint8Array([7]));
    expect(parseCallFrame(local).envelopes.get("d1")).toEqual({
      suite: null,
      envelope: new Uint8Array([7]),
    });
    // What a relay could write: a declared envelope rewritten as a door frame, the
    // declaration removed. MUTATION: the mark not asked — it reads, declaring nothing.
    const fromWire = JSON.parse(JSON.stringify(local)) as unknown;
    expect(() => parseCallFrame(fromWire)).toThrow(/never sent/);
  });

  it.each([
    // The sender-key carrier and the three content-sized pairwise group controls.
    "anchat-group.sender-key-v1",
    "anchat-glog.notice-v1",
    "anchat-group.rejoin-request-v1",
    "anchat-group.leave-request-v1",
    "anchat-group.rejoin-ask-v1",
  ])(
    "the pairwise group control %s naming suite 2 is judged by its session",
    label => {
      const payload = label.endsWith("sender-key-v1") ? canonicalBytes([]) : "{}";
      const plain = sealLayer(canonicalBytes([label, "2", payload]), "content");
      // MUTATION: the control's suite read on requireKnownSuite — DM_EVENT_MALFORMED for a
      // control of a suite-2 session; or not compared — read off a suite-1 session.
      let thrown: unknown;
      try {
        decodeDmEvent(plain, SUITE_2);
      } catch (err) {
        thrown = err;
      }
      expect(String(thrown ?? "")).not.toMatch(/SUITE_SCOPE|SUITE_MISMATCH/);
      expect(() => decodeDmEvent(plain, 1)).toThrow(/DM_EVENT_SUITE_MISMATCH/);
    },
  );
});

describe("who reads a session suite", () => {
  const SRC = path.join(__dirname, "..", "..", "src");
  function callers(pattern: RegExp): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && pattern.test(fs.readFileSync(p, "utf8"))) {
          out.push(path.relative(SRC, p));
        }
      }
    };
    walk(SRC);
    return out.filter(f => f !== path.join("data", "crypto", "v2", "cipherSuite.ts")).sort();
  }

  it("requireSessionSuite is called only by the readers and writers of a session's objects", () => {
    // FROZEN: the ratchet header and the session state, the handshake, its
    // transcript and its seal, the labelled plaintexts, the message body's DM
    // readers, the DM events, the pairwise group controls and the call frame.
    // MUTATION: a reader of another object moved here — suite 2 read where it is the scope.
    expect(callers(/\brequireSessionSuite\b/)).toEqual(
      [
        "core/use-cases/messages/answerRetries.ts",
        "data/crypto/v2/bootstrapEnvelope.ts",
        "data/crypto/v2/boundPlaintext.ts",
        "data/crypto/v2/callFrame.ts",
        "data/crypto/v2/dmEvent.ts",
        "data/crypto/v2/groupEvent.ts",
        "data/crypto/v2/pqxdh.ts",
        "data/crypto/v2/pqxdhWire.ts",
        "data/crypto/v2/ratchetHeader.ts",
        "data/crypto/v2/ratchetSession.ts",
        "data/crypto/v2/ratchetSessionS2.ts",
        "data/crypto/v2/ratchetSessionWire.ts",
      ].map(p => p.split("/").join(path.sep)),
    );
  });

  it("no reader is left on the old door that called a session suite unreadable", () => {
    // MUTATION: a session object read by suite 1's rules alone, suite 2 "update the app".
    expect(callers(/\brequireSessionObjectSuite\b/)).toEqual([]);
  });

  /** Every `name(…)` call in `src`, with its file and its argument text (balanced parens). */
  function calls(name: string): Array<{ file: string; args: string }> {
    const out: Array<{ file: string; args: string }> = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(e.name)) continue;
        const s = fs.readFileSync(p, "utf8");
        const re = new RegExp(`\\b${name}\\(`, "g");
        for (let m = re.exec(s); m; m = re.exec(s)) {
          if (/function\s+$/.test(s.slice(Math.max(0, m.index - 12), m.index))) continue;
          let depth = 1;
          let j = m.index + m[0].length;
          for (; j < s.length && depth > 0; j++) {
            if (s[j] === "(") depth++;
            else if (s[j] === ")") depth--;
          }
          out.push({
            file: path.relative(SRC, p).split(path.sep).join("/"),
            args: s.slice(m.index + m[0].length, j - 1),
          });
        }
      }
    };
    walk(SRC);
    return out;
  }

  it("a message body's reader is its caller's: a DM's a session's, a group's a sender chain's", () => {
    // MUTATION: a group caller passing the session reader — once it moves to
    // requireSessionSuite, the 0x20 path accepts a group body under suite 2.
    const readers = calls("decodeBoundBody").map(c => ({
      file: c.file,
      reader: c.args.split(",").pop()!.trim(),
    }));
    expect(readers.sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "data/crypto/v2/dmEvent.ts", reader: "requireSessionSuite" },
      { file: "data/crypto/v2/groupEvent.ts", reader: "requireKnownSuite" },
      { file: "infrastructure/crypto/GroupMessageCryptoAdapter.ts", reader: "requireKnownSuite" },
    ]);
    // The writers too: a DM body (and a resend) a session's, a group's a sender chain's.
    const writers = calls("encodeBoundBody").map(c => ({
      file: c.file,
      writer: c.args
        .replace(/\/\/[^\n]*/g, "")
        .split(",")
        .map(a => a.trim())
        .filter(a => a !== "")
        .pop(),
    }));
    expect(writers.sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "core/use-cases/messages/answerRetries.ts", writer: "requireSessionSuite" },
      { file: "data/crypto/v2/dmEvent.ts", writer: "requireSessionSuite" },
      { file: "data/crypto/v2/groupEvent.ts", writer: "requireKnownSuite" },
      { file: "infrastructure/crypto/GroupMessageCryptoAdapter.ts", writer: "requireKnownSuite" },
    ]);
  });

  it("the doors that take m are reached only by known-answer tests and the deposit's injected randomness", () => {
    // `K` is given only after the whole key is checked by `mlkem768Encapsulate2`; an
    // m-taking door in production code would hand out a K for an unchecked key, or
    // under an m nobody drew.
    // MUTATION: a production caller of either — the gate the braid relies on bypassed.
    // The facade itself (core/index.ts) is the door, not a caller.
    const callersOf = (name: string) => [
      ...new Set(
        calls(name)
          .map(c => c.file)
          .filter(f => f !== "data/crypto/core/index.ts"),
      ),
    ];
    expect(callersOf("mlkem768Encapsulate1Derand")).toEqual([]);
    expect(callersOf("mlkem768EncapsulateDerand")).toEqual([
      "data/crypto/pqc/MlKem.ts",
      "data/crypto/v2/deposit.ts",
    ]);
    // MlKem.ts asks the deterministic door only as the key's input check (`publicKeyUsable`),
    // under its own fixed probe, and throws the K away: one call, its
    // result never bound, so no K under an m nobody drew leaves it.
    // MUTATION: the probe's result kept (`const k = mlkem768EncapsulateDerand(...)`) — a
    //   second m-taking door that hands out a K.
    const mlkem = fs.readFileSync(path.join(SRC, "data/crypto/pqc/MlKem.ts"), "utf8");
    const probes = mlkem.match(/^.*\bmlkem768EncapsulateDerand\(.*$/gm) ?? [];
    expect(probes.map(l => l.trim())).toEqual([
      "mlkem768EncapsulateDerand(publicKey, PROBE_RANDOMNESS);",
    ]);
  });
});
