/**
 * What every message-domain plaintext carries inside:
 * its label, and for a message body the message it is bound to.
 *
 * And the cipher suite, sealed beside
 * the label; and the sealed layer around it all (padding, and the empty slot for
 * a sealed-sender certificate).
 */
import {
  BoundPlaintextError,
  boundMismatch,
  decodeBoundBody,
  encodeBoundBody,
  isVersionId,
  LABEL_ARCHIVE_KEY_SHARE,
  LABEL_CALL_FRAME,
  LABEL_MESSAGE_BODY,
  LABEL_SENDER_KEY_DISTRIBUTION,
  LABEL_SESSION_CONFIRM,
  messageExpectation,
  mintVersionId,
  openLabelled,
  openLabelledText,
  sealLabelled,
  controlPayloadCapacity,
  type BoundFields,
} from "@/data/crypto/v2/boundPlaintext";
import {
  CURRENT_SUITE,
  MissingSuiteError,
  SuiteMismatchError,
  UnsupportedSuiteError,
  requireSessionSuite,
} from "@/data/crypto/v2/cipherSuite";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CONTENT_MIN_BYTES, controlProfile, PaddingError } from "@/data/crypto/v2/padding";
import { openLayer, sealLayer, UnknownSealedExtensionError } from "@/data/crypto/v2/sealedLayer";

/** A body's frames, sealed into the layer the way `encodeBoundBody` does. */
const layer = (frames: Array<string | number | Uint8Array>) =>
  sealLayer(canonicalBytes(frames), "content");

const fields: BoundFields = {
  suite: CURRENT_SUITE.id,
  senderUserId: "alice",
  conversationId: "dm-1",
  messageId: "m-1",
  versionId: "a".repeat(32),
  purpose: "message",
  sentAtMs: 1_790_000_000_000,
  addressed: ["ios-bob", "android-alice"],
  rosterVersions: [
    { userId: "bob", version: 3 },
    { userId: "alice", version: 7 },
  ],
};

