/**
 * Ask senders for the messages this device cannot open and they can repair.
 *
 * A version is asked for once, and only when nothing that could still open it
 * by itself is left to run. For the permanent refusals (`atOnce`) there is
 * nothing; for the rest, each of these has finished AFTER the version was
 * first recorded shut:
 *
 *   - every subscribed topic caught up, and the owed queue drained to its end;
 *   - the sender's roster checked (this account's own, for a sibling device);
 *   - direct: the reopen pass for that sender;
 *   - group: the conversation's key pull, and the reopen after it.
 *
 * Asking sooner would race what is on its way — a handshake not taken in yet,
 * a key a moment behind its message — and the sender would repair what was
 * never broken.
 *
 * Only where presence goes, unless the user acted: a request tells the sender
 * this device is running. `userAction` names the
 * conversation the user opened; everything else needs presence shared. A
 * block either way stands even then: a user's action lifts the presence rule,
 * never a block.
 */

import type { Tx } from "@/infrastructure/db";
import type { RetryClass, RetryItem } from "@/data/crypto/v2/retryRequest";
import type {
  BarrierFact,
  MessageRetryRepository,
  RetryBarrierRepository,
  RetryCandidate,
} from "@/data/repositories/MessageRetryRepository";
import {
  RETRY_HOLD_MS,
  RETRY_UNANSWERED_AFTER_MS,
  SELF,
} from "@/data/repositories/MessageRetryRepository";
import type { Placed } from "@/infrastructure/sync/retryRequests";
import { retryClassOf } from "./retryClass";

/** Mirrors `oh.RetryWindowMs`: the server answers "expired" past it. */
const RETRY_WINDOW_MS = 48 * 60 * 60 * 1000;

export interface EvaluateRetriesInput {
  nowIso: string;
  /** The conversation the user opened, or null for an evaluation of everything. */
  userAction: { conversationId: string } | null;
}

interface EvaluateRetriesDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  selfUserId: string;
  retries: Pick<
    MessageRetryRepository,
    "candidates" | "notAskedIn" | "markAsked" | "expireUnanswered" | "nextDeadlineMs"
  >;
  barrier: Pick<RetryBarrierRepository, "factsFor">;
  requests: {
    note(
      tx: Tx,
      v: {
        conversationId: string;
        senderUserId: string;
        retryClass: RetryClass;
        items: readonly RetryItem[];
        userActionAt: string | null;
      },
    ): Promise<Placed[]>;
  };
  /** Presence shared with this account (`presenceSharedWith`): own account included. */
  presenceShared: (senderUserId: string) => Promise<boolean>;
  /** A block either way between this account and the sender, as this device knows it. */
  blockedWith: (senderUserId: string) => Promise<boolean>;
  isConversationClosed: (tx: Tx, conversationId: string) => Promise<boolean>;
}

export interface EvaluateRetriesResult {
  asked: number;
  /** Shut versions a class applies to, still waiting on something that could open them. */
  waiting: number;
  /** Versions that would be asked for, held back because presence is not shared. */
  withoutPresence: number;
  /**
   * What the waiting versions wait on, to be started rather than waited for:
   * a sender's roster check (which reopens after it), the reopen alone when
   * the check already ran, a conversation's key pull, a catch-up of every
   * topic and of the owed queue — which otherwise run only on a connect, and
   * a device that stays connected may not have one for hours.
   */
  needs: { rosters: string[]; reopens: string[]; conversations: string[]; catchUp: boolean };
  /**
   * When an evaluation is owed by time alone — a hold passing, a request
   * falling unanswered — or null. Nothing else would bring it.
   */
  nextAtMs: number | null;
}

interface Group {
  conversationId: string;
  senderUserId: string;
  retryClass: RetryClass;
  items: RetryItem[];
  /** Asked before and held for presence: only a user action asks again. */
  needsUserAction: boolean;
}

export async function evaluateRetries(
  input: EvaluateRetriesInput,
  deps: EvaluateRetriesDeps,
): Promise<EvaluateRetriesResult> {
  const nowMs = Date.parse(input.nowIso);
  const since = new Date(nowMs - RETRY_WINDOW_MS).toISOString();
  const holdPassed = new Date(nowMs - RETRY_HOLD_MS).toISOString();
  const unansweredBefore = new Date(nowMs - RETRY_UNANSWERED_AFTER_MS).toISOString();
  await deps.db.runInTransaction(tx =>
    deps.retries.expireUnanswered(unansweredBefore, input.nowIso, tx),
  );
  const result = await evaluateCandidates(input, deps, since, holdPassed);
  // Read after this evaluation's own writes: a row it asked for counts.
  return { ...result, nextAtMs: await deps.retries.nextDeadlineMs(input.nowIso) };
}

