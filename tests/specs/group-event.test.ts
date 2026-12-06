/**
 * The group event catalogue (`groupEvent.ts`): what a private
 * group's deposits say, byte-exact and refused by name.
 *
 * Vectors: `tests/vectors/group-event.json`. Regenerate only when the format
 * changes, deliberately:
 *
 *   WRITE_GROUP_EVENT_VECTORS=1 pnpm --filter @anchat/tests exec jest specs/group-event -w 1
 */
import fs from "node:fs";
import path from "node:path";

import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import { decodeDmEvent, readDmEvent } from "@/data/crypto/v2/dmEvent";
import {
  encodeGroupControl,
  encodeGroupSenderKey,
  encodeGroupDeleted,
  encodeGroupMessage,
  encodeGroupPinSet,
  encodeGroupReactionSet,
  encodeGroupReceipt,
  GROUP_CONTENT_EVENT_TYPES,
  GROUP_CONTROL_EVENT_TYPES,
  GroupEventError,
  groupEventIdOf,
  groupEventLabel,
  groupPositionOf,
  isGroupEventLabel,
  readGroupContent,
  type GroupContentRead,
} from "@/data/crypto/v2/groupEvent";
import { toHex } from "@/data/crypto/utils/encoding";

const FILE = path.join(__dirname, "..", "vectors", "group-event.json");
const CONV = "33333333-3333-4333-8333-333333333333";
const SENDER = "11111111-1111-4111-8111-111111111111";
const EID = "e".repeat(32);
const VERSION = "a".repeat(32);
const POS = 1_800_000_000_000 * 1024 + 7;

const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));

const message = (purpose: "message" | "edit") =>
  encodeGroupMessage(
    {
      suite: CURRENT_SUITE.id,
      senderUserId: SENDER,
      conversationId: CONV,
      messageId: "m-1",
      versionId: VERSION,
      purpose,
      sentAtMs: 1_800_000_000_000,
      addressed: [],
      rosterVersions: [],
    },
    {
      text: "hello @bob",
      position: POS,
      meta: { contentType: "TEXT", replyToMessageId: null, metadata: null },
    },
  );

interface Case {
  name: string;
  type: string;
  plaintext: string;
}

function build(): Case[] {
  return [
    { name: "a message", type: "group.message.new", plaintext: toHex(message("message")) },
    { name: "an edit", type: "group.message.edited", plaintext: toHex(message("edit")) },
    {
      name: "a delete",
      type: "group.message.deleted",
      plaintext: toHex(
        encodeGroupDeleted({
          eventId: EID,
          conversationId: CONV,
          messageIds: ["m-1", "m-2"],
          deletedAt: "2026-11-12T10:00:00.000Z",
          position: POS,
        }),
      ),
    },
    {
      name: "a reaction",
      type: "group.reaction.set",
      plaintext: toHex(
        encodeGroupReactionSet({
          eventId: EID,
          conversationId: CONV,
          messageId: "m-1",
          emoji: "👍",
          setAt: POS,
        }),
      ),
    },
    {
      name: "a pin",
      type: "group.pin.set",
      plaintext: toHex(
        encodeGroupPinSet({
          eventId: EID,
          conversationId: CONV,
          messageId: "m-1",
          pinned: true,
          setAt: POS,
        }),
      ),
    },
    {
      name: "a receipt",
      type: "group.receipt",
      plaintext: toHex(
        encodeGroupReceipt({ eventId: EID, conversationId: CONV, readThrough: POS }),
      ),
    },
  ];
}

if (process.env.WRITE_GROUP_EVENT_VECTORS === "1") {
  fs.writeFileSync(FILE, JSON.stringify({ cases: build() }, null, 2) + "\n");
}
const vectors: { cases: Case[] } = JSON.parse(fs.readFileSync(FILE, "utf8"));

describe("the group content vectors", () => {
  it("cover every content type", () => {
    expect(vectors.cases.map(c => c.type).sort()).toEqual([...GROUP_CONTENT_EVENT_TYPES].sort());
  });

  it.each(vectors.cases)("$name: the bytes are pinned and read back as its type", c => {
    const read = readGroupContent(fromHex(c.plaintext));
    // MUTATION: a label or a field renamed — the bytes no longer match the vector.
    expect(read.type).toBe(c.type);
    expect(groupPositionOf(read)).toBe(POS);
    const again = build().find(b => b.type === c.type)!;
    expect(again.plaintext).toBe(c.plaintext);
  });
});

