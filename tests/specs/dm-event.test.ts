/**
 * The DM event catalogue (`dmEvent.ts`): what a deposit between
 * the parties of a DM — or the devices of one account — says, read exactly,
 * and who may say it.
 *
 * The vectors (`tests/vectors/dm-event.json`) pin the plaintext of every
 * content-plane event, and of the file-cap controls, byte for byte: a writer and a reader on two builds must
 * agree on them, and the encodings are deterministic (no randomness inside a
 * labelled plaintext; the pad is zeros). `DM_EVENT_VECTORS_WRITE=1` rewrites
 * the file from the code, for a deliberate format change only.
 */
import { requireSessionSuite } from "@/data/crypto/v2/cipherSuite";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DM_EVENT_SENDERS,
  DM_EVENT_TYPES,
  DmEventError,
  dmControlLabel,
  decodeDmEvent,
  encodeDmControl,
  encodeDmControlBytes,
  encodeDmDeleted,
  encodeDmMessage,
  encodeDmPinSet,
  encodeDmReactionSet,
  encodeDmReceipt,
  isDmEventPermitted,
  openDmEventLayer,
  readDmEvent,
  withSenderExtensions,
  type DmSenderContext,
} from "@/data/crypto/v2/dmEvent";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import {
  encodeBoundBody,
  isContentProfileLabel,
  sealLabelled,
  type BoundFields,
} from "@/data/crypto/v2/boundPlaintext";
import { encodeProfileWant } from "@/data/crypto/v2/profileGrant";
import { toHex } from "@/data/crypto/utils/encoding";
import { FETCH_CAP_MAX_CHARS } from "@/data/crypto/v2/fetchCaps";
import { DEPOSIT_CLASS_BYTES } from "@/data/crypto/v2/wireSizes.gen";

const VECTORS = resolve(__dirname, "../vectors/dm-event.json");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const CONV = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "0123456789abcdef0123456789abcdef";
const VERSION = "fedcba9876543210fedcba9876543210";
const P = 1_793_181_600_000 * 1024 + 7;

const fields = (over: Partial<BoundFields> = {}): BoundFields => ({
  suite: CURRENT_SUITE.id,
  senderUserId: A,
  conversationId: CONV,
  messageId: "m-1",
  versionId: VERSION,
  purpose: "message",
  sentAtMs: 1_793_181_600_000,
  addressed: [],
  rosterVersions: [],
  ...over,
});

const meta = { contentType: "TEXT", replyToMessageId: null, metadata: null };

/** Every content-plane event, deterministic: what the vectors pin. */
function cases(): Record<string, Uint8Array> {
  return {
    "message.new": encodeDmMessage(fields(), { text: "hello", position: P, meta }),
    "message.edited": encodeDmMessage(fields({ purpose: "edit", sentAtMs: 1_793_181_660_000 }), {
      text: "hello, edited",
      position: P + 61_440_000,
      meta,
    }),
    "message.deleted": encodeDmDeleted({
      eventId: EVENT_ID,
      conversationId: CONV,
      messageIds: ["m-1", "m-2"],
      deletedAt: "2026-10-28T10:00:00.000Z",
      position: P + 1,
    }),
    "reaction.set": encodeDmReactionSet({
      eventId: EVENT_ID,
      conversationId: CONV,
      messageId: "m-1",
      emoji: "👍",
      setAt: P + 2,
    }),
    "reaction.set:removed": encodeDmReactionSet({
      eventId: EVENT_ID,
      conversationId: CONV,
      messageId: "m-1",
      emoji: null,
      setAt: P + 3,
    }),
    "pin.set": encodeDmPinSet({
      eventId: EVENT_ID,
      conversationId: CONV,
      messageId: "m-1",
      pinned: true,
      setAt: P + 4,
    }),
    receipt: encodeDmReceipt({ eventId: EVENT_ID, conversationId: CONV, readThrough: P }),
    // A file's fetch caps asked of its author, and the answer.
    "attachment.caps-want": encodeDmControl("attachment.caps-want", {
      event_id: EVENT_ID,
      attachment_id: "44444444-4444-4444-8444-444444444444",
    }),
    // Real-length caps: what Orama 0.4.5 mints, 410 characters each.
    "attachment.caps": encodeDmControl("attachment.caps", {
      event_id: EVENT_ID,
      attachment_id: "44444444-4444-4444-8444-444444444444",
      caps: realCaps(4, "f"),
      thumb_caps: realCaps(2, "t"),
      caps_expire_min: 29_890_000,
    }),
    // The ids of the missed calls an own device just saw, nothing else.
    "calls.seen": encodeDmControl("calls.seen", {
      event_id: EVENT_ID,
      call_ids: ["0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11", "44444444-4444-4444-8444-444444444444"],
    }),
    // A ring an own device answered or declined, its id and the word alone.
    "call.ring-word": encodeDmControl("call.ring-word", {
      event_id: EVENT_ID,
      call_id: "0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11",
      word: "declined",
    }),
  };
}

