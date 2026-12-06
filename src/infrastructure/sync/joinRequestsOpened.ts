/**
 * What an admin's device does when a join request opens on it (`JOIN_REQUEST_OPENED`).
 *
 * The apply said the request was open as ITS transaction saw it; the event is dispatched after the
 * commit, and a catch-up page can create and close the same request in one transaction. So each
 * request is judged again here on what is COMMITTED (`OPEN_JOIN_REQUEST_SQL`, read on the write
 * connection) and only an open one counts. Then, for each request not handled before — by its
 * key: the group, the requester and the ask (the row's seq) —
 *   - the requester's roster is read ahead of its card, and its mail that waited for a relation
 *     is judged again (`readAhead`, `SenderTrustRefresher.relationArrived`);
 *   - the want this account sent it under an earlier relation stops holding the next one back,
 *     and its profile is read in full (`administered`, `requestsNowAdministered`), ONE call for
 *     every request of the page.
 * A request replayed (a page read again, a snapshot then its event) is handled once; a new ask is
 * a new row seq, the server's own rate on asking bounds it, and nothing a requester does with one
 * request can make this device reset its wants more often than it asks.
 */
import { OPEN_JOIN_REQUEST_SQL } from "@/data/repositories/ParticipantRoomRepositories";
import type { LocalDb } from "@/infrastructure/db";

/** How many handled request keys are remembered (the oldest forgotten first). */
export const OPENED_REQUESTS_REMEMBERED = 512;

export interface JoinRequestsOpenedDeps {
  selfUserId: string | null;
  /** The write connection's read: what is committed now. */
  db: Pick<LocalDb, "getFresh">;
  readAhead: (userId: string) => void;
  administered: (userIds: readonly string[]) => void;
  run: (label: string, work: () => Promise<void>, onFailure: (err: unknown) => void) => void;
  onFailure: (err: unknown) => void;
}

export class JoinRequestsOpened {
  private readonly waiting = new Map<string, { conversationId: string; userId: string }>();
  private scheduled = false;
  private readonly handled = new Set<string>();

  constructor(private readonly deps: JoinRequestsOpenedDeps) {}

  /** One `JOIN_REQUEST_OPENED` payload. Everything said in the same dispatch is judged together. */
  opened(payload: unknown): void {
    const p = payload as { conversationId?: unknown; userId?: unknown } | undefined;
    const conversationId = p?.conversationId;
    const userId = p?.userId;
    if (typeof conversationId !== "string" || typeof userId !== "string") return;
    if (userId === this.deps.selfUserId) return;
    this.waiting.set(`${conversationId}\n${userId}`, { conversationId, userId });
    if (this.scheduled) return;
    this.scheduled = true;
    this.deps.run(
      "join_requests.opened",
      async () => {
        // Every handler of the same dispatch runs before this resumes: the page is one batch.
        await Promise.resolve();
        this.scheduled = false;
        const batch = [...this.waiting.values()];
        this.waiting.clear();
        await this.judge(batch);
      },
      err => {
        this.scheduled = false;
        this.deps.onFailure(err);
      },
    );
  }

  private async judge(batch: ReadonlyArray<{ conversationId: string; userId: string }>) {
    const administered: string[] = [];
    for (const { conversationId, userId } of batch) {
      // MUTATION: not judged again — a request created and closed in one page is read ahead.
      const row = await this.deps.db.getFresh<{ server_seq: number | null }>(
        `SELECT server_seq FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}`,
        [conversationId, userId],
      );
      if (!row) continue;
      const key = `${conversationId}\n${userId}\n${row.server_seq ?? "?"}`;
      // MUTATION: every event handled — a replayed request resets the wants again.
      if (this.handled.has(key)) continue;
      this.remember(key);
      this.deps.readAhead(userId);
      administered.push(userId);
    }
    // MUTATION: one call per request — a page of requests is a transaction per requester.
    if (administered.length > 0) this.deps.administered(administered);
  }

  private remember(key: string): void {
    this.handled.add(key);
    while (this.handled.size > OPENED_REQUESTS_REMEMBERED) {
      const oldest = this.handled.values().next().value;
      if (oldest === undefined) break;
      this.handled.delete(oldest);
    }
  }
}