describe("what a reader refuses, by name", () => {
  it("a DM label is not group content (a 0x20 carries a group's voice only)", () => {
    const dm = sealLabelled("anchat-dm-receipt-v1", JSON.stringify({ event_id: EID }), 1);
    // MUTATION: the label map shared with the DM catalogue — a DM event rides a group chain.
    expect(() => readGroupContent(dm)).toThrow(
      expect.objectContaining({ code: "GROUP_EVENT_UNKNOWN_LABEL" }),
    );
  });

  it("a pairwise group control is not group content", () => {
    const control = encodeGroupControl("group.exempt", { event_id: EID, conversation_id: CONV });
    expect(() => readGroupContent(control)).toThrow(
      expect.objectContaining({ code: "GROUP_EVENT_NOT_PERMITTED" }),
    );
  });

  it("a message needs its author position, and an unknown field is malformed", () => {
    expect(() =>
      encodeGroupMessage(
        {
          suite: CURRENT_SUITE.id,
          senderUserId: SENDER,
          conversationId: CONV,
          messageId: "m",
          versionId: VERSION,
          purpose: "message",
          sentAtMs: 1,
          addressed: [],
          rosterVersions: [],
        },
        { text: "x" },
      ),
    ).toThrow(GroupEventError);
    const extra = sealLabelled(
      groupEventLabel("group.receipt"),
      JSON.stringify({ event_id: EID, conversation_id: CONV, read_through: POS, extra: 1 }),
      1,
    );
    expect(() => readGroupContent(extra)).toThrow(
      expect.objectContaining({ code: "GROUP_EVENT_MALFORMED" }),
    );
  });

  it("an event id that is not 32 hex digits is refused at the writer", () => {
    expect(() =>
      encodeGroupReceipt({ eventId: "short", conversationId: CONV, readThrough: POS }),
    ).toThrow(expect.objectContaining({ code: "GROUP_EVENT_MALFORMED" }));
  });
});

describe("the pairwise controls ride the DM decode", () => {
  it.each(GROUP_CONTROL_EVENT_TYPES.filter(t => t !== "group.sender-key"))(
    "%s reads through readDmEvent as itself",
    type => {
      const bytes = encodeGroupControl(type, { event_id: EID, conversation_id: CONV, n: 1 });
      expect(isGroupEventLabel(groupEventLabel(type))).toBe(true);
      const read = decodeDmEvent(bytes, 1);
      // MUTATION: the DM reader not handing over a group label — every control is "unknown label".
      expect(read).toMatchObject({ type, eventId: EID, conversationId: CONV, fields: { n: 1 } });
      expect(readDmEvent(bytes, 1).type).toBe(type);
    },
  );

  it("group.sender-key is framed as bytes and read back as itself, its distribution intact", () => {
    const inner = new Uint8Array([7, 8, 9]);
    const read = decodeDmEvent(
      encodeGroupSenderKey({ eventId: EID, conversationId: CONV, inner }),
      1,
    ) as { type: string; eventId: string; conversationId: string; inner: Uint8Array | null };
    // MUTATION: the reader parsing it as JSON, or the writer framing it otherwise —
    // no sender key reaches a member.
    expect(read).toMatchObject({ type: "group.sender-key", eventId: EID, conversationId: CONV });
    expect(Array.from(read.inner ?? [])).toEqual([7, 8, 9]);
    // A real distribution is a control-sized labelled plaintext (2048 bytes): the
    // carrier must hold it whole.
    // MUTATION: the carrier sealed at the control size — "does not fit … chunk it".
    const full = new Uint8Array(2048).fill(1);
    const bigRead = decodeDmEvent(
      encodeGroupSenderKey({ eventId: EID, conversationId: CONV, inner: full }),
      1,
    ) as { inner: Uint8Array | null };
    expect(bigRead.inner?.length).toBe(2048);
    expect(() =>
      encodeGroupControl("group.sender-key", { event_id: EID, conversation_id: CONV }),
    ).toThrow(expect.objectContaining({ code: "GROUP_EVENT_MALFORMED" }));
  });

  it("a message event's id is its version, a content event's its own", () => {
    const read = readGroupContent(message("message")) as Extract<
      GroupContentRead,
      { bound: unknown }
    >;
    expect(groupEventIdOf(read)).toBe(`m-1:${VERSION}`);
    expect(groupEventIdOf(readGroupContent(fromHex(vectors.cases[5].plaintext)))).toBe(EID);
  });
});
