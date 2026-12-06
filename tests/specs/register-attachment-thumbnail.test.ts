/**
 * The server is told an attachment's thumbnail file. A
 * video's thumbnail is a blob of its own whose id otherwise travels only inside
 * the encrypted message, so the server could not count it in use: any
 * recipient could name it as their own attachment's and release it for every
 * member. `attachment.upload-meta` carries it.
 *
 * The job is built by `uploadMetaOp` in the transaction that
 * learns the stored file ids (the outbox's upload step); the end-to-end case lives
 * in outbox-attachment-upload.test.ts. This pins what the job says.
 */
import { uploadMetaOp } from "@/core/use-cases/attachments/uploadMeta";

const FILE = "0123456789abcdef0123456789abcdef";
const THUMB = "fedcba9876543210fedcba9876543210";

function register(thumbnailUrl?: string) {
  return uploadMetaOp({
    attachmentId: "a1",
    messageId: "m1",
    conversationId: "conv-1",
    attachmentType: "VIDEO",
    fileId: FILE,
    thumbnailFileId: thumbnailUrl,
    sealedBytes: 1089,
    parentOutboxId: "create-job",
  }).payload;
}

it("tells the server the thumbnail's file, by its stored file id", () => {
  // MUTATION: the thumbnail left out of the payload — the server cannot
  // count it in use, and a recipient releases the sender's thumbnail.
  expect(register(THUMB)).toMatchObject({ file_id: FILE, thumbnail_file_id: THUMB });
});

it("names the stored object's sealed size, never the plaintext's", () => {
  // MUTATION: size_bytes kept — the server would learn the true length.
  expect(register()).toMatchObject({ sealed_bytes: 1089 });
  expect(register()).not.toHaveProperty("size_bytes");
});

it("an attachment with no thumbnail says none", () => {
  expect(register().thumbnail_file_id).toBeUndefined();
});

it("never names a content id: a row of an older build is refused by name", () => {
  // MUTATION: an `ipfs://` spelling stripped and sent — the server registers a file no route reads.
  expect(() =>
    uploadMetaOp({
      attachmentId: "a",
      messageId: "m",
      conversationId: "c",
      attachmentType: "IMAGE",
      sealedBytes: 1089,
      parentOutboxId: "p",
      fileId: "ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ",
    }),
  ).toThrow(/names no stored file/);
});
