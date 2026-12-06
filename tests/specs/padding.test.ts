/**
 * Size padding of every sealed body.
 *
 * What must hold: a message's length is its Padmé class (and every short one is
 * the same length), the control plane has ONE length per cipher suite that a
 * chat message of that bucket shares, a ratchet header is one length whether or
 * not it announces a turn, a call frame is padded as content, the opener takes
 * the control size from the suite a plaintext is bound to, and a pad that is not
 * the one a plaintext defines is refused by name.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant in `padding.ts`,
 * `sealedLayer.ts` or `ratchetHeader.ts`, and the MUTATION lines say which
 * change would make it fail.
 */
import { certBody, sealedAtBytes } from "@/data/crypto/v2/senderCert";
import fs from "node:fs";
import path from "node:path";
import nacl from "tweetnacl";

import {
  decodeBoundBody,
  encodeBoundBody,
  LABEL_ARCHIVE_KEY_SHARE,
  LABEL_CALL_FRAME,
  LABEL_SENDER_KEY_DISTRIBUTION,
  LABEL_SESSION_CONFIRM,
  BoundPlaintextError,
  controlPayloadCapacity,
  openLabelled,
  sealLabelled,
  type BoundFields,
} from "@/data/crypto/v2/boundPlaintext";
import { canonicalBytes } from "@/data/crypto/v2/canonical";
import {
  CONTROL_EXTENSION_RESERVE_BYTES,
  CURRENT_SUITE,
  requireSessionSuite,
  SUITE_2_EXTENSIONS_RESERVE_BYTES,
  suiteSpec,
} from "@/data/crypto/v2/cipherSuite";
import {
  LABEL_PROFILE_CHANGED,
  LABEL_PROFILE_GRANT,
  LABEL_PROFILE_KEYS,
  LABEL_PROFILE_WANT,
  MAX_PAIR_CODE_CHARS,
  encodeOwnRoot,
  encodeProfileChanged,
  encodeProfileGrant,
  encodeProfileWant,
} from "@/data/crypto/v2/profileGrant";
import { PROFILE_TIER_CARD, PROFILE_TIER_FULL } from "@/data/crypto/v2/profileKeys";
import { MAX_KEYRING_ENTRIES } from "@/data/crypto/v2/profileKeyring";
import {
  CONTENT_MIN_BYTES,
  ControlTooLargeError,
  controlProfile,
  PaddingError,
  padPlaintext,
  padmeLength,
  unpadPlaintext,
} from "@/data/crypto/v2/padding";
import { encodeGroupMessageKeyAnswer } from "@/data/crypto/v2/retryAnswer";
import { sealLayer } from "@/data/crypto/v2/sealedLayer";
import { encodeDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import { encodeArchiveKeyShare } from "@/core/use-cases/archive/answerArchiveWants";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { OTHER_SUITE, registerOtherSuite } from "../helpers/otherSuite";

const CONTROL = CURRENT_SUITE.controlBytes;

describe("Padmé", () => {
  it("is the published sequence at small sizes", () => {
    // Kerschbaum, PETS 2019: the first values of the function.
    const first = Array.from({ length: 20 }, (_, i) => padmeLength(i + 1));
    expect(first).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 10, 12, 12, 14, 14, 16, 16, 18, 18, 20, 20]);
  });

  it("never shrinks a length, never adds more than 12%, and is idempotent", () => {
    for (let n = 2; n < 70_000; n += 37) {
      const p = padmeLength(n);
      expect(p).toBeGreaterThanOrEqual(n);
      // MUTATION: a coarser mask — the overhead the paper bounds is exceeded.
      expect(p / n).toBeLessThanOrEqual(1.125);
      expect(padmeLength(p)).toBe(p);
    }
  });

  it("leaves a power of two where it is — the control size is a size a message can have", () => {
    expect(padmeLength(CONTROL)).toBe(CONTROL);
    expect(padmeLength(CONTENT_MIN_BYTES)).toBe(CONTENT_MIN_BYTES);
  });
});

describe("a content plaintext", () => {
  it("is one size up to the minimum, then its Padmé class", () => {
    for (const n of [0, 1, 300, 1019]) {
      expect(padPlaintext(new Uint8Array(n), "content").length).toBe(CONTENT_MIN_BYTES);
    }
    for (const n of [1020, 2000, 5000, 20_000]) {
      expect(padPlaintext(new Uint8Array(n), "content").length).toBe(padmeLength(n + 4));
    }
  });

  it("opens to exactly what was padded", () => {
    for (const n of [0, 1, 1019, 1020, 5000]) {
      const data = nacl.randomBytes(n);
      expect(unpadPlaintext(padPlaintext(data, "content"), "content")).toEqual(data);
    }
  });
});

