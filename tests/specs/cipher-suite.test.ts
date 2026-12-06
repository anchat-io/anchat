/**
 * The cipher suite on the wire.
 *
 * This is the mechanism that lets a primitive be replaced without abandoning
 * stored messages, so what it must hold is narrow and absolute: every ciphertext
 * names its suite, a reader refuses one it does not know BY NAME, and the
 * refusal is distinguishable from every other reason a message fails to open.
 *
 * RULE FOR THIS FILE: every assertion traces to a stated invariant in
 * `cipherSuite.ts` or to a failure this codebase has already had.
 */
import {
  ACCEPTED_SESSION_SUITE_BITS,
  ACCEPTED_SESSION_SUITES,
  CURRENT_SUITE,
  KNOWN_SUITES,
  MissingSessionSuitesError,
  NO_SESSION_SUITES,
  UNSUPPORTED_SESSION_SUITES,
  UnsupportedSessionSuitesError,
  requireSessionSuites,
  selectSessionSuite,
  sessionSuitesBitmap,
  sessionSuitesOf,
  MissingSuiteError,
  SUITE_UNSET,
  UNSUPPORTED_SUITE,
  UnsupportedSuiteError,
  isSuiteKnown,
  requireKnownSuite,
  requireSessionSuite,
  suiteSpec,
} from "@/data/crypto/v2/cipherSuite";
import {
  encodeGroupPayload,
  isGroupV2Payload,
  parseGroupPayload,
} from "@/data/crypto/v2/groupEnvelope";

const groupMessage = () => ({
  context: {
    suite: CURRENT_SUITE.id,
    groupId: "g1",
    epoch: 1,
    senderUserId: "u1",
    senderDeviceId: "d1",
    messageNumber: 0,
  },
  ciphertext: new Uint8Array([1, 2, 3]),
  signature: new Uint8Array([4, 5, 6]),
});

/** Rewrite one field of an encoded payload, the way a different build would. */
function withSuite(json: string, suite: unknown): string {
  const obj = JSON.parse(json) as Record<string, unknown>;
  if (suite === undefined) delete obj.suite;
  else obj.suite = suite;
  return JSON.stringify(obj);
}

describe("the registry", () => {
  it("never gives zero a meaning", () => {
    // An absent JSON field, a zeroed column and an uninitialised integer all
    // read as 0. A registry that accepted 0 as a suite would accept all three
    // as that suite.
    expect(SUITE_UNSET).toBe(0);
    expect(isSuiteKnown(SUITE_UNSET)).toBe(false);
    expect(() => requireKnownSuite(0, "x")).toThrow(MissingSuiteError);
  });

  it("describes the primitives the current build actually uses", () => {
    // The spec is documentation an auditor reads off a payload, so it has to
    // name what the code does — verified against pqxdh.ts / ratchetRoot.ts.
    expect(CURRENT_SUITE.id).toBe(1);
    expect(CURRENT_SUITE.kem).toContain("ML-KEM-768");
    expect(CURRENT_SUITE.dh).toBe("X25519");
    expect(suiteSpec(CURRENT_SUITE.id)).toBe(CURRENT_SUITE);
  });

  it("can read every suite it lists, and the current one is among them", () => {
    expect(KNOWN_SUITES.length).toBeGreaterThan(0);
    for (const s of KNOWN_SUITES) expect(isSuiteKnown(s.id)).toBe(true);
    expect(isSuiteKnown(CURRENT_SUITE.id)).toBe(true);
  });
});

describe("reading a suite off a payload", () => {
  it("separates absent from unknown", () => {
    // Two different facts: a payload that names no suite is malformed, and one
    // that names a suite we lack is a build that is behind. Folded together,
    // the second would be reported as damage.
    expect(() => requireKnownSuite(undefined, "p")).toThrow(MissingSuiteError);
    expect(() => requireKnownSuite(999, "p")).toThrow(UnsupportedSuiteError);
  });

  it("carries the marker across a boundary that keeps only the message", () => {
    // The error is re-wrapped several times between the parser and the render
    // path, and only `message` survives. Without the marker in the text, the UI
    // cannot tell this from a decryption failure.
    try {
      requireKnownSuite(999, "p");
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as Error).message).toContain(UNSUPPORTED_SUITE);
      expect((err as UnsupportedSuiteError).suite).toBe(999);
    }
  });

  it("refuses a non-integer rather than coercing it", () => {
    expect(() => requireKnownSuite("1", "p")).toThrow(MissingSuiteError);
    expect(() => requireKnownSuite(1.5, "p")).toThrow(MissingSuiteError);
    expect(() => requireKnownSuite(-1, "p")).toThrow(MissingSuiteError);
  });
});