/**
 * A fetch cap as Orama 0.4.5 mints it (`capability.MintFetch`, measured for namespace
 * `example-ns`, a CIDv1 and a 43-character device thumbprint): base64url of its claims, a dot, the
 * base64url HMAC — 410 characters. `count` of them, told apart by their MAC's last character.
 */
const REAL_CAP =
  "eyJ2IjoxLCJucyI6ImFuY2hhdC12MSIsImNpZCI6ImJhZnliZWlhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwicnQiOiJlbmM6NWx2T2JBV3NCODM4cm1QWW1iUzBPMFErZ3NjNHJXWW1TOXlKYzNnV0VvRXZZZGJzVkJTZ1ZsVW5mQ2VvZ2lMUTBWbUxnS0REMWNnd1hJUlg1YmlwTkp6VEk1QkMwT0E9IiwiaWQiOiI5ZmUxZWJlNTZhZjMyNWZiNWIyMDQ1NjI4OGJhMTBlZCIsImlhdCI6MTc5NDk2MjUzNiwiZXhwIjoxNzk1NTY3MzM2fQ.aUeVMMOcjDaMJ_-DYmpBauic3cb7IFH0I-9RX46lwf8";
function realCaps(count: number, tag: string): string[] {
  return Array.from({ length: count }, (_, i) => `${REAL_CAP.slice(0, -2)}${tag}${i}`);
}

describe("the vectors", () => {
  it("pins every content-plane event byte for byte", () => {
    const now = Object.fromEntries(Object.entries(cases()).map(([k, v]) => [k, toHex(v)]));
    if (process.env.DM_EVENT_VECTORS_WRITE === "1") {
      writeFileSync(VECTORS, `${JSON.stringify({ version: 1, events: now }, null, 2)}\n`);
    }
    const pinned = JSON.parse(readFileSync(VECTORS, "utf8")) as {
      events: Record<string, string>;
    };
    // MUTATION: a field renamed, reordered or a label changed — every reader
    // on the other build refuses what this one writes.
    expect(now).toEqual(pinned.events);
  });

  it("reads every vector back as the event it is", () => {
    const pinned = JSON.parse(readFileSync(VECTORS, "utf8")) as {
      events: Record<string, string>;
    };
    for (const [name, hex] of Object.entries(pinned.events)) {
      const bytes = Uint8Array.from(Buffer.from(hex, "hex"));
      expect(readDmEvent(bytes, 1).type).toBe(name.split(":")[0]);
    }
  });
});

describe("A caps answer fits what it carries", () => {
  it("4 + 2 real caps, and 4 + 2 at the longest a body carries, seal and read back whole", () => {
    expect(REAL_CAP).toHaveLength(410);
    const longest = (n: number, c: string) =>
      Array.from({ length: n }, (_, i) => `${c}${i}${"A".repeat(FETCH_CAP_MAX_CHARS - 6)}.mac`);
    for (const [caps, thumbCaps] of [
      [realCaps(4, "f"), realCaps(2, "t")],
      [longest(4, "f"), longest(2, "t")],
    ]) {
      expect(Math.max(...[...caps, ...thumbCaps].map(c => c.length))).toBeLessThanOrEqual(
        FETCH_CAP_MAX_CHARS,
      );
      // MUTATION: a control-sized label — BoundPlaintextError "does not fit the control size":
      // every caps answer refused at the seal, and an expired file never opens again.
      const sealed = encodeDmControl("attachment.caps", {
        event_id: EVENT_ID,
        attachment_id: "44444444-4444-4444-8444-444444444444",
        caps,
        thumb_caps: thumbCaps,
        caps_expire_min: 29_890_000,
      });
      const read = readDmEvent(sealed, 1);
      expect(read.type).toBe("attachment.caps");
      if (read.type !== "attachment.caps") throw new Error("unreachable");
      expect(read.fields).toMatchObject({ caps, thumb_caps: thumbCaps });
    }
  });
});