describe("a control plaintext", () => {
  const control = controlProfile(CONTROL);

  it("is exactly the control size up to it, and refused by name past it", () => {
    for (const n of [0, 1, 700, CONTROL - 4]) {
      expect(padPlaintext(new Uint8Array(n), control).length).toBe(CONTROL);
    }
    // MUTATION (the silent pad, `Math.ceil(framed / bytes) * bytes`): two control sizes, a
    // length that names what it is.
    expect(() => padPlaintext(new Uint8Array(CONTROL - 3), control)).toThrow(ControlTooLargeError);
    expect(() => padPlaintext(new Uint8Array(CONTROL - 3), control)).toThrow(/control-too-large/);
    // And a sender's oversize one is a malformed pad on the way in, by name.
    const two = new Uint8Array(2 * CONTROL);
    new DataView(two.buffer).setUint32(0, CONTROL);
    expect(() => unpadPlaintext(two, control)).toThrow(PaddingError);
  });

  it("is whatever size the profile names — the size is the suite's, not the padding's", () => {
    // MUTATION: a constant in padding.ts — a suite with a larger size changes the format.
    const larger = controlProfile(4 * CONTROL);
    expect(padPlaintext(new Uint8Array(10), larger).length).toBe(4 * CONTROL);
    expect(() => unpadPlaintext(padPlaintext(new Uint8Array(10), larger), control)).toThrow(
      PaddingError,
    );
  });

  it("is a Padmé fixed point, or the profile is refused", () => {
    // A size that is not a Padmé fixed point would be a size no message can share.
    for (const bad of [0, -1, 1.5, 3000, CONTROL + 1, 1407, 1409]) {
      expect(() => controlProfile(bad)).toThrow(/Padmé fixed point/);
    }
    // A power of two is one kind of fixed point; suite 2's 1408 another (E = 10, step 64).
    expect(controlProfile(1408).bytes).toBe(1408);
  });

  it("is not a content size, and a content size is not a control size", () => {
    // Under the floor the two profiles part: a control plaintext is the control size, a
    // content one the floor.
    const sealedControl = padPlaintext(new Uint8Array(60), control);
    const content = padPlaintext(new Uint8Array(60), "content");
    expect(sealedControl.length).not.toBe(content.length);
    // MUTATION: the profile not part of the check — a control frame spliced into
    // the message stream (or the reverse) is read as the other.
    expect(() => unpadPlaintext(sealedControl, "content")).toThrow(PaddingError);
    expect(() => unpadPlaintext(content, control)).toThrow(PaddingError);
  });
});

describe("the pad is checked and named when it is malformed", () => {
  const good = padPlaintext(new TextEncoder().encode("hello"), "content");

  it("a length that runs past the bytes", () => {
    const bad = good.slice();
    new DataView(bad.buffer).setUint32(0, bad.length);
    expect(() => unpadPlaintext(bad, "content")).toThrow(
      expect.objectContaining({ name: "PaddingError", code: "pad-truncated" }),
    );
    expect(() => unpadPlaintext(new Uint8Array(3), "content")).toThrow(
      expect.objectContaining({ code: "pad-truncated" }),
    );
  });

  it("a total that is not the one the length defines", () => {
    // MUTATION: the total not recomputed — two byte strings open to one plaintext.
    expect(() => unpadPlaintext(new Uint8Array([...good, 0]), "content")).toThrow(
      expect.objectContaining({ code: "pad-length" }),
    );
    expect(() => unpadPlaintext(good.slice(0, good.length - 1), "content")).toThrow(
      expect.objectContaining({ code: "pad-length" }),
    );
  });

  it("a pad byte that is not zero", () => {
    // MUTATION: the pad bytes not read — a covert channel in the padding.
    const bad = good.slice();
    bad[bad.length - 1] = 0x80;
    expect(() => unpadPlaintext(bad, "content")).toThrow(
      expect.objectContaining({ code: "pad-not-zero" }),
    );
  });
});

