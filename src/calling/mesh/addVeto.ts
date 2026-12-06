/**
 * Who may be added to a group call: the veto round.
 *
 * The server's call names nobody, so it cannot judge who may be added: the
 * PARTIES' devices do, before anyone is rung.
 *
 *   1. The adder checks itself: its own tier is paid (by its certificate), and
 *      each invitee is an active contact that handed it a ring key, with no block
 *      either way it knows of. Fails: `CALL_ADD_REFUSED`, nothing sent.
 *   2. It asks every joined party (`group.veto-ask`). Each answers `ok` only if
 *      the adder is ITS OWN contact, the adder's certificate is paid and valid,
 *      and every invitee is its active contact with a door, not blocked or
 *      call-blocked either way. Any `false`, or any party silent for 4 s:
 *      `CALL_ADD_REFUSED` — one opaque name, nothing rung, nothing said of which
 *      party or why.
 *   3. An answering device BUDGETS the asks it answers: three invitee
 *      sets per call and twenty asks a day per adder, kept in `call_veto_asks`
 *      (migration 0250). Past either, the answer is `false`, said by name in the
 *      log. Without the bound, an adder could ask one party about every person it
 *      knows and learn, from the answers, whom that party blocks and with whom it
 *      holds a door.
 *
 * The invitee's own device judges again when it is rung (`MeshCalls.onRing`).
 * Stated: an unpaid adder is stopped by honest parties only.
 *
 * Logs carry counts and outcomes, never a person, a call or an ask.
 */

import { randomBytes } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { GROUP_CALL_REFUSALS } from "./groupCallWire";

/**
 * A party silent this long refuses the add. The bound is the round trip the
 * answer takes, not a guess: the ask is sealed and relayed to the peer, wakes it, is pulled
 * (`mailbox.pull` p95 2.3 s on devnet), judged, and the answer comes back the same way.
 * 4 s was shorter than that round trip: the Seeker's "yes" arrived after the Pixel had read its
 * silence as a refusal, and the add failed with "they can't be added".
 * MUTATION: back to 4 s — "an answer within two relayed pulls is not read as a refusal" fails.
 */
export const VETO_ANSWER_TIMEOUT_MS = 12_000;
/** The invitee sets one answering device judges per call. */
export const VETO_SETS_PER_CALL = 3;
/** The asks one answering device judges per adder in a day. */
export const VETO_ASKS_PER_ADDER_PER_DAY = 20;
const DAY_MS = 24 * 3600 * 1000;

/** The add was refused: by this device's own check, a party's veto, or a party that did not answer. */
export class CallAddRefusedError extends Error {
  readonly code = GROUP_CALL_REFUSALS.addRefused;
  constructor() {
    super(`${GROUP_CALL_REFUSALS.addRefused}: they can't be added to this call`);
    this.name = "CallAddRefusedError";
  }
}

/**
 * This account's own tier, by its certificate, is Free: adding needs Premium or VIP.
 * Said as itself (it is the user's own fact, nothing of anyone else's), not as the
 * opaque refusal.
 */
export class AddNeedsPaidTierError extends Error {
  readonly code = "TIER_GATE";
  constructor() {
    super("TIER_GATE: adding people to a call needs Premium or VIP");
    this.name = "AddNeedsPaidTierError";
  }
}

/** What this device knows of a person, for an add: the facts the round is judged on. */
export interface AddJudge {
  /** An `active` contact of this account, holding a door from them. */
  isActiveContact(userId: string): Promise<boolean>;
  /** They handed this account a ring key (`peer_ring_key`): this device can ring them. */
  hasRingKey(userId: string): Promise<boolean>;
  /** A person or call block between this account and them, either way, that this device knows of. */
  blockedEitherWay(userId: string): Promise<boolean>;
  /** This account's own tier certificate, encoded; null when it holds none valid. */
  ownTierCert(): Promise<{ encoded: string; paid: boolean } | null>;
  /** `encoded` is a valid, paid certificate of `userId`, now. */
  paidCertOf(encoded: string, userId: string): boolean;
}

/** One ask on the wire (`group.veto-ask`). */
export interface VetoAsk {
  askId: string;
  originCallId: string;
  invitees: string[];
  adderTierCert: string;
}

/** The asks this device answered, for the budget (`call_veto_asks`). */
export interface VetoLedger {
  runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

/** The step-1 check: this device's own judgement of its add, before anything is sent. */
export async function adderMayAdd(
  invitees: readonly string[],
  judge: AddJudge,
): Promise<{ ok: true; cert: string } | { ok: false; why: "no_cert" | "unpaid" | "invitee" }> {
  const cert = await judge.ownTierCert();
  if (!cert) {
    logger.info("call.mesh.add_refused_here", { why: "no_cert" });
    return { ok: false, why: "no_cert" };
  }
  // MUTATION: an unpaid adder let through — the parties would veto it, but only the honest ones.
  if (!cert.paid) {
    logger.info("call.mesh.add_refused_here", { why: "unpaid" });
    return { ok: false, why: "unpaid" };
  }
  for (const userId of invitees) {
    const ok =
      (await judge.isActiveContact(userId)) &&
      (await judge.hasRingKey(userId)) &&
      !(await judge.blockedEitherWay(userId));
    if (!ok) {
      logger.info("call.mesh.add_refused_here", { why: "invitee" });
      return { ok: false, why: "invitee" };
    }
  }
  return { ok: true, cert: cert.encoded };
}

/** A fresh ask id (32 hex): an answer counts only for the ask it names. */
export function newAskId(): string {
  return toHex(randomBytes(16));
}

/**
 * Ask every joined party in `parties` about `ask`, and wait for all of them:
 * resolves when every one said yes, throws `CallAddRefusedError` on the first
 * no or when the time is up. `send` carries the ask to one party; `answers` is
 * fed each answer that comes in (`VetoRound.answered`).
 */
export class VetoRound {
  private readonly waiting = new Map<
    string,
    { pending: Set<string>; resolve: () => void; reject: (err: Error) => void }
  >();

