/**
 * What a device signs when it asks a sender to send messages again. Signed by the asking device's own `I_dev`: a request is that
 * device's word, so no device of the account can ask in another's name, and
 * the server can tell a device that failed to open something from one that
 * did not.
 *
 * Mirrors `oh.RetryRequestBytes` (serverless/oramahost/messageretry.go); both
 * are held to tests/vectors/message-retry-ops.json.
 */

import { requireKnownSuite } from "./cipherSuite";
import { canonicalBytes } from "./canonical";

/**
 * v2: the suite of the asking device's credential
 * is the field after the label. The server holds that credential, so the suite
 * rides in no request field of its own.
 */
const LABEL_RETRY_REQUEST = "anchat-retry-request-v2";

/** The kinds of failure a sender can repair (`oh.RetryClasses`). */
export type RetryClass = "prekey" | "session" | "address" | "group";

/** Mirrors `oh.MaxRetryItems`. */
export const MAX_RETRY_ITEMS = 200;

export interface RetryItem {
  message_id: string;
  version_id: string;
}

const byItem = (a: RetryItem, b: RetryItem): number =>
  a.message_id !== b.message_id
    ? a.message_id < b.message_id
      ? -1
      : 1
    : a.version_id < b.version_id
      ? -1
      : a.version_id > b.version_id
        ? 1
        : 0;

/**
 * The request's own id, who asks from which device, of whom, in which
 * conversation, for which class, the items (sorted, so one set has one
 * encoding), and when.
 */
export function retryRequestBytes(f: {
  suite: number;
  requestId: string;
  userId: string;
  deviceId: string;
  conversationId: string;
  senderUserId: string;
  retryClass: RetryClass;
  items: readonly RetryItem[];
  requestedAt: string;
}): Uint8Array {
  const flat = [...f.items].sort(byItem).flatMap(i => [i.message_id, i.version_id]);
  return canonicalBytes([
    LABEL_RETRY_REQUEST,
    requireKnownSuite(f.suite, "retry request"),
    f.requestId,
    f.userId,
    f.deviceId,
    f.conversationId,
    f.senderUserId,
    f.retryClass,
    canonicalBytes(flat),
    f.requestedAt,
  ]);
}