/**
 * THE CONTROL SIZE, DERIVED. `CURRENT_SUITE.controlBytes` is the
 * smallest power of two at least
 *
 *     the largest control payload
 *   + CONTROL_EXTENSION_RESERVE_BYTES (the sender certificate, extension type 1)
 *   + the framing of the labelled plaintext and of the sealed layer.
 *
 * A payload that grows past it fails HERE, not on a device.
 */
describe("the control size, from the real messages", () => {
  const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
  const key = new Uint8Array(32).fill(7);
  /** The longest a device id may be (`oh.IsDeviceID`: 1–64 of [A-Za-z0-9-]). */
  const DEVICE_ID = "d".repeat(64);
  const U32_MAX = 4_294_967_295;

  // THE PROFILE PAYLOADS: the REAL encoders
  // (`profileGrant.ts`), each a canonical string that opens with its own label and
  // the suite, sealed under the same label as device mail (`profileMail.ts`:
  // `sealLabelled(label, bytes, 1)`). At their worst case: every id at its longest,
  // every number at its largest, the pair code at its longest.
  const EPOCH_MAX = U32_MAX;

  const profileGrant = () =>
    encodeProfileGrant({
      ownerUserId: id(2),
      ownerDeviceId: DEVICE_ID,
      recipientUserId: id(5),
      recipientDeviceId: DEVICE_ID,
      tier: PROFILE_TIER_FULL,
      epoch: EPOCH_MAX,
      key,
      versionHint: Number.MAX_SAFE_INTEGER,
    });

  const profileWant = () =>
    encodeProfileWant({
      requesterUserId: id(5),
      requesterDeviceId: DEVICE_ID,
      ownerUserId: id(2),
      tierWanted: PROFILE_TIER_FULL,
      epochHeld: EPOCH_MAX,
    });

  /** `profile.changed`: both ends, the epoch and the version — no key. */
  const profileChanged = () =>
    encodeProfileChanged({
      ownerUserId: id(2),
      ownerDeviceId: DEVICE_ID,
      recipientUserId: id(5),
      recipientDeviceId: DEVICE_ID,
      epoch: EPOCH_MAX,
      version: Number.MAX_SAFE_INTEGER,
    });

  /** `profile.keys`: the root of the current epoch and the pair code — nothing that grows. */
  const profileKeysRoot = () =>
    encodeOwnRoot({
      root: { key, epoch: EPOCH_MAX, version: Number.MAX_SAFE_INTEGER },
      pairCode: "Z".repeat(MAX_PAIR_CODE_CHARS),
      pairCodeSeq: Number.MAX_SAFE_INTEGER,
    });

  /** The sender-key distribution as it carries a grant: `profile_grant`, base64, last. */
  const distributionFields = {
    groupId: id(1),
    epoch: U32_MAX,
    senderUserId: id(2),
    senderDeviceId: DEVICE_ID,
    chainKey: key,
    signingPublicKey: key,
    messageNumber: U32_MAX,
    groupStateHash: key,
  };
  const distributionWithGrant = () =>
    new TextEncoder().encode(
      encodeDistribution({ ...distributionFields, profileGrant: profileGrant() }),
    );

  /** The worst case of each control payload: every id and number at its longest. */
  const payloads: ReadonlyArray<readonly [string, string, Uint8Array]> = [
    [
      "a sender-key distribution",
      LABEL_SENDER_KEY_DISTRIBUTION,
      new TextEncoder().encode(
        encodeDistribution({
          groupId: id(1),
          epoch: U32_MAX,
          senderUserId: id(2),
          senderDeviceId: DEVICE_ID,
          chainKey: key,
          signingPublicKey: key,
          messageNumber: U32_MAX,
          groupStateHash: key,
        }),
      ),
    ],
    [
      "an archive key share",
      LABEL_ARCHIVE_KEY_SHARE,
      new TextEncoder().encode(encodeArchiveKeyShare(toBase64(key), key, toBase64(key))),
    ],
    [
      "a key answer to a retry",
      "anchat-group-message-key-v2",
      // The payload inside the label, as `encodeGroupMessageKeyAnswer` frames it.
      canonicalBytes([
        id(3),
        id(4),
        "a".repeat(32),
        key,
        U32_MAX,
        id(2),
        DEVICE_ID,
        U32_MAX,
        key,
        key,
      ]),
    ],
    ["a session confirmation", LABEL_SESSION_CONFIRM, new Uint8Array(0)],
    [
      "a sender-key distribution carrying a profile grant",
      LABEL_SENDER_KEY_DISTRIBUTION,
      distributionWithGrant(),
    ],
    ["a profile grant", LABEL_PROFILE_GRANT, profileGrant()],
    ["a profile want", LABEL_PROFILE_WANT, profileWant()],
    ["a profile.keys root mail", LABEL_PROFILE_KEYS, profileKeysRoot()],
    ["a profile change notice", LABEL_PROFILE_CHANGED, profileChanged()],
  ];

  /** What a plaintext takes in the layer when the sender certificate is in its slot. */
  function framedWithCertificate(label: string, payload: Uint8Array): number {
    const content = canonicalBytes([label, CURRENT_SUITE.id, payload]);
    const certificate = canonicalBytes(["1", new Uint8Array(CONTROL_EXTENSION_RESERVE_BYTES)]);
    // The layer's length field, then `[extensions, content]`, as `sealLayer` frames it.
    return 4 + canonicalBytes([certificate, content]).length;
  }

  it("holds every control payload at its worst case, with the certificate's room to spare", () => {
    for (const [name, label, payload] of payloads) {
      // MUTATION: a size below the largest payload plus the reserve — a payload
      // that outgrew it, or the certificate arriving, would move the size.
      expect({ name, fits: framedWithCertificate(label, payload) <= CONTROL }).toEqual({
        name,
        fits: true,
      });
      expect(sealLabelled(label, payload, 1).length).toBe(CONTROL);
    }
  });

  it("reserves enough for the real certificate and sealed_at at their worst case", () => {
    // Every field at its widest: the longest device id, the largest roster
    // version a TS verifier holds, times past the year 2286 (11 digits of
    // seconds, 14 of milliseconds).
    const notBefore = 99_999_999_960;
    const body = certBody({
      suite: CURRENT_SUITE.id,
      senderUserId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      senderDeviceId: "d".repeat(64),
      rosterVersion: Number.MAX_SAFE_INTEGER,
      epoch: Math.floor(notBefore / 86400),
      notBefore,
      notAfter: notBefore + 86400,
      recipientBinding: new Uint8Array(32),
    });
    const ext1 = canonicalBytes([body, new Uint8Array(64)]);
    // sealed_at inside that window: as many digits as its seconds, plus three.
    const list = canonicalBytes(["1", ext1, "2", sealedAtBytes(notBefore * 1000)]);
    const framed = 4 + list.length;
    // Printed with a failure: what the certificate takes against the reserve.
    // MUTATION: a field added to the certificate past the reserve.
    expect({ certBody: body.length, ext1: ext1.length, list: list.length, framed }).toEqual({
      certBody: 236,
      ext1: 308,
      list: 340,
      framed: 344,
    });
    expect(framed).toBeLessThanOrEqual(CONTROL_EXTENSION_RESERVE_BYTES);
    // Suite 2 keeps exactly this list as its reserve.
    // MUTATION: a certificate field grown past the reserve — the list is larger than suite
    // 2 keeps, and a control at its capacity is refused at its seal.
    expect(list.length).toBe(SUITE_2_EXTENSIONS_RESERVE_BYTES);
    expect(suiteSpec(2)!.controlExtensionsReserveBytes).toBe(list.length);
  });

  it("suite 2: every control payload at its worst case, with the REAL certificate, is one 1408 control", () => {
    const notBefore = 99_999_999_960;
    const body = certBody({
      suite: CURRENT_SUITE.id,
      senderUserId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      senderDeviceId: "d".repeat(64),
      rosterVersion: Number.MAX_SAFE_INTEGER,
      epoch: Math.floor(notBefore / 86400),
      notBefore,
      notAfter: notBefore + 86400,
      recipientBinding: new Uint8Array(32),
    });
    const extensions = {
      senderCert: canonicalBytes([body, new Uint8Array(64)]),
      sealedAtMs: notBefore * 1000,
    };
    let largest = 0;
    for (const [name, label, payload] of payloads) {
      const content = canonicalBytes([label, "2", payload]);
      const sealed = sealLayer(content, controlProfile(1408), extensions);
      largest = Math.max(largest, 4 + 4 + SUITE_2_EXTENSIONS_RESERVE_BYTES + 4 + content.length);
      expect({ name, bytes: sealed.length }).toEqual({ name, bytes: 1408 });
      expect({ name, fits: payload.length <= controlPayloadCapacity(label, 2) }).toEqual({
        name,
        fits: true,
      });
    }
    // The arithmetic, printed with a failure: the largest need (a sender-key distribution
    // carrying a profile grant) against 1408.
    expect({ largest, spare: 1408 - largest }).toEqual({ largest: 1288, spare: 120 });
  });

  it("is the SMALLEST power of two that does — not a size chosen for comfort", () => {
    const largest = Math.max(...payloads.map(([, label, p]) => framedWithCertificate(label, p)));
    let smallest = 1;
    while (smallest < largest) smallest *= 2;
    // The arithmetic, printed with the failure: largest need → size.
    expect({ largestNeedBytes: largest, controlBytes: CONTROL }).toEqual({
      largestNeedBytes: largest,
      controlBytes: smallest,
    });
  });

  it("says how much a payload may be: the capacity is the size less the certificate's room and the framing", () => {
    for (const [name, label, payload] of payloads) {
      const capacity = controlPayloadCapacity(label, 1);
      expect({ name, capacity }).toEqual({
        name,
        capacity: CONTROL - framedWithCertificate(label, new Uint8Array(0)),
      });
      expect(payload.length).toBeLessThanOrEqual(capacity);
      // The capacity exactly seals; one byte more is refused by name, where a
      // spec sees it, not by a server long after.
      // MUTATION: a seal that pads up to the next multiple instead of refusing —
      // an envelope larger than every limit derived from the control size.
      expect(sealLabelled(label, new Uint8Array(capacity), 1).length).toBe(CONTROL);
      expect(() => sealLabelled(label, new Uint8Array(capacity + 1), 1)).toThrow(
        ControlTooLargeError,
      );
    }
  });

  /**
   * THE OWN-DEVICE MAIL IS BOUNDED. `profile.keys` carries the root of the
   * current epoch and the pair code and nothing that grows with the contacts: their
   * keys live in the own-device keyring object on the server, because a control
   * envelope holds only a handful of them and `device-mail-send` lets only
   * `maxPendingPerPair` envelopes wait for one device. The pins below are measured
   * against the real encoder, the real capacity and the Go source's own bound.
   */
  describe("the own-device mail (profile.keys)", () => {
    const capacity = () => controlPayloadCapacity(LABEL_PROFILE_KEYS, 1);

    it("the root mail's worst case is a small part of the capacity, which it seals exactly to", () => {
      const need = profileKeysRoot().length;
      // The arithmetic, printed with the failure: need against capacity.
      expect({ needBytes: need, capacityBytes: capacity(), fits: need <= capacity() }).toEqual({
        needBytes: need,
        capacityBytes: capacity(),
        fits: true,
      });
      expect(need).toBeLessThan(capacity() / 4);
      expect(sealLabelled(LABEL_PROFILE_KEYS, profileKeysRoot(), 1).length).toBe(CONTROL);
    });

    it("contacts' keys cannot be mail: the keys one envelope holds, times the envelopes allowed to wait, are fewer than the keyring takes", () => {
      // The size of one contact key as the keyring frames it (owner, tier, epoch, key).
      const entry = canonicalBytes([id(7), PROFILE_TIER_CARD, EPOCH_MAX, key]).length;
      const perEnvelope = Math.floor((capacity() - profileKeysRoot().length) / entry);
      const goSource = fs.readFileSync(
        path.join(__dirname, "..", "..", "serverless", "device-mail-send", "function.go"),
        "utf8",
      );
      const waiting = Number(/maxPendingPerPair\s*=\s*(\d+)/.exec(goSource)![1]);
      // MUTATION: the keys put back in the mail — a list the mailbox cannot carry.
      expect(perEnvelope * waiting).toBeLessThan(MAX_KEYRING_ENTRIES);
    });
  });

  it("encodes the retry answer the way this test frames it", () => {
    // The payload above is what `encodeGroupMessageKeyAnswer` seals: if that
    // changes shape, the worst case above is no longer the worst case.
    const real = encodeGroupMessageKeyAnswer(
      {
        conversationId: id(3),
        messageId: id(4),
        versionId: "a".repeat(32),
        groupStateHash: key,
        epoch: U32_MAX,
        senderUserId: id(2),
        senderDeviceId: DEVICE_ID,
        messageNumber: U32_MAX,
        messageKey: key,
        signingPublic: key,
      },
      1,
    );
    expect(real.length).toBe(CONTROL);
    expect(openLabelled(real, "anchat-group-message-key-v2", 1)).toEqual(payloads[2][2]);
  });

  it("is a size a chat message reaches in its own Padmé class — a control message hides among them", () => {
    const fields: BoundFields = {
      suite: CURRENT_SUITE.id,
      senderUserId: id(2),
      conversationId: id(3),
      messageId: id(4),
      versionId: "a".repeat(32),
      purpose: "message",
      sentAtMs: 1_790_000_000_000,
      addressed: ["ios-1"],
      rosterVersions: [],
    };
    // MUTATION: a control size that is not a Padmé fixed point — no chat message
    // is ever that length. Some message length lands exactly on it.
    let text = "";
    for (let n = 1000; n <= 4000 && !text; n++) {
      const candidate = "x".repeat(n);
      if (encodeBoundBody(fields, { text: candidate }, requireSessionSuite).length === CONTROL)
        text = candidate;
    }
    expect(text).not.toBe("");
    const sealed = encodeBoundBody(fields, { text }, requireSessionSuite);
    expect(sealed.length).toBe(CONTROL);
    expect(decodeBoundBody(sealed, requireSessionSuite).body.text).toBe(text);
  });
});

