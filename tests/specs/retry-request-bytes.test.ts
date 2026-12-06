/**
 * The device and the server sign and verify the same bytes for a retry request. The vector is pinned: it was written by the server's
 * `oh.RetryRequestBytes` until migration 0212 took the retry table and
 * its function off the server — a retry is a sealed deposit now, signed and
 * verified by devices alone — and it is no one's output any more, so a change
 * to these bytes is a change to the wire (tests/vectors/retry-request-bytes.json).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { retryRequestBytes, type RetryClass } from "@/data/crypto/v2/retryRequest";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const vector = JSON.parse(
  readFileSync(join(__dirname, "..", "vectors", "retry-request-bytes.json"), "utf8"),
) as {
  suite: number;
  request_id: string;
  user_id: string;
  device_id: string;
  conversation_id: string;
  sender_user_id: string;
  class: RetryClass;
  items: Array<{ message_id: string; version_id: string }>;
  requested_at: string;
  hex: string;
};

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("retry request bytes", () => {
  it("are the server's, byte for byte", () => {
    // MUTATION: a field reordered, the items unsorted or flattened unframed —
    // every request this device signs is refused as signature_invalid.
    expect(
      hex(
        retryRequestBytes({
          suite: vector.suite,
          requestId: vector.request_id,
          userId: vector.user_id,
          deviceId: vector.device_id,
          conversationId: vector.conversation_id,
          senderUserId: vector.sender_user_id,
          retryClass: vector.class,
          items: vector.items,
          requestedAt: vector.requested_at,
        }),
      ),
    ).toBe(vector.hex);
  });

  it("do not reorder the caller's items", () => {
    const items = [...vector.items];
    retryRequestBytes({
      suite: CURRENT_SUITE.id,
      requestId: "r",
      userId: "u",
      deviceId: "d",
      conversationId: "c",
      senderUserId: "s",
      retryClass: "session",
      items,
      requestedAt: "t",
    });
    expect(items).toEqual(vector.items);
  });
});
