/**
 * The fetch caps of an attachment travel SEALED, beside its key:
 * `MessageBody.attachmentKeys[id]` carries `caps` and `thumbCaps` (wire `caps`,
 * `thumb_caps`) — no expiry: a stored file's caps live as long
 * as the file (`lifetime: "file"`) — and nothing the server stores names a cap —
 * the descriptor (`wireDescriptorOf`) keeps none. A cap is a token that opens a
 * stored object to whoever holds it, so it rides only where the file key does.
 */
import {
  decodeMessageBody,
  encodeMessageBody,
  requireSendableBody,
} from "@/data/crypto/v2/messageBody";
import {
  FETCH_CAP_MAX_CHARS,
  FetchCapUnsealableError,
  decodeRowCaps,
  encodeRowCaps,
} from "@/data/crypto/v2/fetchCaps";
import { wireDescriptorOf } from "@/core/use-cases/attachments/queuedUploadJob";

const ID = "00000001-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEY = "ab".repeat(32);
const caps = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}${i}.mac${i}`);

describe("the caps in the sealed body", () => {
  it("round-trip beside the key, in the server's names on the wire", () => {
    const body = {
      text: "",
      attachmentKeys: {
        [ID]: {
          key: KEY,
          thumbnailKey: KEY,
          caps: caps(4, "f"),
          thumbCaps: caps(2, "t"),
        },
      },
    };
    const wire = encodeMessageBody(body);
    const entry = JSON.parse(wire).attachment_keys[ID];
    // MUTATION: the TS names written to the wire — another build reads no caps; or an expiry
    // written for caps that have none.
    expect(Object.keys(entry)).toEqual(["key", "thumbnailKey", "caps", "thumb_caps"]);
    expect(decodeMessageBody(wire)).toEqual(body);
  });

  it("an older build's caps (with their expiry, of a content id) are read as none, never as caps", () => {
    const wire = JSON.stringify({
      text: "hi",
      attachment_keys: { [ID]: { key: KEY, caps: caps(4, "f"), caps_expire_min: 29_500_000 } },
    });
    // MUTATION: the older field refused as unknown — the whole message unreadable; or its caps
    // kept — a download of a stored file tried with a content id's caps.
    expect(decodeMessageBody(wire).attachmentKeys![ID]).toEqual({ key: KEY });
  });

  it("an entry without caps is written byte for byte as before (no field added)", () => {
    const wire = encodeMessageBody({
      text: "x",
      attachmentKeys: { [ID]: { key: KEY, name: "a.jpg" } },
    });
    expect(wire).toBe(`{"text":"x","attachment_keys":{"${ID}":{"key":"${KEY}","name":"a.jpg"}}}`);
  });

  it("refuses half the caps, a cap past its bound, and an unknown field, by name", () => {
    const entryWire = (extra: Record<string, unknown>) =>
      JSON.stringify({ text: "", attachment_keys: { [ID]: { key: KEY, ...extra } } });
    expect(() => decodeMessageBody(entryWire({ thumb_caps: caps(1, "t") }))).toThrow(/fetch caps/);
    expect(() =>
      decodeMessageBody(entryWire({ caps: ["x".repeat(FETCH_CAP_MAX_CHARS) + ".y"] })),
    ).toThrow(/fetch caps/);
    expect(() => decodeMessageBody(entryWire({ cap: "a.b" }))).toThrow(/unknown field cap/);
    // 4 for a file and 2 for a thumbnail at most; the server's 2 + 2 are read.
    expect(() => decodeMessageBody(entryWire({ caps: caps(5, "f") }))).toThrow(/1 to 4/);
    expect(() =>
      decodeMessageBody(entryWire({ caps: caps(1, "f"), thumb_caps: caps(3, "t") })),
    ).toThrow(/1 to 2/);
    expect(
      decodeMessageBody(entryWire({ caps: caps(2, "f"), thumb_caps: caps(2, "t") }))
        .attachmentKeys![ID].thumbCaps,
    ).toHaveLength(2);
    // At the send, before anything is sealed.
    expect(() =>
      requireSendableBody({
        text: "",
        attachmentKeys: { [ID]: { key: KEY, caps: ["no dot here"] } },
      }),
    ).toThrow(FetchCapUnsealableError);
  });

  it("the row keeps them in the same names, and reads them back", () => {
    const held = { caps: caps(2, "f"), thumbCaps: caps(2, "t") };
    expect(decodeRowCaps(encodeRowCaps(held))).toEqual(held);
    expect(encodeRowCaps(held)).not.toMatch(/expire/);
    expect(decodeRowCaps(null)).toBeNull();
  });
});

describe("nothing the server stores names a cap", () => {
  it("the wire descriptor of an attachment carries no cap and no key", () => {
    const wire = wireDescriptorOf({
      attachment_id: ID,
      encrypted_file_url: "0123456789abcdef0123456789abcdef",
      encryption_key: "sealed",
      thumbnail_encryption_key: "sealed",
      fetch_caps: encodeRowCaps({ caps: caps(1, "f") }),
      metadata: { width: 1, filename: "secret.jpg" },
    });
    // MUTATION: the row's fetch_caps column spread into the descriptor — the
    // server stores a token that opens the file.
    expect(JSON.stringify(wire)).not.toMatch(/f0\.mac0|caps/);
    expect(wire).not.toHaveProperty("encryption_key");
  });
});