async function evaluateCandidates(
  input: EvaluateRetriesInput,
  deps: EvaluateRetriesDeps,
  since: string,
  holdPassed: string,
): Promise<Omit<EvaluateRetriesResult, "nextAtMs">> {
  const candidates = await deps.retries.candidates(since, holdPassed);
  const classed = candidates
    .map(c => ({ c, verdict: retryClassOf(c.reason, c.detail) }))
    .filter(
      (x): x is { c: RetryCandidate; verdict: NonNullable<typeof x.verdict> } => x.verdict !== null,
    );
  const rosters = new Set<string>();
  const reopens = new Set<string>();
  const conversations = new Set<string>();
  let catchUp = false;
  const needs = () => ({
    rosters: [...rosters],
    reopens: [...reopens],
    conversations: [...conversations],
    catchUp,
  });
  if (classed.length === 0) return { asked: 0, waiting: 0, withoutPresence: 0, needs: needs() };

  const subjects = new Set<string>([SELF]);
  for (const { c } of classed) {
    subjects.add(c.sender_id);
    subjects.add(c.conversation_id);
  }
  const facts = await deps.barrier.factsFor([...subjects]);
  const after = (subject: string, fact: BarrierFact, t: string) => {
    const at = facts.get(`${subject}|${fact}`);
    return at !== undefined && at > t;
  };

  const groups = new Map<string, Group>();
  let waiting = 0;
  for (const { c, verdict } of classed) {
    const t = c.first_recorded_at;
    const group = verdict.retryClass === "group";
    const checked = after(c.sender_id, "roster-checked", t);
    const reopened = group || after(c.sender_id, "reopened", t);
    const keys = !group || after(c.conversation_id, "keys-pulled", t);
    const caughtUp = after(SELF, "synced", t) && after(SELF, "mailbox-drained", t);
    if (!verdict.atOnce && !(checked && reopened && keys && caughtUp)) {
      waiting++;
      // A roster check reopens after it; a reopen that failed after a check
      // that did not is asked for alone — never another fetch of the roster.
      if (!checked) rosters.add(c.sender_id);
      else if (!reopened) reopens.add(c.sender_id);
      if (!keys) conversations.add(c.conversation_id);
      if (!caughtUp) catchUp = true;
      continue;
    }
    const needsUserAction = c.held === "presence";
    const key = `${c.conversation_id}|${c.sender_id}|${verdict.retryClass}|${needsUserAction}`;
    const into = groups.get(key) ?? {
      conversationId: c.conversation_id,
      senderUserId: c.sender_id,
      retryClass: verdict.retryClass,
      items: [],
      needsUserAction,
    };
    into.items.push({ message_id: c.message_id, version_id: c.version_id });
    groups.set(key, into);
  }

  // Presence and blocks, per sender, asked once — before the transaction,
  // which a read of another table would only lengthen.
  const userActed = (g: Group) => input.userAction?.conversationId === g.conversationId;
  const shared = new Map<string, boolean>();
  const blocked = new Map<string, boolean>();
  for (const g of groups.values()) {
    if (g.senderUserId === deps.selfUserId || blocked.has(g.senderUserId)) continue;
    blocked.set(g.senderUserId, await deps.blockedWith(g.senderUserId));
    if (!blocked.get(g.senderUserId)) {
      shared.set(g.senderUserId, await deps.presenceShared(g.senderUserId));
    }
  }
  let withoutPresence = 0;
  const asking = [...groups.values()].filter(g => {
    if (g.senderUserId === deps.selfUserId) return true;
    const may =
      !blocked.get(g.senderUserId) &&
      (userActed(g) || (!g.needsUserAction && shared.get(g.senderUserId) === true));
    if (!may) withoutPresence += g.items.length;
    return may;
  });
  if (asking.length === 0) return { asked: 0, waiting, withoutPresence, needs: needs() };

  const asked = await deps.db.runInTransaction(async tx => {
    let n = 0;
    for (const g of asking) {
      if (await deps.isConversationClosed(tx, g.conversationId)) continue;
      const items = await deps.retries.notAskedIn(g.items, holdPassed, tx);
      if (items.length === 0) continue;
      const placed = await deps.requests.note(tx, {
        conversationId: g.conversationId,
        senderUserId: g.senderUserId,
        retryClass: g.retryClass,
        items,
        userActionAt: userActed(g) ? input.nowIso : null,
      });
      for (const p of placed) {
        await deps.retries.markAsked(
          {
            items: p.items,
            conversationId: g.conversationId,
            senderUserId: g.senderUserId,
            retryClass: g.retryClass,
            requestId: p.requestId,
          },
          input.nowIso,
          tx,
        );
        n += p.items.length;
      }
    }
    return n;
  });
  return { asked, waiting, withoutPresence, needs: needs() };
}