describe("reading", () => {
  it("names a message body's type by its purpose, and keeps its position and row fields", () => {
    const read = readDmEvent(cases()["message.new"], 1);
    expect(read.type).toBe("message.new");
    if (read.type !== "message.new") throw new Error("unreachable");
    expect(read.bound.body).toMatchObject({ text: "hello", position: P, meta });
    expect(readDmEvent(cases()["message.edited"], 1).type).toBe("message.edited");
  });

  it("refuses a DM message without an author position, writing or reading", () => {
    // MUTATION: the position check dropped — a message with no place in the
    // author's order lands at an arbitrary one.
    expect(() => encodeDmMessage(fields(), { text: "x", meta })).toThrow(DmEventError);
    const bare = encodeBoundBody(fields(), { text: "x" }, requireSessionSuite);
    expect(() => readDmEvent(bare, 1)).toThrow(/DM_EVENT_MALFORMED/);
  });

  it("reads a control exactly: an unknown field, a missing one or a bad value is malformed", () => {
    const { content } = openDmEventLayer(cases().receipt);
    expect(content.length).toBeGreaterThan(0);
    // MUTATION: the exact key set relaxed — a field this build does not know is read past.
    expect(() => encodeDmControl("tier.changed", { event_id: "not-an-id" } as never)).toThrow(
      /event_id/,
    );
    expect(() =>
      encodeDmReactionSet({
        eventId: EVENT_ID,
        conversationId: CONV,
        messageId: "m-1",
        emoji: "x".repeat(40),
        setAt: P,
      }),
    ).toThrow(/emoji/);
    expect(() =>
      encodeDmDeleted({
        eventId: EVENT_ID,
        conversationId: CONV,
        messageIds: [],
        deletedAt: "2026-10-28T10:00:00.000Z",
        position: P,
      }),
    ).toThrow(DmEventError);
    expect(() =>
      encodeDmReceipt({ eventId: EVENT_ID, conversationId: CONV, readThrough: 0 }),
    ).toThrow(/read_through/);
  });

  it("frames another package's control under its own label, and keeps an existing format's", () => {
    const vanishing = encodeDmControl("account.vanishing", {
      event_id: EVENT_ID,
      vanish_link: "abc",
    });
    const read = readDmEvent(vanishing, 1);
    expect(read).toMatchObject({ type: "account.vanishing", eventId: EVENT_ID });
    // The profile mail is a format of its own: carried as bytes under its DM
    // label, handed back whole to its owner's decoder.
    const want = encodeProfileWant({
      requesterUserId: A,
      requesterDeviceId: "d-1",
      ownerUserId: B,
      tierWanted: 1,
      epochHeld: 0,
    } as never);
    const framed = encodeDmControlBytes("profile.want", {
      eventId: EVENT_ID,
      conversationId: null,
      inner: want,
    });
    const back = readDmEvent(framed, 1);
    expect(back).toMatchObject({ type: "profile.want", eventId: EVENT_ID, conversationId: null });
    if (!("inner" in back) || !back.inner) throw new Error("no inner payload");
    expect(Buffer.from(back.inner).equals(Buffer.from(want))).toBe(true);
    // MUTATION: a byte-framed type taking JSON — its owner's decoder never sees its format.
    expect(() => encodeDmControl("profile.want", { event_id: EVENT_ID })).toThrow(
      /format of its own/,
    );
    expect(dmControlLabel("door.handover")).toBe("anchat-dm-door.handover-v1");
  });

  it("refuses a label it does not know, by name", () => {
    const forged = sealLabelled(
      "anchat-dm-recieve-v1",
      JSON.stringify({ event_id: EVENT_ID, conversation_id: CONV, read_through: P }),
      1,
    );
    // MUTATION: an unknown label read as the nearest known one.
    expect(() => readDmEvent(forged, 1)).toThrow(/DM_EVENT_UNKNOWN_LABEL/);
  });
});

describe("one decode, refusals by name", () => {
  it("folds every malformed body into DM_EVENT_MALFORMED, and keeps 'update the app' as itself", () => {
    const garbage = new Uint8Array(1024);
    // MUTATION: the body's own error passed through — the pipeline cannot name the drop.
    expect(() => decodeDmEvent(garbage, 1)).toThrow(DmEventError);
    try {
      decodeDmEvent(garbage, 1);
    } catch (err) {
      expect((err as DmEventError).code).toBe("DM_EVENT_MALFORMED");
    }
    expect(decodeDmEvent(cases().receipt, 1).type).toBe("receipt");
  });
});