  /** An answer from `from` to the ask `askId`. An answer to no ask waiting is dropped. */
  answered(askId: string, from: string, ok: boolean): void {
    const round = this.waiting.get(askId);
    if (!round || !round.pending.has(from)) {
      logger.info("call.mesh.veto_answer_unasked", {});
      return;
    }
    if (!ok) {
      this.waiting.delete(askId);
      logger.info("call.mesh.veto_refused", { parties: round.pending.size });
      round.reject(new CallAddRefusedError());
      return;
    }
    round.pending.delete(from);
    if (round.pending.size === 0) {
      this.waiting.delete(askId);
      round.resolve();
    }
  }

  async ask(
    ask: VetoAsk,
    parties: readonly string[],
    send: (party: string, ask: VetoAsk) => Promise<void>,
    timeoutMs: number = VETO_ANSWER_TIMEOUT_MS,
  ): Promise<void> {
    if (parties.length === 0) return;
    const done = new Promise<void>((resolve, reject) => {
      this.waiting.set(ask.askId, { pending: new Set(parties), resolve, reject });
    });
    const timer = setTimeout(() => {
      const round = this.waiting.get(ask.askId);
      if (!round) return;
      this.waiting.delete(ask.askId);
      // MUTATION: a silent party read as a yes — a party that never answers can never veto.
      logger.info("call.mesh.veto_timed_out", { silent: round.pending.size });
      round.reject(new CallAddRefusedError());
    }, timeoutMs);
    try {
      // A party the ask could not reach cannot say yes.
      await Promise.all(parties.map(p => send(p, ask))).catch(err => {
        const round = this.waiting.get(ask.askId);
        this.waiting.delete(ask.askId);
        logger.info("call.mesh.veto_ask_unsent", {
          error: err instanceof Error ? err.name : "unknown",
        });
        round?.reject(new CallAddRefusedError());
      });
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The set's key: the same invitees asked again count once. */
function inviteesKey(invitees: readonly string[]): string {
  return [...invitees].sort().join(",");
}

/**
 * This device's answer to `ask` from `adder`, about the call `callKey` (the
 * group call's id, or the 1:1 call's for an escalation). Budgeted and logged.
 */
export async function answerVetoAsk(
  input: { adder: string; callKey: string; ask: VetoAsk; selfUserId: string },
  deps: { judge: AddJudge; ledger: VetoLedger; now: () => number },
): Promise<boolean> {
  const { adder, callKey, ask } = input;
  const now = deps.now();
  const key = inviteesKey(ask.invitees);
  // The budget first, and the ask recorded whatever the answer: an adder spends its
  // asks by asking, not by being told yes.
  const withinBudget = await deps.ledger.runInTransaction(async tx => {
    await tx.execute(`DELETE FROM call_veto_asks WHERE asked_at <= ?`, [now - DAY_MS]);
    const known = await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM call_veto_asks WHERE adder_user_id = ? AND call_key = ? AND invitees_key = ?`,
      [adder, callKey, key],
    );
    if (known) return true;
    const perCall = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM call_veto_asks WHERE adder_user_id = ? AND call_key = ?`,
      [adder, callKey],
    );
    const perDay = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM call_veto_asks WHERE adder_user_id = ? AND asked_at > ?`,
      [adder, now - DAY_MS],
    );
    // MUTATION: the per-call or per-day bound dropped — one party becomes an oracle of
    // whom it blocks and with whom it holds a door, for anyone who can call it.
    if (
      (perCall?.n ?? 0) >= VETO_SETS_PER_CALL ||
      (perDay?.n ?? 0) >= VETO_ASKS_PER_ADDER_PER_DAY
    ) {
      return false;
    }
    await tx.execute(
      `INSERT INTO call_veto_asks (adder_user_id, call_key, invitees_key, asked_at, ok)
       VALUES (?, ?, ?, ?, 0)`,
      [adder, callKey, key, now],
    );
    return true;
  });
  if (!withinBudget) {
    logger.warn("call.mesh.veto_ask_over_budget", { invitees: ask.invitees.length });
    return false;
  }
  const ok = await judgeAsk(input, deps.judge);
  await deps.ledger.runInTransaction(async tx => {
    await tx.execute(
      `UPDATE call_veto_asks SET ok = ? WHERE adder_user_id = ? AND call_key = ? AND invitees_key = ?`,
      [ok ? 1 : 0, adder, callKey, key],
    );
  });
  logger.info("call.mesh.veto_answered", { ok, invitees: ask.invitees.length });
  return ok;
}

async function judgeAsk(
  input: { adder: string; ask: VetoAsk; selfUserId: string },
  judge: AddJudge,
): Promise<boolean> {
  const { adder, ask, selfUserId } = input;
  // MUTATION: an ask answered for an adder who is no contact here — any account that
  // reaches this device learns, one ask at a time, whom it knows.
  if (!(await judge.isActiveContact(adder)) || (await judge.blockedEitherWay(adder))) return false;
  if (!judge.paidCertOf(ask.adderTierCert, adder)) return false;
  for (const userId of ask.invitees) {
    if (userId === selfUserId || userId === adder) return false;
    if (!(await judge.isActiveContact(userId))) return false;
    if (await judge.blockedEitherWay(userId)) return false;
  }
  return true;
}
