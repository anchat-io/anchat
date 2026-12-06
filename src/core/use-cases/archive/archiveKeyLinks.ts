/**
 * ARCHIVE KEY LINKS: which pairs of keys a device links, the outbox row that
 * files them, and the read of what stands on the server.
 *
 * A public group's archive key is replaced when a member is removed. Every member
 * may read the whole past, but a newcomer is handed the newest key only. A member
 * that holds a newer key and an older one therefore leaves the older key on the
 * server sealed under the newer (`archiveKeyLink.ts`), and whoever holds the
 * newest key walks back to every key before it with nobody's phone running.
 *
 * THE ONE RULE THAT MATTERS: A LINK NEVER POINTS FORWARD ACROSS A REMOVAL. A
 * removed member holds the keys from before it left and none after. A newer key
 * sealed under an older one is every later message handed to it. So across two
 * different membership states only the newer state's key seals the older state's
 * key, and "newer" is read from the verified membership chain, never from a clock
 * or from the order keys arrived in.
 *
 * Nothing here opens, seals or stores a key: the adapter does that with the keys it
 * holds. What is here is pure, or one transaction, or one paged read.
 */
import type { ArchiveKeyRow } from "@/data/repositories/ArchiveKeyRepository";
import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput, OutboxRow, RpcClient } from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";

/** The write: this device's links for one conversation. Also the outbox row's op. */
export const ARCHIVE_KEY_LINK_OP = "archivekey.link";
/** The read: the links sealed under the keys named. */
export const ARCHIVE_KEY_LINKS_OP = "archivekey.links";

/** The most links one write carries (the server's bound). */
export const ARCHIVE_KEY_LINK_WRITE_BATCH = 8;
/** The most key ids one read names (the server's bound). */
export const ARCHIVE_KEY_LINKS_READ_BATCH = 50;
/**
 * The most pages one read follows. The server says when there is more; a server
 * that always says so must not hold a device in the loop.
 */
export const ARCHIVE_KEY_LINKS_MAX_PAGES = 20;
/**
 * The most keys one walk stores. A group changes key once per removal, so a real
 * history is far below it; past it the walk stops and what is still missing is
 * asked of the members' devices, as before links existed.
 */
export const ARCHIVE_KEY_WALK_MAX_KEYS = 256;
/**
 * How long a walk that reached everything it could, and still left a key wanted,
 * is not repeated while this device holds the same keys: only a link somebody
 * files meanwhile could change its answer.
 */
export const ARCHIVE_KEY_WALK_QUIET_MS = 10 * 60_000;

/** A pair of keys of one conversation: the older one sealed under the newer. */
export interface ArchiveKeyLinkPair {
  /** The NEWER key: the one the link is sealed under. */
  keyId: string;
  /** The older key inside. */
  prevKeyId: string;
}

/**
 * The links this device owes for a conversation, from the keys it holds.
 *
 * Only keys whose membership state this device knows AND finds in its verified
 * chain are placed: a key that arrived with no state, or with one the chain does
 * not contain, cannot be said to be newer or older than anything, so it is linked
 * from here in neither direction.
 *
 * The placed keys are ordered by the position of their state in the chain, then by
 * when this device stored them, and each is linked to the one before it:
 *
 *  - two DIFFERENT states: the later state's key seals the earlier state's key, and
 *    never the reverse;
 *  - the SAME state (two members minted at the same moment): both directions. The
 *    two keys were handed to the same members, so neither protects anything from a
 *    holder of the other, and a reader holding either reaches both.
 *
 * `chainHashes` in chain order, oldest first.
 */
