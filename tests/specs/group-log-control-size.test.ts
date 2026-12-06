/**
 * The group log's pairwise controls fit one deposit, measured
 * against the suite a build SEALS them under (suite 2: its header, its handshake front and its
 * control capacity), never suite 1's.
 *
 * Every control is BOUNDED, and small: `glog.notice` is a REFERENCE to its log entry
 * (`log_id, rev, entry_hash, receipt`) — the receiver reads the entry from the log,
 * the removed member included (`removal_sealed`) — and never carries the entry; how large a log
 * ENTRY may be is the log's own bound (its classes), not a deposit's. `glog.invite` carries
 * the inviter's door (a token of up to 586 characters) and is content-sized; the others are
 * control-sized and fit suite 2's capacity at their worst. Each is built at its largest and sealed
 * with the production sealer at the worst envelope a control rides in (a handshake in front, the
 * sender certificate in the sealed layer).
 *
 * The envelope arithmetic is `deposit-size-class.test.ts`'s.
 */
import { toBase64 } from "@/data/crypto/utils/encoding";
import { controlPayloadCapacity, isContentProfileLabel } from "@/data/crypto/v2/boundPlaintext";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  depositClassesFor,
  sealDepositWith,
} from "@/data/crypto/v2/deposit";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { encodeGroupControl, groupEventLabel } from "@/data/crypto/v2/groupEvent";
import { CONTENT_MIN_BYTES, padmeLength } from "@/data/crypto/v2/padding";
import {
  DEPOSIT_CLASS_BYTES,
  DEPOSIT_MAX_BASE64,
  DEPOSIT_MAX_BYTES,
  DEPOSIT_MAX_CLASSES,
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_CONTROL_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import {
  groupLogControlFields,
  GROUP_SECRETS_MAX,
  OWNER_ROOTS_MAX,
  readGroupLogControl,
  type GroupLogControl,
} from "@/infrastructure/grouplog/control";

/** The longest ids the deposit's hint names (`deposit-size-class.test.ts`). */
const SENDER_USER = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const SENDER_DEVICE = "d".repeat(64);
/** kind(1) + framed user id + framed device id + the body's frame + the framed tell. */
const HINT = 1 + (4 + SENDER_USER.length) + (4 + SENDER_DEVICE.length) + 4 + (4 + 1);
/** The sealed layer's worst extension list with the certificate in it (`padding.test.ts`: 344). */
const CERT_IN_LAYER = 344;

/**
 * The worst envelope a control rides in, under suite 2: a handshake in front of the ratchet. A
 * content-sized control is its Padmé bucket with the certificate in; a control-sized one is
 * exactly suite 2's control size.
 */
function worstEnvelope(label: string, eventBytes: number): number {
  const content = isContentProfileLabel(label)
    ? padmeLength(Math.max(eventBytes + CERT_IN_LAYER, CONTENT_MIN_BYTES))
    : WIRE_CONTROL_BYTES[2];
  const ratchet =
    WIRE_ENVELOPE_FRAMING_BYTES + WIRE_SEALED_HEADER_BYTES[2] + content + WIRE_AEAD_OVERHEAD_BYTES;
  return WIRE_ENVELOPE_FRAMING_BYTES + WIRE_SEALED_HANDSHAKE_BYTES[2] + ratchet;
}

/** The deposit a body of `length` bytes is, sealed by the production sealer. */
function realDeposit(length: number): Uint8Array {
  const r = deliveryKeyFromSecrets(1, new Uint8Array(32).fill(0x41), new Uint8Array(64).fill(0x42));
  const body = new Uint8Array(length);
  body[0] = DEPOSIT_KIND.HANDSHAKE & 0x0f;
  return sealDepositWith(
    {
      suite: 1,
      mailboxId: "0123456789abcdef0123456789abcdef",
      recipient: { x25519Pub: r.x25519Pub, mlkemPub: r.mlkemPub, deliveryKeysHash: r.hash },
      kind: DEPOSIT_KIND.HANDSHAKE,
      senderUserId: SENDER_USER,
      senderDeviceId: SENDER_DEVICE,
      body,
      tell: DEPOSIT_TELL.NOTHING,
    },
    {
      ephX25519Secret: new Uint8Array(32).fill(1),
      mlkemEncapsM: new Uint8Array(32).fill(2),
      nonce: new Uint8Array(24).fill(3),
    },
  );
}

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const member = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
/** A 4-byte character: the most bytes a rune can take. */
const WIDE = "\u{1F600}";
const EVENT_ID = "e".repeat(32);
const CONVERSATION_ID = "c".repeat(64);

/**
 * The longest door token the gateway mints for a door: `base64url(claims) "." base64url(mac)`
 * (Orama `capability.go` `mint`), the claims as `door.mint` asks for them (`rpc-router/doors.go`:
 * resource `d1.` + 32 hex) with every free field long — a 64-character namespace and function,
 * a sealed revocation tag of 128, ten-digit times. 586 characters. NOT the parser's 2048
 * (`DOOR_TOKEN_MAX`, Orama `maxTokenLength`): an invitation is control-sized (1481 bytes of
 * payload at most, `controlPayloadCapacity`), and a token at that bound would not fit it; the
 * gateway never mints one ("a real one is well under 1 KiB").
 */
function longestMintedDoorToken(): string {
  const claims = {
    v: 1,
    ns: "n".repeat(64),
    fn: "f".repeat(64),
    res: `d1.${"a".repeat(32)}`,
    rt: "t".repeat(128),
    cid: "c".repeat(32),
    iat: 9_999_999_999,
    exp: 9_999_999_999,
  };
  return `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${Buffer.alloc(32).toString("base64url")}`;
}

/** The longest door a control names: the longest minted token, ids at their longest. */
const LONGEST_DOOR = {
  doorId: "f".repeat(64),
  token: longestMintedDoorToken(),
  expiresMin: Number.MAX_SAFE_INTEGER,
  issuerDevice: "d".repeat(64),
};

const CONTROLS: Array<[string, () => GroupLogControl]> = [
  [
    "glog.invite",
    () => ({
      type: "glog.invite",
      conversationId: CONVERSATION_ID,
      logId: bytes(32, 1),
      rev: Number.MAX_SAFE_INTEGER,
      entryHash: bytes(32, 2),
      receipt: bytes(64, 3),
      inviteSecret: bytes(32, 4),
      genesisOwnerPub: bytes(32, 5),
      door: LONGEST_DOOR,
    }),
  ],
  [
    "glog.notice",
    () => ({
      type: "glog.notice",
      logId: bytes(32, 1),
      rev: Number.MAX_SAFE_INTEGER,
      entryHash: bytes(32, 2),
      receipt: bytes(64, 3),
    }),
  ],
  [
    "glog.slot",
    () => ({
      type: "glog.slot",
      logId: bytes(32, 1),
      tokenPub: bytes(32, 6),
      putCount: Number.MAX_SAFE_INTEGER,
      slotReceipt: bytes(64, 7),
    }),
  ],
  [
    "group.secret",
    () => ({
      type: "group.secret",
      logId: bytes(32, 1),
      // Every secret a sibling needs, at the list's bound.
      secrets: Array.from({ length: GROUP_SECRETS_MAX }, (_, i) => ({
        kind: "member" as const,
        k: Number.MAX_SAFE_INTEGER - i,
        ms: bytes(32, 8 + i),
      })),
      ownerRoots: Array.from({ length: OWNER_ROOTS_MAX }, (_, i) => bytes(32, 0x30 + i)),
      conversationId: "c".repeat(64),
    }),
  ],
  [
    "group.secret-want",
    () => ({ type: "group.secret-want", logId: bytes(32, 1), k: Number.MAX_SAFE_INTEGER }),
  ],
  // The largest: the re-announce to an account back from a full recovery.
  [
    "group.rejoin-ask",
    () => ({
      type: "group.rejoin-ask",
      logId: bytes(32, 1),
      announce: {
        conversationId: "c".repeat(64),
        door: LONGEST_DOOR,
        adminGen: Number.MAX_SAFE_INTEGER,
        adminSig: bytes(64, 9),
      },
    }),
  ],
];

describe("the group log's controls fit one deposit", () => {
  it.each(CONTROLS)(
    "the largest %s, sealed at the worst envelope, is within the server's bound",
    (type, build) => {
      const control = build();
      const fields = groupLogControlFields(control);
      // The control is one its reader takes: the size measured is of a control that is sent.
      expect(readGroupLogControl(type, { ...fields, event_id: EVENT_ID })).toEqual(control);
      const event = encodeGroupControl(control.type, {
        ...fields,
        event_id: EVENT_ID,
        conversation_id: CONVERSATION_ID,
      });
      const label = groupEventLabel(control.type);
      const envelope = worstEnvelope(label, event.length);
      const k = depositClassesFor(HINT - 1 + envelope);
      // A control-sized one fits suite 2's capacity, so its seal in a suite-2 session is one
      // 1408-byte control. MUTATION: measured against suite 1's — refused at the real seal.
      if (!isContentProfileLabel(label)) {
        const payload = JSON.stringify({
          ...fields,
          event_id: EVENT_ID,
          conversation_id: CONVERSATION_ID,
        });
        expect({ type, fits: payload.length <= controlPayloadCapacity(label, 2) }).toEqual({
          type,
          fits: true,
        });
      }
      // MUTATION: a control past the bound — the sealer throws DepositTooLargeError and the
      // control (an invitation, a removal's notice) never leaves the device.
      expect({ type, fits: k !== null }).toEqual({ type, fits: true });
      const deposit = realDeposit(envelope);
      expect(deposit.length).toBeLessThanOrEqual(DEPOSIT_MAX_BYTES);
      expect(toBase64(deposit).length).toBeLessThanOrEqual(DEPOSIT_MAX_BASE64);
      expect(k).toBeLessThanOrEqual(DEPOSIT_MAX_CLASSES);
    },
  );

  it("pins the room left under suite 2: each control's classes, the notice a reference", () => {
    const sizes = Object.fromEntries(
      CONTROLS.map(([type, build]) => {
        const control = build();
        const label = groupEventLabel(control.type);
        const fields = { ...groupLogControlFields(control), event_id: EVENT_ID };
        const event = encodeGroupControl(control.type, {
          ...fields,
          conversation_id: CONVERSATION_ID,
        });
        const payload = JSON.stringify({ ...fields, conversation_id: CONVERSATION_ID }).length;
        return [
          type,
          {
            classes: depositClassesFor(HINT - 1 + worstEnvelope(label, event.length)),
            ...(isContentProfileLabel(label)
              ? { payload }
              : { spare: controlPayloadCapacity(label, 2) - payload }),
          },
        ];
      }),
    );
    // Printed with a failure: a change that grows a control moves these, and is seen here.
    // MUTATION (`removal_link` carried again in the notice): 79872 bytes, past K_MAX classes.
    expect(sizes).toMatchObject({
      "glog.notice": { classes: 1 },
      // Content-sized, with the longest minted door and its handshake: two classes, the content
      // Padmé bucket (the accepted size leak, as for any content past the floor).
      "glog.invite": { classes: 2 },
      "glog.slot": { classes: 1 },
      "group.secret": { classes: 1 },
      "group.secret-want": { classes: 1 },
      // Content-sized: the re-announce carries the admin's door and the admin
      // key's signature — at the longest door two classes, the content Padmé bucket, as an
      // invitation. A plain ask rides the same label and so the same size class.
      "group.rejoin-ask": { classes: 2 },
    });
    expect(DEPOSIT_CLASS_BYTES).toBe(8192);
    expect(DEPOSIT_MAX_CLASSES).toBe(8);
    // Every control-sized one with room to spare at its worst.
    for (const [type, v] of Object.entries(sizes)) {
      if ("spare" in v) expect({ type, ok: (v.spare as number) >= 0 }).toEqual({ type, ok: true });
    }
    // The notice cannot carry the entry: its reader refuses the old field by name.
    expect(() =>
      readGroupLogControl("glog.notice", {
        log_id: "a".repeat(64),
        rev: 1,
        entry_hash: "b".repeat(64),
        receipt: toBase64(bytes(64, 3)),
        removal_link: "AAAA",
        event_id: EVENT_ID,
      }),
    ).toThrow();
  });
});
