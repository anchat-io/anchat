/**
 * Did the vanish land on the server? — asked before this device erases itself.
 *
 * The ordinary answer is the outbox row: `account.vanish` marked SYNCED. But the
 * vanish deletes the account's wallets in its own commit, and every call
 * resolves its caller through its wallet. So if the commit lands and its
 * ANSWER is lost (a dropped socket, a timeout), the outbox's retry is refused —
 * `ACCOUNT_NOT_FOUND` from the router, never reaching the function's
 * idempotency check — and the row can never be marked synced. The account is
 * gone, and this device would say "nothing was erased": on the duress path it
 * would drop back to the lock screen and keep its history.
 *
 * The other answer is proof: the signed vanish statement, verified from this
 * device's own roster (`confirmAccountVanished`). A verified vanish of this
 * account means the account is gone, whichever device's vanish it was, and
 * this device must erase itself. Asked when the retry was refused for a
 * missing account, and once more before giving up. Never on the refusal alone.
 */

type VanishConfirmation = "synced" | "proven" | "unconfirmed";

/**
 * How long to wait for the vanish to confirm, from the fact that holds it back.
 *
 * The `account.vanish` row is NOT sent until its deadline parents (the contacts'
 * `account.vanishing` notices and the private groups' departures) have settled,
 * or until its `parent_deadline_at` (`VANISH_TELLS_CONTACTS_MS` after the queue)
 * passes. A notice with nothing to do but wait for a door no longer holds it
 * (`AWAITS_DEADLINE_PARENTS`); one slow for any other reason
 * (being sealed or sent over a poor connection) holds it to that deadline. The confirm window
 * used to be a flat 60 s against a row the outbox may not send for 120 s, so a
 * single undeliverable notice made the device give up on a vanish that had not
 * even been allowed out yet ("Vanish didn't confirm on the
 * server"). The window is now the hold plus the time the send itself is given.
 * Telling contacts is best effort: it may delay the erase to its bound, never fail it.
 */
export function vanishConfirmWindowMs(
  heldUntil: string | null | undefined,
  sendWindowMs: number,
  nowMs: number,
): number {
  const until = heldUntil ? Date.parse(heldUntil) : NaN;
  if (heldUntil && !Number.isFinite(until)) {
    throw new Error(`vanishConfirmWindowMs: unreadable parent deadline ${heldUntil}`);
  }
  const held = Number.isFinite(until) ? Math.max(0, until - nowMs) : 0;
  return held + sendWindowMs;
}

interface VanishConfirmDeps {
  /** One outbox pass; its failure is the row's to report, not this loop's. */
  flush: () => Promise<void>;
  /** The `account.vanish` row as it stands now. */
  row: () => Promise<{ status: string; failed_reason: string | null } | null>;
  /** True only on a vanish statement verified from this device's own roster. */
  proven: () => Promise<boolean>;
  deadlineMs: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export async function confirmVanishLanded(deps: VanishConfirmDeps): Promise<VanishConfirmation> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const pollMs = deps.pollMs ?? 2_000;
  const deadline = now() + deps.deadlineMs;
  let askedProof = false;

  while (now() < deadline) {
    await deps.flush();
    const row = await deps.row();
    if (row?.status === "SYNCED") return "synced";
    // Failed for good: waiting out the deadline changes nothing. Straight to
    // the last word below.
    if (row?.status === "FAILED") break;
    // Refused for a missing account: the vanish may be the reason. Asked on
    // the first such refusal, and once more at the end — not on every poll.
    if (row?.failed_reason === "ACCOUNT_NOT_FOUND" && !askedProof) {
      askedProof = true;
      if (await deps.proven()) return "proven";
    }
    await sleep(pollMs);
  }
  // The last word before "nothing was erased": a lost answer can also look
  // like an ordinary timeout or an expired session (the HTTP path says
  // AUTH_REQUIRED), and a vanish that landed must not be left unerased.
  return (await deps.proven()) ? "proven" : "unconfirmed";
}
