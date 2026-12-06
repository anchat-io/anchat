/**
 * THE RINGS' RESERVE TAKES ONLY A RING-SIZED DEPOSIT.
 *
 * A mailbox at its bound still takes a ring's start or end: the rooms are raised by a reserve
 * of 64 deposits and 64 classes (`oh.MailboxRoomsFor`). "Ring" is the sender's word about a
 * sealed blob, so the reserve was open to ring deposits of any class: eight 8-class "rings" from
 * one door emptied it, and every honest call to that mailbox was MAILBOX_FULL until the device
 * acknowledged. The reserve now takes a ring of at most `oh.RingReserveMaxClasses` classes; a
 * larger "ring" is judged against the ordinary rooms like any deposit.
 *
 * THE BOUND IS THE LARGEST REAL RING, measured here with the production encoders and the
 * envelope facts `deposit-size-class.test.ts` uses (each pinned against a real envelope by
 * `direct-message-v2.test.ts`), the deposit sealed by the production sealer:
 *
 *   ring deposit = header + tag + length + hint + handshake envelope(content)
 *   handshake envelope(c) = framing + sealed handshake + framing + sealed header + c + tag
 *   c = Padmé(4 + layer), layer = the extension list with the sender certificate (344, framed)
 *       + the labelled call frame canonical(LABEL_CALL_FRAME, suite, event JSON)
 *
 * at its worst: a first contact (the handshake rides the ring), the longest ids the validators
 * take, the sender certificate in the layer.
 *
 *   - a GROUP-CALL ring (`group.seat`): four roster seats at the longest device id, the adder's
 *     tier certificate (VIP, the longest user id), the seat secret, the ring's hash. It carries no
 *     offer (the joiner offers): TWO classes of suite 2's 8,192 B (it was one of 12,288 B);
 *   - a 1:1 ring (`call.ring`) carries the caller's SDP offer, written after the vanilla-ICE wait
 *     (`ICE_GATHERING_CAP_MS`), so with the relay candidates gathered. The offer is the one term
 *     with no bound of its own: one class holds an offer up to OFFER_IN_ONE bytes, two classes up
 *     to OFFER_IN_TWO. An audio+video offer from libwebrtc with every codec and its relay
 *     candidates is several kilobytes (not measured on a device here), so a first-contact video
 *     ring is TWO classes. That is the largest real ring, and the reserve's bound.
 *
 * Every number is printed with a failure; a change to an envelope fact, a validator or the
 * ring's body moves it here first.
 */
import fs from "node:fs";
import path from "node:path";

import { canonicalBytes } from "@/data/crypto/v2/canonical";
import { CONTENT_MIN_BYTES, padmeLength } from "@/data/crypto/v2/padding";
import { LABEL_CALL_FRAME } from "@/data/crypto/v2/boundPlaintext";
import { encodeCallEvent } from "@/data/crypto/v2/callEvent";
import { encodeTierCertB64 } from "@/data/crypto/v2/tierCert";
import { depositClassesFor } from "@/data/crypto/v2/deposit";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_HEADER_BYTES,
  DEPOSIT_MAX_CLASSES,
  DEPOSIT_SUITE,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";

const USER = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const DEVICE = "d".repeat(64);
const HEX32 = "a".repeat(32);
const HEX64 = "b".repeat(64);
/** kind(1) + framed user id + framed device id + the body's frame + the framed tell. */
const HINT = 1 + (4 + USER.length) + (4 + DEVICE.length) + 4 + (4 + 1);
/** Around D: the header, the tag, the plaintext's length field. */
const AROUND = DEPOSIT_HEADER_BYTES + WIRE_AEAD_OVERHEAD_BYTES + 4;
/** The sealed layer's worst extension list with the certificate in it, framed (padding.test.ts). */
const CERT_IN_LAYER = 344;

/** The Go constant the server holds the reserve to, read from its source. */
function goRingReserveMaxClasses(): number {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "..", "serverless", "oramahost", "mailboxbudget.go"),
    "utf8",
  );
  const m = /RingReserveMaxClasses\s*=\s*(\d+)/.exec(src);
  if (!m) throw new Error("RingReserveMaxClasses not found in mailboxbudget.go");
  return Number(m[1]);
}

