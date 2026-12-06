/**
 * markRequestsSeen — the user has looked at the received requests.
 *
 * Called when the Requests page is opened and when the Chats row is closed. The
 * account's seen set is REPLACED by exactly the keys of the received requests
 * listed now, in one local transaction, and `conversations_changed` (the topic
 * `useMessageRequests` listens on) fires after the commit so the plus button's
 * badge and the row redraw from the new set. Local only: nothing is queued for
 * the server (the row's CLOSE follows the account, `dismissRequestsRow`).
 */

import type { LocalDb } from "@/infrastructure/db";
import type { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import {
  REQUESTS_CLOSED_MAX,
  canonicalJson,
  type RequestsClosedBody,
} from "@/data/crypto/v2/accountRecord";

interface MarkRequestsSeenInput {
  userId: string;
  /** The keys of the received requests listed right now (`@/shared/requestKeys`). */
  receivedKeys: readonly string[];
}

interface MarkRequestsSeenDeps {
  db: Pick<LocalDb, "runInTransaction">;
  requestsSeenRepo: Pick<RequestsSeenRepository, "replaceSet">;
  now?: () => Date;
}

/**
 * dismissRequestsRow — the user closed the Requests row on Chats (on every
 * device of the account). The account's
 * `requests-closed` record becomes exactly the received requests listed now, in one transaction:
 * `records.put` writes the cache, lays `requests_dismissed` (its projection, which emits
 * `conversations_changed`) and queues `account-record.put`. The row stays hidden, on every device,
 * until a received request outside the set arrives. It does not touch the seen set (local, the
 * badge is cleared by the page). A close that changes nothing writes and queues nothing. Past
 * `REQUESTS_CLOSED_MAX` requests it refuses by name (`RequestsClosedFullError`), never truncates:
 * a key dropped would leave the row drawn for a request the user closed it over. Returns whether
 * it wrote.
 */
export const REQUESTS_CLOSED_RECORD_KEY = "self";

export class RequestsClosedFullError extends Error {
  readonly code = "REQUESTS_CLOSED_FULL";
  constructor(readonly keys: number) {
    super(`requests_closed_full: ${keys} requests, past ${REQUESTS_CLOSED_MAX}`);
    this.name = "RequestsClosedFullError";
  }
}

export async function dismissRequestsRow(
  input: { receivedKeys: readonly string[] },
  deps: {
    db: Pick<LocalDb, "runInTransaction">;
    records: Pick<AccountRecords, "read" | "put">;
  },
): Promise<boolean> {
  const closed = [...new Set(input.receivedKeys)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  if (closed.length > REQUESTS_CLOSED_MAX) throw new RequestsClosedFullError(closed.length);
  const next: RequestsClosedBody = { closed };
  return deps.db.runInTransaction(async tx => {
    const held = (await deps.records.read(
      "requests-closed",
      REQUESTS_CLOSED_RECORD_KEY,
      tx,
    )) as RequestsClosedBody | null;
    if (held ? canonicalJson(held) === canonicalJson(next) : closed.length === 0) return false;
    await deps.records.put("requests-closed", REQUESTS_CLOSED_RECORD_KEY, next, tx);
    return true;
  });
}

export async function markRequestsSeen(
  input: MarkRequestsSeenInput,
  deps: MarkRequestsSeenDeps,
): Promise<void> {
  const seenAt = (deps.now?.() ?? new Date()).toISOString();
  await deps.db.runInTransaction(async tx => {
    await deps.requestsSeenRepo.replaceSet(input.userId, input.receivedKeys, seenAt, tx);
    tx.emit("conversations_changed");
  });
}