describe("a message body", () => {
  it("reads back exactly what was sealed", () => {
    const bytes = encodeBoundBody(
      fields,
      { text: "hello", linkPreview: { url: "x" } },
      requireSessionSuite,
    );
    const read = decodeBoundBody(bytes, requireSessionSuite);
    expect(read.body).toEqual({ text: "hello", linkPreview: { url: "x" } });
    expect(read.fields).toEqual({
      ...fields,
      // Sorted when sealed, so one set has one encoding.
      addressed: ["android-alice", "ios-bob"],
      rosterVersions: [
        { userId: "alice", version: 7 },
        { userId: "bob", version: 3 },
      ],
    });
  });

  it("names the first field that does not match what it was delivered as", () => {
    const expect_ = {
      suite: CURRENT_SUITE.id,
      senderUserId: "alice",
      conversationId: "dm-1",
      messageId: "m-1",
      versionId: "a".repeat(32),
      purposes: ["message", "edit"] as const,
      sentAtMs: fields.sentAtMs,
    };
    expect(boundMismatch(fields, expect_)).toBeNull();
    // MUTATION: any one field not compared — the server moves an envelope
    // under another message, another version, another conversation or sender.
    expect(boundMismatch(fields, { ...expect_, messageId: "m-2" })).toBe("message_id");
    // MUTATION: the suite not compared — the declared copy, which the server can
    // edit, is taken for the sealed one.
    expect(boundMismatch(fields, { ...expect_, suite: 2 })).toBe("suite");
    expect(boundMismatch(fields, { ...expect_, versionId: "b".repeat(32) })).toBe("version_id");
    expect(boundMismatch(fields, { ...expect_, conversationId: "dm-2" })).toBe("conversation_id");
    expect(boundMismatch(fields, { ...expect_, senderUserId: "mallory" })).toBe("sender_user_id");
    expect(boundMismatch(fields, { ...expect_, purposes: ["resend-message"] })).toBe("purpose");
    // MUTATION: the time not compared — the server moves the time a bubble
    // shows away from the time the sender sealed.
    expect(boundMismatch(fields, { ...expect_, sentAtMs: fields.sentAtMs + 1 })).toBe("sent_at");
  });

  it("expects an edit exactly when the row is one, at the time the row shows", () => {
    const created = messageExpectation({
      suite: CURRENT_SUITE.id,
      senderUserId: "alice",
      conversationId: "dm-1",
      messageId: "m-1",
      versionId: "a".repeat(32),
      sentAt: new Date(fields.sentAtMs).toISOString(),
      editedAt: null,
    });
    expect(boundMismatch(fields, created)).toBeNull();
    // MUTATION: either purpose for either row — an edit shown as the created
    // message, or the reverse.
    expect(boundMismatch({ ...fields, purpose: "edit" }, created)).toBe("purpose");
    const edited = messageExpectation({
      suite: CURRENT_SUITE.id,
      senderUserId: "alice",
      conversationId: "dm-1",
      messageId: "m-1",
      versionId: "a".repeat(32),
      sentAt: "2020-01-01T00:00:00.000Z",
      editedAt: new Date(fields.sentAtMs).toISOString(),
    });
    expect(boundMismatch({ ...fields, purpose: "edit" }, edited)).toBeNull();
    expect(boundMismatch(fields, edited)).toBe("purpose");
  });

  it("refuses a byte after the last frame", () => {
    const bytes = encodeBoundBody(fields, { text: "hello" }, requireSessionSuite);
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    // MUTATION: trailing bytes tolerated — two byte strings read as one body. The
    // padded form is one length per plaintext, so a longer string is refused as a
    // pad that is not the one this body defines.
    expect(() => decodeBoundBody(longer, requireSessionSuite)).toThrow(PaddingError);
  });

  it("refuses a body with no binding at all — the shape before the binding", () => {
    // MUTATION: the bare JSON read as before — a relabelled old body opens
    // bound to nothing.
    expect(() =>
      decodeBoundBody(new TextEncoder().encode('{"text":"hi"}'), requireSessionSuite),
    ).toThrow(PaddingError);
    // And the unpadded canonical frames of the earlier shape, once padded.
    expect(() =>
      decodeBoundBody(layer(["anchat-message-body-v1", "alice", "{}"]), requireSessionSuite),
    ).toThrow(BoundPlaintextError);
  });

  it("refuses a purpose it does not know and a version that is not 32 hex", () => {
    const parts = (purpose: string, version: string) =>
      layer([
        LABEL_MESSAGE_BODY,
        CURRENT_SUITE.id,
        "alice",
        "dm-1",
        "m-1",
        version,
        purpose,
        0,
        canonicalBytes([]),
        canonicalBytes([]),
        '{"text":"hi"}',
      ]);
    expect(() =>
      decodeBoundBody(parts("message", "a".repeat(32)), requireSessionSuite),
    ).not.toThrow();
    expect(() => decodeBoundBody(parts("anything", "a".repeat(32)), requireSessionSuite)).toThrow(
      BoundPlaintextError,
    );
    expect(() =>
      decodeBoundBody(parts("message", "2026-10-21T12:00:00.000Z"), requireSessionSuite),
    ).toThrow(BoundPlaintextError);
  });

  it("reads an exact shape: no field it does not know, no device named twice", () => {
    const body = (json: string, addressed: string[] = []) =>
      layer([
        LABEL_MESSAGE_BODY,
        CURRENT_SUITE.id,
        "alice",
        "dm-1",
        "m-1",
        "a".repeat(32),
        "message",
        0,
        canonicalBytes(addressed),
        canonicalBytes([]),
        json,
      ]);
    expect(() =>
      decodeBoundBody(body('{"text":"hi"}', ["d1", "d2"]), requireSessionSuite),
    ).not.toThrow();
    // MUTATION: unknown fields tolerated, repeats tolerated.
    expect(() =>
      decodeBoundBody(body('{"text":"hi","shown_as":"someone else"}'), requireSessionSuite),
    ).toThrow();
    expect(() => decodeBoundBody(body('{"text":"hi"}', ["d1", "d1"]), requireSessionSuite)).toThrow(
      BoundPlaintextError,
    );
  });

  it("is sealed only under a real version id", () => {
    expect(() =>
      encodeBoundBody(
        { ...fields, versionId: "2026-10-21T12:00:00.000Z" },
        { text: "x" },
        requireSessionSuite,
      ),
    ).toThrow(BoundPlaintextError);
    expect(isVersionId(mintVersionId())).toBe(true);
    // Random, not a clock: two in the same millisecond differ.
    expect(mintVersionId()).not.toBe(mintVersionId());
  });
});

