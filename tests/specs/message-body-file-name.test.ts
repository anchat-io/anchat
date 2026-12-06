/**
 * A file's name rides in the sealed body, with its key:
 * it used to travel in the plaintext descriptor and in `attachment.upload-meta`,
 * where the server stored and announced it.
 */
import {
  ATTACHMENT_NAME_MAX_JSON_BYTES,
  decodeMessageBody,
  encodeMessageBody,
  requireSendableBody,
} from "@/data/crypto/v2/messageBody";
import { wireDescriptorOf } from "@/core/use-cases/attachments/queuedUploadJob";

const ID = "00000001-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

it("carries an attachment's name with its key, and reads it back", () => {
  const body = {
    text: "",
    attachmentKeys: { [ID]: { key: "ab".repeat(32), name: "passport.pdf" } },
  };
  // MUTATION: the decoder drops `name` — the receiver shows no name.
  expect(decodeMessageBody(encodeMessageBody(body))).toEqual(body);
});

it("reads a body with no name, and refuses a name that is not text", () => {
  expect(
    decodeMessageBody(JSON.stringify({ text: "", attachment_keys: { [ID]: { key: "k" } } })),
  ).toEqual({ text: "", attachmentKeys: { [ID]: { key: "k" } } });
  expect(() =>
    decodeMessageBody(
      JSON.stringify({ text: "", attachment_keys: { [ID]: { key: "k", name: 5 } } }),
    ),
  ).toThrow(/name that is not text/);
});

it("refuses at the tap a name past its bound", () => {
  const name = "a".repeat(ATTACHMENT_NAME_MAX_JSON_BYTES - 2);
  expect(() =>
    requireSendableBody({ text: "", attachmentKeys: { [ID]: { key: "ab".repeat(32), name } } }),
  ).not.toThrow();
  expect(() =>
    requireSendableBody({
      text: "",
      attachmentKeys: { [ID]: { key: "ab".repeat(32), name: name + "a" } },
    }),
  ).toThrow(/over_bound: attachment_name/);
});

it("sends no name in the descriptor the server stores", () => {
  // MUTATION: the descriptor keeps `file_name` or `metadata.filename`.
  expect(
    wireDescriptorOf({
      attachment_id: ID,
      file_name: "passport.pdf",
      mime_type: "application/pdf",
      metadata: { filename: "passport.pdf", width: 3 },
      local_uri: "file:///x",
    }),
  ).toEqual({ attachment_id: ID, mime_type: "application/pdf", metadata: { width: 3 } });
});
