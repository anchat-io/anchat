/**
 * Message length limits.
 *
 * Two numbers that must move together and live in different languages: the
 * per-tier CHARACTER limit the composer enforces, and the ciphertext BYTE
 * ceiling `serverless/message-create` enforces. Nothing makes the compiler check
 * that a raised character limit still fits under the server's ceiling — a
 * message would simply start being rejected after it was typed, which is the
 * worst moment to find out.
 *
 * So the derivation is pinned here rather than left in a comment.
 */
import { requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { padmeLength, readPadded } from "@/data/crypto/v2/padding";
import { encodeBoundBody } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  ATTACHMENT_NAME_MAX_JSON_BYTES,
  linkPreviewBytes,
  requireSendableBody,
  type MessageBody,
} from "@/data/crypto/v2/messageBody";
import {
  WIRE_AEAD_OVERHEAD_BYTES,
  WIRE_ENVELOPE_FRAMING_BYTES,
  WIRE_LINK_PREVIEW_MAX_BYTES,
  WIRE_MAX_DEVICES_PER_ACCOUNT,
  WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES,
  WIRE_MESSAGE_MAX_ATTACHMENTS,
  WIRE_PAYLOAD_ENTRY_OVERHEAD_BYTES,
  WIRE_REQUEST_OVERHEAD_BYTES,
  WIRE_RQLITE_BODY_BYTES,
  WIRE_SEALED_HANDSHAKE_BYTES,
  WIRE_SEALED_HEADER_BYTES,
} from "@/data/crypto/v2/wireSizes.gen";
import {
  MESSAGE_CIPHERTEXT_MAX_BYTES,
  MESSAGE_COUNTER_VISIBLE_WITHIN,
  MESSAGE_MAX_LENGTH,
} from "@/shared/constants/messageLimits";
import {
  FETCH_CAPS_PER_FILE,
  FETCH_CAPS_PER_THUMBNAIL,
  FETCH_CAP_MAX_CHARS,
} from "@/data/crypto/v2/fetchCaps";
import { PROFILE_EPOCH_MAX, PROFILE_KEY_BYTES } from "@/data/crypto/v2/profileKeys";

/**
 * The largest body the send path lets through, built by the REAL encoder at
 * every maximum at once: the text at the character limit, every
 * character the one that costs the most as JSON (a control character, `\u0001`,
 * 6 bytes); a link preview whose JSON is exactly its bound; the most attachments,
 * each with a thumbnail and a file name whose JSON is exactly its bound (the
 * name rides in the sealed body) and the fetch caps of both at
 * their most and longest; twice the device limit addressed at the longest device
 * id (rosterWire's alphabet, 64); the longest purpose; the largest numbers; the
 * sender's card key at the largest epoch (a group message's, `profileKey`). The
 * ids are UUIDs, as `generateUUID` and the server mint them. Reply ids and
 * mentions are in `metadata`, beside the ciphertext, not in it.
 *
 * Every maximum at once, though no one message carries them all: the addressed
 * devices are a direct message's and the card key a group message's. The fact
 * is the bound of both, so neither surface has a number of its own to drift.
 */
/** A fetch cap of the longest length the body carries, in the gateway's alphabet. */
function worstCap(): string {
  const half = Math.floor((FETCH_CAP_MAX_CHARS - 1) / 2);
  return `${"a".repeat(half)}.${"b".repeat(FETCH_CAP_MAX_CHARS - 1 - half)}`;
}

/** A file name whose JSON is exactly ATTACHMENT_NAME_MAX_JSON_BYTES, of control characters. */
function worstName(): string {
  const room = ATTACHMENT_NAME_MAX_JSON_BYTES - 2;
  return "\u0001".repeat(Math.floor(room / 6)) + "a".repeat(room % 6);
}