describe("every plaintext says what it is", () => {
  const controlLabels = [
    LABEL_SENDER_KEY_DISTRIBUTION,
    LABEL_ARCHIVE_KEY_SHARE,
    LABEL_SESSION_CONFIRM,
  ];
  const labels = [LABEL_CALL_FRAME, ...controlLabels];

  it("opens under its own label and no other", () => {
    for (const label of labels) {
      const sealed = sealLabelled(label, "payload", 1);
      expect(openLabelledText(sealed, label, 1)).toBe("payload");
      for (const other of labels.filter(l => l !== label)) {
        // MUTATION: no label check — a call frame read as a key share, a
        // distribution taken for a confirm. A control plaintext offered as a call
        // frame (padded as content) is refused by its pad before its label is
        // read; two control labels, or the call frame offered as control, by the
        // label: refused either way, never opened.
        const crossesProfiles = (label === LABEL_CALL_FRAME) !== (other === LABEL_CALL_FRAME);
        expect(() => openLabelled(sealed, other, 1)).toThrow(
          crossesProfiles ? Error : BoundPlaintextError,
        );
      }
      // Nor as a message body, whatever it carries. A control plaintext is not
      // the size a content one pads to, and the pad says so first; a call
      // frame IS padded as content, so it reaches the label and is refused there.
      expect(() => decodeBoundBody(sealed, requireSessionSuite)).toThrow(
        label === LABEL_CALL_FRAME ? BoundPlaintextError : PaddingError,
      );
    }
  });

  it("will not take a message body for any other purpose", () => {
    const body = encodeBoundBody(fields, { text: "hello" }, requireSessionSuite);
    for (const label of labels) {
      // MUTATION: the label not read before the size — a message body taken for
      // a key share is judged by its pad, which is a different (and wrong) verdict.
      expect(() => openLabelled(body, label, 1)).toThrow(BoundPlaintextError);
    }
  });
});