describe("the certificate goes in at the seal", () => {
  it("re-layers a planned plaintext with the extensions, at the same size", () => {
    for (const [name, plain] of Object.entries(cases())) {
      const sealed = withSenderExtensions(
        plain,
        {
          senderCert: new Uint8Array(64).fill(7),
          sealedAtMs: 1_793_181_600_123,
        },
        1,
      );
      // The certificate's room is kept in the control size and the content
      // padding is a class: the size does not move when the certificate arrives.
      // A caps answer is content-sized past the 1 KiB floor, where a Padmé class is 128
      // bytes wide: the certificate may take it to the next one, inside the deposit's first
      // class (12 KiB) all the same — the deposit, not the plaintext, is what the server sees.
      if (name === "attachment.caps") {
        expect(sealed.length).toBeGreaterThanOrEqual(plain.length);
        expect(sealed.length).toBeLessThan(DEPOSIT_CLASS_BYTES);
      } else {
        expect(sealed.length).toBe(plain.length);
      }
      const { extensions } = openDmEventLayer(sealed);
      expect(extensions.sealedAtMs).toBe(1_793_181_600_123);
      expect(readDmEvent(sealed, 1).type).toBe(readDmEvent(plain, 1).type);
    }
  });

  it("refuses a plaintext that already carries a certificate", () => {
    const once = withSenderExtensions(
      cases().receipt,
      {
        senderCert: new Uint8Array([1]),
        sealedAtMs: 1,
      },
      1,
    );
    // MUTATION: the check dropped — a certificate bound to another device rides on.
    expect(() =>
      withSenderExtensions(once, { senderCert: new Uint8Array([2]), sealedAtMs: 2 }, 1),
    ).toThrow(/already carries a certificate/);
  });
});

describe("who may send it", () => {
  const ctx = (over: Partial<DmSenderContext> = {}): DmSenderContext => ({
    senderUserId: B,
    selfUserId: A,
    peerUserId: B,
    senderIsContact: true,
    requestOutToSender: false,
    authors: [],
    ...over,
  });

  it("states a rule for every event of the catalogue", () => {
    expect(Object.keys(DM_EVENT_SENDERS).sort()).toEqual([...DM_EVENT_TYPES].sort());
  });

  it("either party: the peer or an own device, never a third account", () => {
    expect(isDmEventPermitted("message.new", ctx())).toBe(true);
    expect(isDmEventPermitted("message.new", ctx({ senderUserId: A }))).toBe(true);
    // MUTATION: the party check dropped — anyone holding a door writes into the chat.
    expect(isDmEventPermitted("message.new", ctx({ senderUserId: "c" }))).toBe(false);
    expect(isDmEventPermitted("receipt", ctx({ peerUserId: null }))).toBe(false);
  });

  it("the author only, for an edit or a delete, of every message named", () => {
    expect(isDmEventPermitted("message.edited", ctx({ authors: [B] }))).toBe(true);
    // MUTATION: the author rule as "either party" — the peer edits my message.
    expect(isDmEventPermitted("message.edited", ctx({ authors: [A] }))).toBe(false);
    expect(isDmEventPermitted("message.deleted", ctx({ authors: [B, A] }))).toBe(false);
    expect(isDmEventPermitted("message.deleted", ctx({ authors: [] }))).toBe(false);
  });

  it("own devices only, for the profile root", () => {
    expect(isDmEventPermitted("profile.keys", ctx())).toBe(false);
    expect(isDmEventPermitted("profile.keys", ctx({ senderUserId: A }))).toBe(true);
  });

  it("own devices only, for a part of the history keys, framed as bytes under its content label", () => {
    // MUTATION (sender rule `contact-or-own`): a contact plants keys on this device.
    expect(isDmEventPermitted("archive.keys", ctx())).toBe(false);
    expect(isDmEventPermitted("archive.keys", ctx({ senderUserId: A }))).toBe(true);
    const inner = new Uint8Array([1, 2, 3]);
    const read = readDmEvent(
      encodeDmControlBytes("archive.keys", { eventId: EVENT_ID, conversationId: null, inner }),
      1,
    );
    expect(read).toMatchObject({ type: "archive.keys", conversationId: null, inner });
    expect(isContentProfileLabel("anchat-dm-archive.keys-v1")).toBe(true);
  });

  it("names no account.keys and no session.reset-done (nothing sends or reads them)", () => {
    // MUTATION: a type back in the catalogue with no sender and no reader — an
    // applier that would only throw, or one that silently does nothing.
    expect(DM_EVENT_TYPES as readonly string[]).not.toContain("account.keys");
    expect(DM_EVENT_TYPES as readonly string[]).not.toContain("session.reset-done");
  });

  it("a contact, and the requested party for an accept", () => {
    expect(isDmEventPermitted("door.handover", ctx({ senderIsContact: false }))).toBe(false);
    expect(isDmEventPermitted("dm.accept", ctx())).toBe(false);
    expect(isDmEventPermitted("dm.accept", ctx({ requestOutToSender: true }))).toBe(true);
    expect(isDmEventPermitted("dm.request", ctx({ senderUserId: "c", peerUserId: null }))).toBe(
      true,
    );
  });
});