describe("the opener takes the control size from the suite the plaintext is bound to", () => {
  const larger = 4 * CONTROL;
  let forget: () => void;
  beforeAll(() => {
    forget = registerOtherSuite(larger);
  });
  afterAll(() => forget());

  /** A labelled plaintext as a writer of suite `suite` at `size` would seal it. */
  const sealedAs = (suite: number, size: number) =>
    sealLayer(
      canonicalBytes([LABEL_SESSION_CONFIRM, suite, new Uint8Array(0)]),
      controlProfile(size),
    );

  it("a plaintext of suite 2 is its suite's size, and only that", () => {
    // MUTATION: the opener reading CURRENT_SUITE's size (or a constant) — a
    // later suite with another size would never open.
    expect(openLabelled(sealedAs(OTHER_SUITE, larger), LABEL_SESSION_CONFIRM, OTHER_SUITE)).toEqual(
      new Uint8Array(0),
    );
    expect(() =>
      openLabelled(sealedAs(OTHER_SUITE, CONTROL), LABEL_SESSION_CONFIRM, OTHER_SUITE),
    ).toThrow(expect.objectContaining({ code: "pad-length" }));
  });

  it("a plaintext of suite 1 is not suite 2's size, whatever size it was padded to", () => {
    expect(openLabelled(sealedAs(CURRENT_SUITE.id, CONTROL), LABEL_SESSION_CONFIRM, 1)).toEqual(
      new Uint8Array(0),
    );
    expect(() =>
      openLabelled(sealedAs(CURRENT_SUITE.id, larger), LABEL_SESSION_CONFIRM, 1),
    ).toThrow(expect.objectContaining({ code: "pad-length" }));
  });
});

