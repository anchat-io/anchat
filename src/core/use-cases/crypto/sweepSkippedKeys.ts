/**
 * Deleting the skipped message keys that outlived `SKIP_TTL`, on every session and
 * chain this device holds (threat T4).
 *
 * THE BOUND, AND WHAT BROKE IT. Messages arrive out of order, so a receiver keeps the
 * keys of the messages its chain walked past (`skippedKeys.ts`), and each is an
 * UNUSED key on disk: the one hole in forward secrecy the Double Ratchet names for
 * itself. The ratchet bounds it by count AND by age, `SKIP_TTL` (30 days, the oldest message
 * that can still exist). But the age bound was applied only when its session was next
 * OPENED. A session nobody opens again — a contact who went quiet, a retained
 * session, a retired chain — kept its expired keys for ever, and the bound held only
 * for the conversations that stayed busy.
 *
 * THIS IS THE PASS THAT REACHES THE REST. Every pairwise `ratchet_sessions` row and
 * every peer `sender_keys` row is looked at, and the keys older than `SKIP_TTL` are
 * removed from it; the row is sealed again WITHOUT them and nothing else about it
 * moves (its state, its `send_highwater` and its `updated_at` are as they stood: a
 * retained session's own idle bound reads that stamp, and a sweep must not make a
 * session look used).
 *
 *   - AGE IS JUDGED ON THE SERVER'S CLOCK, as the purge of a retired signed prekey
 *     and of a retired peer epoch are (`prunePeerEpochs`), and only on a
 *     measurement taken within the day: a phone clock a month fast would delete a
 *     key that a message still on its way needs. With no fresh server time the pass
 *     is deferred, not guessed.
 *   - THE SESSIONS FROM ONE LISTING. Their sealed states are listed in one statement on
 *     the read connection and judged there; only a session holding a key past the bound
 *     is read again fresh and written. A pass where nothing expired costs the write
 *     connection nothing for the sessions (it used to read every session fresh, one turn
 *     each, at every full sync and every drain).
 *   - ONE TRANSACTION PER ROW, AGAINST THE VERSION IT WAS READ AT. A row that a send
 *     or a receive stepped between the read and the write is NOT touched (`raced`):
 *     the decision was made on state that is no longer there, and the next pass looks
 *     again. A row that vanished (a purge, a replaced session) is `gone`; nothing is
 *     made for it.
 *   - NO TIMER. It is tried when the facts a deletion of keys waits for move — a full
 *     sync or an owed drain finishing, the moments `prunePeerEpochs` runs — one pass
 *     at a time (CompositionRoot).
 */

import type { Tx } from "@/infrastructure/db";
import type { RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import type { SenderKeyStore } from "@/data/crypto/v2/senderKeyStore";
import type { SkippedSweepVerdict } from "@/data/crypto/v2/skippedKeys";

/** A server time older than this does not decide the deletion of a key (as `prunePeerEpochs`). */
const FRESH_SERVER_TIME_MS = 24 * 60 * 60 * 1000;

export interface SweepSkippedKeysDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  sessions: Pick<RatchetSessionStore, "sweepAllExpiredSkipped">;
  senderKeys: Pick<SenderKeyStore, "listPeerChainKeys" | "sweepExpiredSkipped">;
  clock: { nowMs(): number; measuredWithin(maxAgeMs: number): boolean };
  /** This account and device; null before the device is provisioned. */
  self: () => Promise<{ userId: string; deviceId: string } | null>;
}

/** How the rows of one kind came out. */
export interface SweepCounts {
  examined: number;
  /** Rows rewritten without their expired keys. */
  swept: number;
  /** The keys those rows lost. */
  keys: number;
  raced: number;
  gone: number;
  unreadable: number;
}

export type SweepSkippedKeysOutcome =
  | { kind: "not-provisioned" }
  | { kind: "deferred"; why: "no-fresh-server-time" }
  | {
      kind: "swept";
      sessions: SweepCounts;
      /** Sessions read again fresh because the listing showed a key past the bound. */
      sessionsReread: number;
      chains: SweepCounts;
    };

function counter(): SweepCounts {
  return { examined: 0, swept: 0, keys: 0, raced: 0, gone: 0, unreadable: 0 };
}

function count(into: SweepCounts, verdict: SkippedSweepVerdict): void {
  into.examined += 1;
  if (verdict.kind === "swept") {
    into.swept += 1;
    into.keys += verdict.dropped;
  } else if (verdict.kind === "raced") into.raced += 1;
  else if (verdict.kind === "gone") into.gone += 1;
  else if (verdict.kind === "unreadable") into.unreadable += 1;
}

export async function sweepSkippedKeys(
  deps: SweepSkippedKeysDeps,
): Promise<SweepSkippedKeysOutcome> {
  const self = await deps.self();
  if (!self) return { kind: "not-provisioned" };
  if (!deps.clock.measuredWithin(FRESH_SERVER_TIME_MS)) {
    return { kind: "deferred", why: "no-fresh-server-time" };
  }
  const nowMs = deps.clock.nowMs();

  const sessions = counter();
  const listed = await deps.sessions.sweepAllExpiredSkipped(nowMs, deps.db);
  for (const verdict of listed.verdicts) count(sessions, verdict);
  const chains = counter();
  for (const key of await deps.senderKeys.listPeerChainKeys(self)) {
    count(chains, await deps.senderKeys.sweepExpiredSkipped(key, nowMs, deps.db));
  }
  return { kind: "swept", sessions, sessionsReread: listed.reread, chains };
}