export function archiveKeyLinkPairs(
  held: ReadonlyArray<Pick<ArchiveKeyRow, "key_id" | "group_state_hash" | "created_at">>,
  chainHashes: ReadonlyArray<string>,
): ArchiveKeyLinkPair[] {
  const position = new Map(chainHashes.map((hash, at) => [hash, at]));
  const placed: { keyId: string; at: number; createdAt: string }[] = [];
  for (const row of held) {
    const at = row.group_state_hash === null ? undefined : position.get(row.group_state_hash);
    if (at === undefined) continue;
    placed.push({ keyId: row.key_id, at, createdAt: row.created_at });
  }
  placed.sort(
    (a, b) =>
      a.at - b.at ||
      (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
      (a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0),
  );
  const pairs: ArchiveKeyLinkPair[] = [];
  for (let i = 1; i < placed.length; i++) {
    const older = placed[i - 1];
    const newer = placed[i];
    pairs.push({ keyId: newer.keyId, prevKeyId: older.keyId });
    // MUTATION: pushed whatever the states — the earlier state's key seals the later
    //   state's key, and a member removed between the two walks forward to every
    //   key minted since it left.
    if (newer.at === older.at) pairs.push({ keyId: older.keyId, prevKeyId: newer.keyId });
  }
  return pairs;
}

/**
 * The links cannot be filed NOW and a later try may:
 *
 *  - `chain-unverified`: this device cannot verify the group's membership chain
 *    now, so it cannot say which key is the newer;
 *  - `not-in-chain`: the verified head does not name this account (the link that
 *    admits it is on its way, or the one that removed it has just landed);
 *  - `membership-not-on-server`: this device holds the account a member and the
 *    server does not: one of the two is behind.
 *
 * The outbox row backs off like any retry and is parked after its attempts.
 */
export class ArchiveKeyLinkWaitingError extends Error {
  constructor(readonly why: "chain-unverified" | "not-in-chain" | "membership-not-on-server") {
    super(`archive-key-link-waiting: ${why}`);
    this.name = "ArchiveKeyLinkWaitingError";
  }
}

/**
 * Queue one row that files a conversation's links, in the caller's transaction:
 * with the send that minted a key, or after keys were collected.
 *
 * The row names the conversation and nothing else. Which pairs are owed, what
 * already stands on the server and the sealing are all decided when it is SENT,
 * from the keys held then: a key taken back since files nothing, and a retry
 * converges on the latest state.
 *
 * NOT A CHILD OF THE MESSAGE THAT MINTED THE KEY. One row covers a conversation,
 * so a row queued for a mint also carries the links owed for keys collected while
 * it waits; closed with a refused message, those would be lost though their keys
 * stay held. Sent before its message it does no harm: the new key is one only
 * this device holds until the message's own hand-over goes.
 *
 * Returns whether a row was added: none when fewer than two keys with a known
 * state are held (there is no pair to link), or when a row for the conversation is
 * already waiting (one in flight has read its state and does not cover what moved
 * since).
 */
export async function queueArchiveKeyLink(
  tx: Tx,
  conversationId: string,
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> },
): Promise<boolean> {
  const placed = await tx.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM archive_keys
      WHERE conversation_id = ? AND group_state_hash IS NOT NULL`,
    [conversationId],
  );
  if ((placed?.n ?? 0) < 2) return false;
  const waiting = await tx.get<{ queued: number }>(
    `SELECT EXISTS (SELECT 1 FROM outbox
                     WHERE op = ? AND status = 'PENDING'
                       AND json_extract(payload, '$.conversation_id') = ?) AS queued`,
    [ARCHIVE_KEY_LINK_OP, conversationId],
  );
  if (waiting?.queued === 1) return false;
  await outbox.enqueue(tx, {
    op: ARCHIVE_KEY_LINK_OP,
    idempotency_key: `archive-key-link:${conversationId}:${generateUUID()}`,
    // No `conversation_id` on the row itself: it rides the account's lane, so a
    // link that waits never stands in front of a message of the group.
    payload: { conversation_id: conversationId },
  });
  return true;
}

/** The conversation a queued link row names. */
export function archiveKeyLinkConversationOf(row: Pick<OutboxRow, "payload">): string {
  const payload = JSON.parse(row.payload) as { conversation_id?: unknown };
  if (typeof payload.conversation_id !== "string" || payload.conversation_id === "") {
    throw new Error("archivekey.link row names no conversation");
  }
  return payload.conversation_id;
}

/** A link as the server serves it. Nothing of it is believed before it is opened. */
export interface ServedArchiveKeyLink {
  key_id: string;
  prev_key_id: string;
  sealed: string;
}

/**
 * Every link the server holds sealed under the keys named, in the order they were
 * filed: asked in groups of `ARCHIVE_KEY_LINKS_READ_BATCH` ids, each followed page
 * by page while the server says there is more.
 *
 * Rows that are not shaped like a link are dropped here. A place that does not
 * move forward ends that group's read: the pages already served are kept.
 */
export async function readArchiveKeyLinks(
  rpc: Pick<RpcClient, "invoke">,
  conversationId: string,
  keyIds: readonly string[],
): Promise<ServedArchiveKeyLink[]> {
  const links: ServedArchiveKeyLink[] = [];
  for (let from = 0; from < keyIds.length; from += ARCHIVE_KEY_LINKS_READ_BATCH) {
    const asked = keyIds.slice(from, from + ARCHIVE_KEY_LINKS_READ_BATCH);
    let after = 0;
    for (let page = 0; page < ARCHIVE_KEY_LINKS_MAX_PAGES; page++) {
      const answer = (await rpc.invoke(ARCHIVE_KEY_LINKS_OP, {
        conversation_id: conversationId,
        key_ids: asked,
        ...(after > 0 ? { after_seq: after } : {}),
      })) as { links?: unknown; more?: unknown; next_seq?: unknown } | null;
      const served = Array.isArray(answer?.links) ? (answer.links as unknown[]) : [];
      for (const entry of served) {
        const link = entry as Partial<ServedArchiveKeyLink> | null;
        if (
          link &&
          typeof link.key_id === "string" &&
          typeof link.prev_key_id === "string" &&
          typeof link.sealed === "string"
        ) {
          links.push({ key_id: link.key_id, prev_key_id: link.prev_key_id, sealed: link.sealed });
        }
      }
      const next = answer?.next_seq;
      if (answer?.more !== true || typeof next !== "number" || !(next > after)) break;
      after = next;
    }
  }
  return links;
}