/** The content a call event takes in its envelope, the sender certificate in the layer. */
function contentOf(eventJson: Uint8Array): number {
  // Sealed in the session the deposit's suite runs: the labelled plaintext names it.
  const labelled = canonicalBytes([LABEL_CALL_FRAME, DEPOSIT_SUITE, eventJson]);
  const layer = CERT_IN_LAYER + 4 + labelled.length;
  return padmeLength(Math.max(4 + layer, CONTENT_MIN_BYTES));
}

/** The deposit bytes of a ring whose envelope carries `content`, with its handshake. */
function ringDepositBytes(content: number): number {
  const envelope =
    WIRE_ENVELOPE_FRAMING_BYTES +
    WIRE_SEALED_HANDSHAKE_BYTES[DEPOSIT_SUITE] +
    WIRE_ENVELOPE_FRAMING_BYTES +
    WIRE_SEALED_HEADER_BYTES[DEPOSIT_SUITE] +
    content +
    WIRE_AEAD_OVERHEAD_BYTES;
  return AROUND + HINT + envelope;
}

const classesOf = (eventJson: Uint8Array) =>
  depositClassesFor(ringDepositBytes(contentOf(eventJson)) - AROUND);

function tierCert(): string {
  return encodeTierCertB64({
    suite: 1,
    userId: USER,
    tier: "PREMIUM",
    validFrom: "2026-11-20T10:00:00.000Z",
    validUntil: "2026-11-27T10:00:00.000Z",
    sig: new Uint8Array(64).fill(7),
  });
}

function groupRing(): Uint8Array {
  const seat = (i: number) => ({
    seat_id: String(i).repeat(32),
    user_id: USER.slice(0, -1) + String(i),
    device_id: DEVICE,
  });
  return encodeCallEvent({
    call_id: HEX32,
    n: 0xffffffff,
    type: "group.seat",
    body: {
      call_id: HEX32,
      seat_id: "1".repeat(32),
      seat_secret: HEX64,
      media: "VIDEO",
      started_at_ms: Number.MAX_SAFE_INTEGER,
      origin_call_id: null,
      r_hash: HEX64,
      roster: [seat(1), seat(2), seat(3), seat(4)],
      adder_tier_cert: tierCert(),
    },
  } as never);
}

function oneToOneRing(offerBytes: number): Uint8Array {
  return encodeCallEvent({
    call_id: "ffffffff-ffff-4fff-bfff-fffffffffffe",
    n: 0xffffffff,
    type: "call.ring",
    body: {
      media: "VIDEO",
      started_at_ms: Number.MAX_SAFE_INTEGER,
      sdp_offer: "v".repeat(offerBytes),
      r_hash: HEX64,
    },
  } as never);
}

/** The largest offer whose first-contact ring fits `k` classes. */
function largestOfferIn(k: number): number {
  let lo = 1;
  let hi = k * DEPOSIT_CLASS_BYTES;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const c = classesOf(oneToOneRing(mid));
    if (c !== null && c <= k) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

describe("the rings' reserve takes a ring-sized deposit only", () => {
  it("a group-call ring at its worst — four seats, the tier certificate, its handshake — is two classes", () => {
    const json = groupRing();
    // Printed with a failure: the event, its content and the whole deposit, against the class.
    expect({
      event: json.length,
      content: contentOf(json),
      deposit: ringDepositBytes(contentOf(json)),
      k: classesOf(json),
    }).toEqual({ event: 1406, content: 1792, deposit: 8529, k: 2 });
  });

  it("a 1:1 ring carries its offer: one class holds a short one, two a video offer with its candidates", () => {
    const inOne = largestOfferIn(1);
    const inTwo = largestOfferIn(2);
    // MUTATION: a bound of one class — a first-contact video call, or any group-call ring, to a
    //   full mailbox never rings.
    expect({ inOne, inTwo }).toEqual({ inOne: 790, inTwo: 8598 });
    expect(classesOf(oneToOneRing(inOne + 1))).toBe(2);
    expect(classesOf(oneToOneRing(inTwo + 1))).toBe(3);
  });

  it("the server's bound is the largest real ring: two classes", () => {
    // MUTATION: the Go constant moved without this measurement (or back to K_MAX).
    expect(goRingReserveMaxClasses()).toBe(2);
    expect(goRingReserveMaxClasses()).toBeLessThan(DEPOSIT_MAX_CLASSES);
  });
});