describe("a call frame is padded as content", () => {
  // The relay reads each frame's type: `signaling-relay` takes `message.type`
  // in the clear and the outer envelope of every frame names it
  // (`CallSignaling.envelope`). A size that hid the type would hide it from no one.
  const ice = JSON.stringify({
    call_control: {
      type: "call.ice_candidate",
      callId: "c".repeat(36),
      candidate: {
        candidate:
          "candidate:842163049 1 udp 1677729535 203.0.113.7 56789 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag Xf2m network-cost 999",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    },
  });

  it("an ICE candidate is the content floor, not the largest SDP", () => {
    // MUTATION: the call frame in the control profile again — 16x the bytes per candidate.
    expect(sealLabelled(LABEL_CALL_FRAME, ice, 1).length).toBe(CONTENT_MIN_BYTES);
  });

  it("a full audio and video SDP is its Padmé class, at most 12.5% over its own size", () => {
    const line =
      "a=rtcp-fb:96 nack pli\r\na=fmtp:96 profile-level-id=42e01f;packetization-mode=1\r\n";
    const sdp = "v=0\r\n" + line.repeat(110);
    expect(sdp.length).toBeGreaterThan(8_000);
    const frame = JSON.stringify({ call_control: { type: "call.offer", sdp } });
    const sealed = sealLabelled(LABEL_CALL_FRAME, frame, 1);
    expect(sealed.length).toBeGreaterThanOrEqual(frame.length);
    expect(sealed.length / frame.length).toBeLessThanOrEqual(1.125 + 256 / frame.length);
    expect(openLabelled(sealed, LABEL_CALL_FRAME, 1)).toEqual(new TextEncoder().encode(frame));
  });
});
