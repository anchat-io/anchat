/**
 * A video's thumbnail is claimed as an object of its own: its own reservation and its own
 * claim, under a claim id nothing on the server can tie to the file's attachment id.
 * Otherwise `file_claims` would say "this object is a video, that one its frame" (the kind
 * the sealed body keeps from the server).
 *
 *   claim id = uuid_v4_shape( HMAC-SHA-256(key = thumbnail key (32), msg = canonicalBytes(["anchat-thumbnail-claim-v1"]))[0..16] )
 *
 * The thumbnail key travels inside the sealed message, so every device of the uploader that
 * holds the message derives the same id (a re-run upload reserves and claims the same one), and
 * the server, which never holds the key, cannot. The id has the shape of the random UUIDs file
 * claims use (version 4, RFC 4122 variant), so its shape says nothing either. A device that
 * releases it names the thumbnail by its content id (`attachment.release {cids}`), which every
 * device holding the message has.
 */
import { hmacSha256 } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { canonicalBytes } from "./canonical";

/** The message's one frame. Protocol, not configuration. */
export const LABEL_THUMBNAIL_CLAIM = "anchat-thumbnail-claim-v1";
const THUMBNAIL_KEY_HEX = /^[0-9a-fA-F]{64}$/;

/**
 * The claim id of the thumbnail sealed under the key `thumbnailKeyHex` (32 bytes as hex, what
 * `directCrypto.openAttachmentKey` answers); any other text is refused by name.
 */
export function thumbnailClaimIdOf(thumbnailKeyHex: string): string {
  if (!THUMBNAIL_KEY_HEX.test(thumbnailKeyHex)) {
    throw new Error("thumbnail claim: the key must be 32 bytes as hex");
  }
  const thumbnailKey = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    thumbnailKey[i] = parseInt(thumbnailKeyHex.slice(i * 2, i * 2 + 2), 16);
  }
  const b = hmacSha256(thumbnailKey, canonicalBytes([LABEL_THUMBNAIL_CLAIM])).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = toHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