describe("the cipher suite is sealed with the body", () => {
  const body = { text: "hello" };

  it("is a field of the sealed plaintext: stripped, it is refused by name", () => {
    // MUTATION: the suite not required — a body that names none is read as the current one.
    const stripped = layer([
      LABEL_MESSAGE_BODY,
      "alice",
      "dm-1",
      "m-1",
      "a".repeat(32),
      "message",
      0,
      canonicalBytes([]),
      canonicalBytes([]),
      '{"text":"hi"}',
    ]);
    expect(() => decodeBoundBody(stripped, requireSessionSuite)).toThrow(BoundPlaintextError);
  });

  it("a suite this build does not know is its own fact, not a tamper verdict", () => {
    const frames = (suite: number) =>
      layer([
        LABEL_MESSAGE_BODY,
        suite,
        "alice",
        "dm-1",
        "m-1",
        "a".repeat(32),
        "message",
        0,
        canonicalBytes([]),
        canonicalBytes([]),
        '{"text":"hi"}',
      ]);
    expect(() => decodeBoundBody(frames(9), requireSessionSuite)).toThrow(UnsupportedSuiteError);
    expect(() => decodeBoundBody(frames(0), requireSessionSuite)).toThrow(MissingSuiteError);
    expect(() => decodeBoundBody(frames(CURRENT_SUITE.id), requireSessionSuite)).not.toThrow();
  });

  it("is not sealed under a suite this build cannot read", () => {
    expect(() => encodeBoundBody({ ...fields, suite: 9 }, body, requireSessionSuite)).toThrow(
      UnsupportedSuiteError,
    );
    expect(() => encodeBoundBody({ ...fields, suite: 0 }, body, requireSessionSuite)).toThrow(
      MissingSuiteError,
    );
  });

  it("a labelled plaintext carries it: a declared copy that differs is a named mismatch", () => {
    for (const label of [LABEL_CALL_FRAME, LABEL_SENDER_KEY_DISTRIBUTION]) {
      const sealed = sealLabelled(label, "payload", 1);
      expect(openLabelledText(sealed, label, CURRENT_SUITE.id)).toBe("payload");
      // MUTATION: the declared copy ignored — a frame whose open suite was edited is read as sealed.
      expect(() => openLabelledText(sealed, label, 2)).toThrow(SuiteMismatchError);
    }
  });

  it("a labelled plaintext of an unknown or absent suite is refused by name", () => {
    for (const [label, profile] of [
      [LABEL_CALL_FRAME, "content"],
      // The control size is the suite's, so its refusal comes BEFORE the size is
      // judged: a suite this build does not know has no size this build could
      // check, and says so instead of a padding error.
      [LABEL_SENDER_KEY_DISTRIBUTION, controlProfile(CURRENT_SUITE.controlBytes)],
    ] as const) {
      const frames = (suite: number | null) =>
        sealLayer(
          canonicalBytes(suite === null ? [label, "payload"] : [label, suite, "payload"]),
          profile,
        );
      expect(() => openLabelled(frames(9), label, 1)).toThrow(UnsupportedSuiteError);
      expect(() => openLabelled(frames(0), label, 1)).toThrow(MissingSuiteError);
      // No suite at all: two frames where three belong.
      expect(() => openLabelled(frames(null), label, 1)).toThrow(BoundPlaintextError);
    }
  });
});

describe("each plaintext names the suite of its session", () => {
  it("a labelled plaintext is written under the session's suite, at that suite's control size", () => {
    for (const label of [LABEL_SESSION_CONFIRM, LABEL_ARCHIVE_KEY_SHARE, LABEL_CALL_FRAME]) {
      const sealed = sealLabelled(label, "payload", 2);
      // MUTATION: sealLabelled writing CURRENT_SUITE — a suite-2 session's reader refuses it.
      expect(openLabelledText(sealed, label, 2)).toBe("payload");
      expect(() => openLabelledText(sealed, label, 1)).toThrow(SuiteMismatchError);
    }
    // Suite 2's control size is its own (1408, the certificate's real worst
    // case, 340, kept): 1408 − (4 + 4 + 340 + 4 + (4 + label) + 5 + 4).
    expect(controlPayloadCapacity(LABEL_SESSION_CONFIRM, 2)).toBe(
      1408 - 365 - LABEL_SESSION_CONFIRM.length,
    );
    expect(sealLabelled(LABEL_SESSION_CONFIRM, "", 2).length).toBe(1408);
    // A suite this build does not know is never written.
    expect(() => sealLabelled(LABEL_SESSION_CONFIRM, "", 9)).toThrow(UnsupportedSuiteError);
  });

  it("a DM body names its session's suite, and the reader compares it with its own session's", () => {
    const body = encodeBoundBody({ ...fields, suite: 2 }, { text: "hi" }, requireSessionSuite);
    const read = decodeBoundBody(body, requireSessionSuite);
    const expect1 = (suite: number) =>
      messageExpectation({
        suite,
        senderUserId: "alice",
        conversationId: "dm-1",
        messageId: "m-1",
        versionId: "a".repeat(32),
        sentAt: new Date(fields.sentAtMs).toISOString(),
        editedAt: null,
      });
    expect(boundMismatch(read.fields, expect1(2))).toBeNull();
    // MUTATION: the suite left out of `boundMismatch` — a suite-1 session reads it.
    expect(boundMismatch(read.fields, expect1(1))).toBe("suite");
  });
});

