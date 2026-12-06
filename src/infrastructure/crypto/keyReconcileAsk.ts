/**
 * A row the chat cannot open for want of its key asks for the key reconcile ONCE per
 * (conversation, key), and asks again only after a fact that may change the answer.
 *
 * The read path asked on every render of an awaiting row, held back only by a 5 s floor per
 * conversation: a timer, not a fact. A member whose key nobody could hand over (a key the
 * vanished account minted, its share hiding the want from every holder) watched its phone run
 * the reconcile, ask the server and publish a want every 5 s for as long as the chat was open.
 *
 * What may change the answer, and so releases the asks:
 *
 * - a key of that conversation was collected (`ARCHIVE_KEYS_COLLECTED`), or a sender key of it
 *   landed: what is still awaiting there waits on another key now, and may ask for it;
 * - the socket connected again: a wake or a delivery may have been missed while it was down;
 * - an `archive_wants` wake ran the wants-pending pass: a holder answered, or will;
 * - the app came back to the front: the server wakes holders again only on a new ask of a want
 *   still standing, and an open chat no longer asks on its own;
 * - the reconcile FAILED: asked again, but only through the floored door (`failed`).
 *
 * The other callers of the reconcile (a chat opened, a want or a delivery heard, the boot and
 * reconnect pass, the retry evaluator) are facts already and keep their own paths. A key this
 * device sees for the first time is asked at once (`ask` answers on the first call).
 */

import { archiveKeyIdOf } from "@/data/crypto/v2/archiveEnvelope";
import { isGroupV2Payload } from "@/data/crypto/v2/groupEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";

/**
 * The key a stored row waits for, named so two rows waiting for the same key are one ask: an
 * archive row's key id, a sender-key row's sender device and epoch. Null when the row names none
 * it could be handed (a payload this reader cannot parse): asking cannot open it.
 */
export function awaitedKeyOf(encryptedContent: string): string | null {
  const archiveKey = archiveKeyIdOf(encryptedContent);
  if (archiveKey) return `archive:${toBase64(archiveKey)}`;
  if (!isGroupV2Payload(encryptedContent)) return null;
  // The fields that name the sender key, read without the suite: a row this build cannot read
  // still waits for a key of its own, and naming it must not depend on reading it. Read off the
  // render path's decode, so no shape of payload throws here: anything unnamed is null.
  const raw = parsedObject(encryptedContent);
  if (!raw) return null;
  const { sender_user_id: user, sender_device_id: device, epoch } = raw;
  if (typeof user !== "string" || user === "") return null;
  if (typeof device !== "string" || device === "") return null;
  if (!Number.isInteger(epoch)) return null;
  return `sender:${user}:${device}:${epoch as number}`;
}

/** The JSON object a stored payload is, or null when it is not one (malformed or not an object). */
function parsedObject(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export interface KeyReconcileAsker {
  /** A row of `conversationId` waits for `key`: the reconcile is requested unless already asked. */
  ask(conversationId: string, key: string): void;
  /** A key of the conversation arrived: its other awaiting rows may ask again. */
  collected(conversationId: string): void;
  /**
   * The conversation's reconcile FAILED (a rate limit, a server error, a timeout, a storage
   * refusal; never "closed meanwhile"): its asks are released, and the next one goes through the
   * floored door (`retry`), so a failure that persists is asked at most once a floor, never at
   * render speed.
   */
  failed(conversationId: string): void;
  /**
   * The socket connected again, the app came back to the front, or a wants wake ran: every
   * awaiting row may ask again, on the immediate door.
   */
  releaseAll(): void;
}

/**
 * `request`: the immediate reconcile (a key this device sees for the first time, or asked again
 * after a fact). `retry`: the floored one, after a failure; true when it queued the reconcile,
 * false when the floor held it back (the row then asks again at its next render).
 */
export function keyReconcileAsker(
  request: (conversationId: string) => void,
  retry: (conversationId: string) => boolean,
): KeyReconcileAsker {
  const asked = new Map<string, Set<string>>();
  /** Conversations whose last reconcile failed: asked again on the floored door only. */
  const failing = new Set<string>();
  const mark = (conversationId: string, key: string): void => {
    let keys = asked.get(conversationId);
    if (!keys) {
      keys = new Set();
      asked.set(conversationId, keys);
    }
    keys.add(key);
  };
  return {
    ask(conversationId, key) {
      // MUTATION: asked again on every call (or behind a time floor) — a render loop over an
      //   awaiting row runs the reconcile, and publishes a want, for as long as the chat is open.
      if (asked.get(conversationId)?.has(key)) return;
      if (failing.has(conversationId)) {
        // MUTATION: the immediate door after a failure — a reconcile that keeps failing runs at
        //   render speed. Marked only once queued: a held-back ask is not spent.
        if (!retry(conversationId)) return;
        failing.delete(conversationId);
        mark(conversationId, key);
        return;
      }
      mark(conversationId, key);
      request(conversationId);
    },
    collected(conversationId) {
      // MUTATION: not released — a row still waiting on another key of the conversation never
      //   asks for it.
      asked.delete(conversationId);
      failing.delete(conversationId);
    },
    failed(conversationId) {
      // MUTATION: not released — a reconcile that failed once spends the ask for good, and the
      //   rows stay shut until the chat is reopened or the socket reconnects.
      asked.delete(conversationId);
      failing.add(conversationId);
    },
    releaseAll() {
      asked.clear();
      failing.clear();
    },
  };
}