function worstBody(): { fields: Parameters<typeof encodeBoundBody>[0]; body: MessageBody } {
  const uuid = (i: number) => `${i.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const hexKey = (i: number) => i.toString(16).padStart(2, "0").repeat(32);
  const preview: Record<string, string> = {
    url: "",
    title: "",
    description: "",
    image: "",
    siteName: "",
  };
  const room = WIRE_LINK_PREVIEW_MAX_BYTES - linkPreviewBytes(preview);
  preview.title = "\u0001".repeat(Math.floor(room / 6));
  preview.description = "a".repeat(room % 6);
  const attachmentKeys: NonNullable<MessageBody["attachmentKeys"]> = {};
  for (let i = 0; i < WIRE_MESSAGE_MAX_ATTACHMENTS; i++) {
    attachmentKeys[uuid(100 + i)] = {
      key: hexKey(2 * i),
      thumbnailKey: hexKey(2 * i + 1),
      name: worstName(),
      // The fetch caps of the file and of its thumbnail, each the most
      // a body carries, at the longest a cap may be.
      caps: Array.from({ length: FETCH_CAPS_PER_FILE }, worstCap),
      thumbCaps: Array.from({ length: FETCH_CAPS_PER_THUMBNAIL }, worstCap),
    };
  }
  return {
    fields: {
      suite: CURRENT_SUITE.id,
      senderUserId: uuid(1),
      conversationId: uuid(2),
      messageId: uuid(3),
      versionId: "f".repeat(32),
      purpose: "resend-message",
      sentAtMs: Number.MAX_SAFE_INTEGER,
      addressed: Array.from({ length: 2 * WIRE_MAX_DEVICES_PER_ACCOUNT }, (_, i) =>
        `d${String(i).padStart(2, "0")}`.padEnd(64, "x"),
      ),
      rosterVersions: [
        { userId: uuid(1), version: Number.MAX_SAFE_INTEGER },
        { userId: uuid(4), version: Number.MAX_SAFE_INTEGER },
      ],
    },
    body: {
      text: "\u0001".repeat(MESSAGE_MAX_LENGTH),
      linkPreview: preview,
      attachmentKeys,
      // The longest a card key is written: the largest epoch, 32 bytes of key.
      profileKey: { epoch: PROFILE_EPOCH_MAX, key: new Uint8Array(PROFILE_KEY_BYTES).fill(0xff) },
    },
  };
}

describe("the largest body there is", () => {
  it("costs at most 6 bytes of JSON per UTF-16 unit, and a control character costs that", () => {
    let worst = 0;
    for (let u = 0; u <= 0xffff; u++) {
      const n = new TextEncoder().encode(JSON.stringify(String.fromCharCode(u))).length - 2;
      if (n > worst) worst = n;
    }
    expect(worst).toBe(6);
    expect(JSON.stringify("\u0001")).toHaveLength(8);
  });

  // MUTATION (the fact back to "chars x 4 + 1024", or the preview, the keys or the
  // sender's card key left out of the body): the framed length differs from the fact.
  it("is the fact the ceiling is derived from, built by the real encoder", () => {
    const { fields, body } = worstBody();
    expect(() => requireSendableBody(body)).not.toThrow();
    expect(linkPreviewBytes(body.linkPreview!)).toBe(WIRE_LINK_PREVIEW_MAX_BYTES);
    const sealed = encodeBoundBody(fields, body, requireSessionSuite);
    // What padPlaintext frames: the length field and the sealed layer's data.
    expect(4 + readPadded(sealed).length).toBe(WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES);
    expect(sealed.length).toBe(padmeLength(WIRE_MESSAGE_BODY_MAX_FRAMED_BYTES));
  });

  // MUTATION (requireSendableBody not called, or a bound unchecked): one more
  // of anything goes through, and its body is past the fact.
  it("refuses one more of anything at the send, by name", () => {
    const { body } = worstBody();
    const over = (b: MessageBody) => () => requireSendableBody(b);
    expect(over({ ...body, text: body.text + "a" })).toThrow(/over_bound: text/);
    expect(over({ ...body, linkPreview: { ...body.linkPreview, siteName: "a" } })).toThrow(
      /over_bound: link_preview/,
    );
    const keys = { ...body.attachmentKeys };
    keys["00000fff-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] = { key: "ab".repeat(32) };
    expect(over({ ...body, attachmentKeys: keys })).toThrow(/over_bound: attachments/);
    expect(
      over({ text: "", attachmentKeys: { ["x".repeat(400)]: { key: "ab".repeat(32) } } }),
    ).toThrow(/over_bound: attachment_id/);
    expect(
      over({
        text: "",
        attachmentKeys: { "00000001-aaaa-4aaa-8aaa-aaaaaaaaaaaa": { key: "k".repeat(4000) } },
      }),
    ).toThrow(/over_bound: attachment_key/);
    const named = { ...body.attachmentKeys };
    const [first] = Object.keys(named);
    named[first] = { ...named[first], name: worstName() + "a" };
    expect(over({ ...body, attachmentKeys: named })).toThrow(/over_bound: attachment_name/);
  });
});

describe("message limits", () => {
  // A direct message's `encrypted_content` is the whole fan-out: an envelope for
  // each device of the recipient and for each OTHER device of the sender. A roster
  // holds at most MAX_DEVICES_PER_ACCOUNT (the chain rule refuses one more:
  // `device-limit`), so a payload carries at most twice that many.
  const MAX_ENVELOPES = 2 * WIRE_MAX_DEVICES_PER_ACCOUNT;

  /** The envelope of one device for a plaintext of `plaintext` bytes, as base64 text in the payload. */
  const envelopeText = (plaintext: number, withHandshake: boolean) =>
    4 *
      Math.ceil(
        ((withHandshake ? WIRE_ENVELOPE_FRAMING_BYTES + WIRE_SEALED_HANDSHAKE_BYTES[1] : 0) +
          WIRE_ENVELOPE_FRAMING_BYTES +
          WIRE_SEALED_HEADER_BYTES[1] +
          plaintext +
          WIRE_AEAD_OVERHEAD_BYTES) /
          3,
      ) +
    WIRE_PAYLOAD_ENTRY_OVERHEAD_BYTES;

  it("bounds the envelopes of a message by twice the devices of an account", () => {
    // The recipient's devices, and the sender's other ones: each roster at its limit.
    const recipient = WIRE_MAX_DEVICES_PER_ACCOUNT;
    const senderOthers = WIRE_MAX_DEVICES_PER_ACCOUNT - 1;
    expect(recipient + senderOthers).toBeLessThanOrEqual(MAX_ENVELOPES);
    // At most 5 devices an account.
    expect(MAX_ENVELOPES).toBe(10);
  });

  it("keeps the worst legitimate message under the server's ciphertext ceiling", () => {
    // The largest message anyone may send (worstBody: every maximum at once,
    // padded inside the seal to its Padmé class), then one envelope
    // per device — each behind the sealed header, each with a sealed handshake
    // in front (a device with no session yet) — and base64's 4/3 expansion.
    // The largest body's sealed length, as the real encoder writes it.
    const { fields, body } = worstBody();
    const worstPlaintextBytes = encodeBoundBody(fields, body, requireSessionSuite).length;
    const worstCiphertextBytes = MAX_ENVELOPES * envelopeText(worstPlaintextBytes, true);

    expect(worstCiphertextBytes).toBeLessThan(MESSAGE_CIPHERTEXT_MAX_BYTES);
    // MUTATION: the fan-out left out of the derivation (one envelope, as it was) —
    // a message to a roster at its limit is "too large" at the first character.
    expect(MESSAGE_CIPHERTEXT_MAX_BYTES - worstCiphertextBytes).toBeLessThan(
      WIRE_REQUEST_OVERHEAD_BYTES + 1,
    );
  });

  it("lets the smallest message through to a full roster on both sides", () => {
    // "hi": the content floor, 1024 bytes, in one envelope per device of both
    // rosters at the limit.
    expect(MAX_ENVELOPES * envelopeText(1024, false)).toBeLessThan(MESSAGE_CIPHERTEXT_MAX_BYTES);
    // The 64 KiB this ceiling replaced refused it already at the limit of then,
    // ten devices an account: 19 envelopes.
    expect(19 * envelopeText(1024, false)).toBeGreaterThan(64 * 1024);
  });

  it("is a ceiling the server and the database can carry", () => {
    expect(MESSAGE_CIPHERTEXT_MAX_BYTES).toBeLessThan(WIRE_RQLITE_BODY_BYTES);
  });

  it("is the number message-create refuses at", () => {
    const source = readFileSync(
      join(__dirname, "..", "..", "serverless", "message-create", "function.go"),
      "utf8",
    );
    // MUTATION: a literal in the function — the drift the derivation exists to prevent.
    expect(source).toMatch(/const maxCiphertextBytes = oh\.MessageCiphertextMaxBytes\b/);
  });

  it("shows the counter before the limit, not after it", () => {
    // The counter is the only warning: past the limit the send button is simply
    // dead, and a dead button with no number beside it explains nothing. So the
    // window has to open while there is still room left to use.
    expect(MESSAGE_COUNTER_VISIBLE_WITHIN).toBeGreaterThan(0);
    expect(MESSAGE_COUNTER_VISIBLE_WITHIN).toBeLessThan(MESSAGE_MAX_LENGTH);
  });
});