describe("the sealed layer", () => {
  it("pads a message body to a Padmé size, and every short one to the same", () => {
    const sizes = new Set<number>();
    for (const text of ["", "ok", "see you at 6", "a".repeat(200)]) {
      sizes.add(encodeBoundBody(fields, { text }, requireSessionSuite).length);
    }
    // MUTATION: no padding — the length tells a three-letter reply from a paragraph.
    expect([...sizes]).toEqual([CONTENT_MIN_BYTES]);
  });

  it("pads a control plaintext to the one control size of the suite", () => {
    for (const payload of ["", "x", "y".repeat(300)]) {
      expect(sealLabelled(LABEL_SENDER_KEY_DISTRIBUTION, payload, 1).length).toBe(
        CURRENT_SUITE.controlBytes,
      );
    }
  });

  it("pads a call frame as content: the relay reads its type, so the size hides nothing", () => {
    // MUTATION: the call frame back in the control profile — every ICE candidate
    // is as large as the largest SDP.
    for (const payload of ["", "x", "y".repeat(500)]) {
      expect(sealLabelled(LABEL_CALL_FRAME, payload, 1).length).toBe(CONTENT_MIN_BYTES);
    }
  });

  it("refuses a pad that is not the one the plaintext defines, by name", () => {
    const sealed = encodeBoundBody(fields, { text: "hello" }, requireSessionSuite);
    // Longer or shorter than the size this plaintext pads to.
    const longer = new Uint8Array(sealed.length + 16);
    longer.set(sealed);
    expect(() => decodeBoundBody(longer, requireSessionSuite)).toThrow(
      expect.objectContaining({ code: "pad-length" }),
    );
    expect(() => decodeBoundBody(sealed.slice(0, sealed.length - 1), requireSessionSuite)).toThrow(
      expect.objectContaining({ code: "pad-length" }),
    );
    // A pad byte that is not zero.
    const dirty = sealed.slice();
    dirty[dirty.length - 1] = 1;
    expect(() => decodeBoundBody(dirty, requireSessionSuite)).toThrow(
      expect.objectContaining({ code: "pad-not-zero" }),
    );
    // A length that runs past the bytes.
    const lying = sealed.slice();
    new DataView(lying.buffer).setUint32(0, lying.length);
    expect(() => decodeBoundBody(lying, requireSessionSuite)).toThrow(
      expect.objectContaining({ code: "pad-truncated" }),
    );
  });

  it("carries an empty extension slot, and refuses any extension it does not know by name", () => {
    const inner = canonicalBytes(["content"]);
    expect(openLayer(sealLayer(inner, "content"), "content")).toEqual(inner);
    const withExtension = (type: number) =>
      sealLayerWith(canonicalBytes([type, new Uint8Array([1, 2, 3])]), inner);
    // MUTATION: an unknown extension skipped — a field this build cannot check
    // is read as absent. Types 1 and 2 are known
    // (`sealed-layer-extensions.test.ts`); 3 is the first unknown one.
    expect(() => openLayer(withExtension(3), "content")).toThrow(UnknownSealedExtensionError);
    expect(() => openLayer(withExtension(9999), "content")).toThrow(
      expect.objectContaining({ type: 9999 }),
    );
  });
});

/** A layer with a given extension list, built by hand, whatever the writer would put there. */
function sealLayerWith(extensions: Uint8Array, content: Uint8Array): Uint8Array {
  // The same framing `sealLayer` writes, with something in the slot.
  const framed = canonicalBytes([extensions, content]);
  const out = new Uint8Array(CONTENT_MIN_BYTES);
  new DataView(out.buffer).setUint32(0, framed.length);
  out.set(framed, 4);
  return out;
}
