/**
 * An account that has ENDED on this device: one latch per account, set the
 * moment the account is known to be gone, before anything is torn down.
 *
 * - The vanishing device: the commit that marks its `account.vanish` row SYNCED (the server's
 *   ack; the row is sent only after its notices settled or their deadline gave them up, so the
 *   vanish flow's own order holds), or the vanish proven from its own roster when the ack was lost.
 * - Another device of the account: the moment its check verifies the signed vanish
 *   (`makeAccountVanishCheck`), BEFORE the verified vanish is recorded and its erase scheduled.
 *
 * From then on every request for that account fails at the RPC client as `AccountEndedError`
 * (`AccountEndedGate`, `authRpcInvoke`) — a named fact, never a server refusal to log — and the
 * account's WRITERS stop (the composition root's listener: the outbox flusher, the sync engine,
 * the delivery plane's sockets and pull) — the lifetime is not closed there: the
 * standing's publication and the erase still run as its jobs. The latch owns the erase hand-off
 * (`installAccountEndedErase`, `deviceStopEraser.ts`): when no vanish flow is waiting on it (a
 * sibling, a vanish acked after its confirm window), it starts the silent erase of the account.
 *
 * Logging by TYPE, never by text: `logger.error` writes an `AccountEndedError` at INFO;
 * `logStepFailure` names it a state (`step.not_acting`, `account_ended`); the vanish check and
 * the outbox say it at INFO by name. A latch is never cleared: an ended account does not come
 * back under the same id.
 */

export type AccountEndedReason = "vanished" | "vanish-verified";

export class AccountEndedError extends Error {
  readonly code = "ACCOUNT_ENDED" as const;
  constructor(
    readonly userId: string,
    readonly reason: AccountEndedReason,
    readonly op: string | null = null,
  ) {
    super(`ACCOUNT_ENDED: this account has ended on this device (${reason})${op ? `: ${op}` : ""}`);
    this.name = "AccountEndedError";
  }
}

const ended = new Map<string, AccountEndedReason>();
const listeners = new Set<(userId: string, reason: AccountEndedReason) => void>();

/** Latch `userId` as ended. True the first time; listeners are told synchronously, once. */
export function markAccountEnded(userId: string, reason: AccountEndedReason): boolean {
  if (!userId || ended.has(userId)) return false;
  ended.set(userId, reason);
  for (const l of [...listeners]) l(userId, reason);
  return true;
}

export function accountEndedReason(userId: string | null | undefined): AccountEndedReason | null {
  return userId ? (ended.get(userId) ?? null) : null;
}

/** Throws `AccountEndedError` when `userId` has ended. */
export function assertAccountNotEnded(userId: string | null | undefined, op: string | null): void {
  const reason = accountEndedReason(userId);
  if (reason) throw new AccountEndedError(userId as string, reason, op);
}

export function onAccountEnded(
  listener: (userId: string, reason: AccountEndedReason) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isAccountEndedError(err: unknown): err is AccountEndedError {
  return err instanceof AccountEndedError;
}

/** Tests only: forget every latch. */
export function __resetAccountEndedForTests(): void {
  ended.clear();
  listeners.clear();
}