describe("group payloads", () => {
  it("names its suite", () => {
    expect(JSON.parse(encodeGroupPayload(groupMessage())).suite).toBe(CURRENT_SUITE.id);
  });

  it("round-trips", () => {
    const parsed = parseGroupPayload(encodeGroupPayload(groupMessage()));
    expect(parsed.context.groupId).toBe("g1");
    expect([...parsed.ciphertext]).toEqual([1, 2, 3]);
  });

  it("refuses a payload that names no suite", () => {
    expect(() =>
      parseGroupPayload(withSuite(encodeGroupPayload(groupMessage()), undefined)),
    ).toThrow(MissingSuiteError);
  });

  it("refuses an unknown suite by name", () => {
    expect(() => parseGroupPayload(withSuite(encodeGroupPayload(groupMessage()), 42))).toThrow(
      UnsupportedSuiteError,
    );
  });

  it("still claims a row whose suite it cannot read", () => {
    expect(isGroupV2Payload(withSuite(encodeGroupPayload(groupMessage()), 42))).toBe(true);
  });
});

describe("the session suites a device accepts", () => {
  it("is a u16 bitmap, bit n − 1 for suite n", () => {
    expect(sessionSuitesBitmap([1])).toBe(0b01);
    expect(sessionSuitesBitmap([2])).toBe(0b10);
    expect(sessionSuitesBitmap([1, 2])).toBe(0b11);
    expect(sessionSuitesOf(0b11)).toEqual([1, 2]);
    expect(ACCEPTED_SESSION_SUITE_BITS).toBe(sessionSuitesBitmap(ACCEPTED_SESSION_SUITES));
  });

  it("every build accepts suite 2 alone after the cut, and suite 1 stays known as a session suite", () => {
    // The cut (the plan's step 5): no build advertises suite 1, so no production
    // path selects it; it stays in the registry for the move's mixed-registry specs.
    // MUTATION: [1, 2] — a gateway serving an old prekey steers a new pair to suite 1.
    expect(ACCEPTED_SESSION_SUITES).toEqual([2]);
    expect(ACCEPTED_SESSION_SUITE_BITS).toBe(0b10);
    expect(isSuiteKnown(1)).toBe(true);
    expect(requireSessionSuite(1, "x")).toBe(1);
  });

  it("refuses zero, and anything not a u16, as no set at all, by name", () => {
    // MUTATION: 0 accepted — a v4 prekey (no column, served 0) read as a set.
    for (const v of [0, undefined, null, -1, 1.5, 0x10000, "1"]) {
      expect(() => requireSessionSuites(v, "x")).toThrow(MissingSessionSuitesError);
    }
    expect(() => requireSessionSuites(0, "x")).toThrow(NO_SESSION_SUITES);
  });

  it("keeps a bit for a suite this build does not know, raw, and refuses a set naming none it knows", () => {
    // A later build's {2, 3} (and {1, 2, 3}, {1, 16}) is read: the unknown bit is ignored
    // by the selection, never masked off the value — what was signed and bound is what
    // was served. MUTATION: an unknown bit refused — the next generation cannot talk.
    for (const v of [0b110, 0b111, 0x8001, 0x8002]) expect(requireSessionSuites(v, "x")).toBe(v);
    // A set of unknown suites alone names nothing this build can select.
    for (const v of [0b100, 0x8000, 0xfffc]) {
      expect(() => requireSessionSuites(v, "x")).toThrow(UnsupportedSessionSuitesError);
    }
    expect(() => requireSessionSuites(0b100, "x")).toThrow(UNSUPPORTED_SESSION_SUITES);
    expect(() => sessionSuitesBitmap([3])).toThrow(UnsupportedSuiteError);
    expect(() => sessionSuitesBitmap([])).toThrow(MissingSessionSuitesError);
  });

  it("selects the highest suite both sets hold, or names why none", () => {
    expect(selectSessionSuite(0b11, 0b11, 1)).toEqual({ ok: true, suite: 2 });
    expect(selectSessionSuite(0b01, 0b11, 1)).toEqual({ ok: true, suite: 1 });
    expect(selectSessionSuite(0b11, 0b01, 1)).toEqual({ ok: true, suite: 1 });
    // MUTATION: the lowest common suite taken — every mixed pair stays on suite 1.
    expect(selectSessionSuite(0b11, 0b10, 1)).toEqual({ ok: true, suite: 2 });
    expect(selectSessionSuite(0b01, 0b10, 1)).toEqual({ ok: false, reason: "no-common-suite" });
    // A stale or withheld prekey: the highest common suite under the floor.
    // MUTATION: the floor not compared — a pair that reached 2 handshakes under 1.
    expect(selectSessionSuite(0b11, 0b01, 2)).toEqual({
      ok: false,
      reason: "suite-below-floor",
      suite: 1,
      floor: 2,
    });
    expect(selectSessionSuite(0b11, 0b11, 2)).toEqual({ ok: true, suite: 2 });
    expect(() => selectSessionSuite(0, 0b11, 1)).toThrow(MissingSessionSuitesError);
    expect(() => selectSessionSuite(0b11, 0b100, 1)).toThrow(UnsupportedSessionSuitesError);
    // A later build's {2, 3} met by a {1, 2} build: suite 2, the unknown 3 ignored.
    expect(selectSessionSuite(0b11, 0b110, 1)).toEqual({ ok: true, suite: 2 });
    expect(selectSessionSuite(0b10, 0x8002, 2)).toEqual({ ok: true, suite: 2 });
  });
});
