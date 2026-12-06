/**
 * Heals "this device cannot judge that sender yet".
 *
 * A first message from a contact's NEW phone is the ordinary case this exists
 * for: the credential it carries is genuine, but the roster this device holds
 * for that contact predates the phone, so the credential cannot be matched to
 * it. Refusing would drop a friend's message; accepting would take the
 * gateway's word for a device the account never listed. So the message waits,
 * the roster is refreshed, and whatever was waiting on that sender is opened
 * again.
 *
 * RECORDING IS PURE, REFRESHING IS NOT. `unknown()` runs inside the sync
 * transaction that applies a message, where a round trip would hold the write
 * lock; it only records. The refresh runs from `drain()`, scheduled off the
 * current tick and again after every settled batch.
 *
 * BOUNDED, SO A FORGERY CANNOT BECOME A LOOP. Each sender is refreshed at most
 * once per cooldown. And a device that is STILL unlisted after a refresh that
 * began after we first saw it is reported as "unlisted" rather than
 * "unverified" — so it stops asking for refreshes — a clock-free rule: refresh
 * attempts are numbered, and the question is only whether one that started
 * later than the sighting has finished. Wall clocks were rejected for this: a
 * device clock ahead of the server's would misjudge a genuine new phone.
 * "Unlisted" is not "refused": the signature was genuine, so what the device
 * sent is kept and looked at again whenever the account's roster changes.
 *
 * ONLY A ROSTER THAT WAS READ CAN SAY "UNLISTED". A refresh the
 * gateway refused, answered "not yet", found nothing for, or served a chain this
 * device would not accept, read no roster: it proves nothing about the device, so it
 * does not count toward the verdict and does not reopen what waited (nothing changed
 * for it to find). Promoted to "unlisted" by such an answer, a genuine new phone of a
 * contact was left unlisted for the life of the process, and mail it had sent waited
 * on the server for good. And "unlisted" is not final for ever either: a connect asks
 * once more (`recheck`), because the contact may have listed the device since.
 *
 * A REFRESH IS NOT THE ONLY THING THAT HEALS A SENDER. A message a contact's
 * new phone wrote AFTER its first one rides the session that first message
 * creates, so it waits for that session rather than for a verdict. `wake()`
 * runs the same follow-ups — reopen what waited on the sender, re-pull what a
 * group refused — when such a session lands, without a refresh it would not
 * need.
 *
 * A DEVICE THAT CAN NO LONGER ACT ENDS THE REFRESHER. A refresh
 * that meets "this device was removed" (or displaced, lapsed, its account
 * deleted: `deviceStopOfError`) did not fail and has nothing to retry — every
 * later refresh would meet the same fact on the same stack. It is said once at
 * info, the queue is dropped, and nothing more is asked or reopened. Re-queued
 * as a failure it asked again every cooldown for as long as the process lived,
 * a WARN each time, long after the removal was handled.
 *
 * NO DOOR IS NOT "NOT SERVED". A contact's roster is read only through a door of
 * theirs; a refresh that found none (`no-open-door`) is remembered and asked again when a door of
 * theirs is merged (`doorArrived`) and on every connect (`reconnected`) — the full recovery of a
 * contact closes every door, and its hand-over is what brings the next.
 *
 * NO RELATION YET IS NOT "NOT SERVED" EITHER. A join requester's mail can reach an admin's device
 * before the request itself is applied there: the refresh then finds no relation and asks nothing
 * (`no-relation`), and the mail waits unverified. Such an account is remembered and asked again
 * when a relation may have appeared (`relationsMayHaveChanged`, on every participant change) or
 * did (`relationArrived`, a join request applied), its cooldown set aside: the earlier answer was
 * about a relation that did not exist yet. Asking costs the network nothing while there is still
 * none: the road asks nothing for an account it holds no relation with.
 *
 * IN MEMORY, AND THAT IS ENOUGH. Losing it on restart costs one more refresh
 * before the same verdict; it holds no fact that is read as truth.
 */

import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";
import { logger } from "@/infrastructure/logger";
import { logStepFailure } from "@/infrastructure/sync/failureLog";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { deviceStopOfError, type ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { isStopError } from "@/infrastructure/infraLifetime";
import type { InitiatorVerdict } from "@/core/use-cases/messages/decryptDirectMessage";

const COOLDOWN_MS = 30_000;

/**
 * How many accounts that found no relation are remembered at most (the oldest dropped first). A
 * dropped one is not lost: its mail is fetched and judged again at the next connect.
 */
export const AWAITING_RELATION_MAX = 256;

/**
 * What a refresh found. Two facts: a roster was read (accepted, or the same one this device
 * holds), or none was (refused, not yet valid, no account to read, an anchor changed). Only
 * the first can say a device is not listed.
 */
export type RosterRefreshResult = { readRoster: true } | { readRoster: false; why: string };

interface SenderTrustRefresherDeps {
  /** Fetch and verify this account's roster (ours or a peer's) and store it. */
  refresh: (userId: string) => Promise<RosterRefreshResult>;
  /**
   * Reopens what waited on that sender. Runs after every successful refresh (`refreshed`),
   * and on every `wake()` (`woken`: a session landed, no roster was read).
   */
  reopen: (userId: string, cause: "refreshed" | "woken") => Promise<void>;
  now?: () => number;
}

export class SenderTrustRefresher {
  private readonly pending = new Set<string>();
  /** Accounts whose follow-ups run on the next drain, without a refresh. */
  private readonly woken = new Set<string>();
  /** Refresh attempts started per account. */
  private readonly started = new Map<string, number>();
  /** The highest attempt number that finished successfully. */
  private readonly finished = new Map<string, number>();
  /** `user\0device` → attempts started when it was first seen unknown. */
  private readonly sightings = new Map<string, number>();
  private readonly lastAttemptAt = new Map<string, number>();
  /** One-shot work to run after that account's next successful refresh. */
  private readonly afterRefresh = new Map<string, Map<string, () => Promise<void>>>();
  private draining = false;
  /** The drain running now, so `stop()` can be waited on until it has ended. */
  private drainRun: Promise<void> | null = null;
  /** One timer for the earliest cooldown still holding a pending account. */
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** The first device stop this refresher met; from then on it asks nothing. */
  private deviceStop: ThisDeviceStop["kind"] | null = null;
  /**
   * Accounts whose last refresh met `no-open-door` (a contact's roster is read only
   * through a door, and none of theirs was open): asked again when a door of theirs is merged
   * (`doorArrived`) and on every connect (`reconnected`). Kept until one of those asks.
   */
  private readonly awaitingDoor = new Set<string>();
  /**
   * Accounts whose last refresh found no relation to ask through (`no-relation`: this device holds
   * none, so nothing was asked): asked again when a relation may have appeared
   * (`relationsMayHaveChanged`, `relationArrived`). Kept until then, or until the stack stops. The
   * server's own refusal is not here: asking again would ask the server again.
   */
  private readonly awaitingRelation = new Set<string>();
  /** A participant change was said since the last re-ask: the next drain asks them, once. */
  private relationsChanged = false;

  constructor(private readonly deps: SenderTrustRefresherDeps) {}

  /**
   * The verdict for a sender this device could not place. `device` is "*" when
   * nothing at all is held for the account.
   */
  unknown(userId: string, device: string, reason: string): InitiatorVerdict {
    // Still not listed after a refresh that began after we first saw it. Not
    // a forgery — the signature was genuine — so "unlisted", which keeps what
    // it sent rather than discarding it: a later roster may list the device,
    // and every later roster change looks again.
    return this.oneRefresh(`${userId}\u0000${device}`, userId, reason, "unlisted");
  }

  /**
   * A device our copy of its account's roster lists as LAPSED. It
   * may have renewed since — a phone offline for weeks misses every
   * announcement of it, and those are pruned after a week — so one refresh
   * decides it. After that the answer is final, and it is "lapsed", never "not
   * listed yet": two facts, two verdicts. Keyed on the window our copy lists,
   * so a later lapse of the same device earns its own refresh.
   */
  lapsed(userId: string, device: string, listedUntil: string, reason: string): InitiatorVerdict {
    return this.oneRefresh(
      `${userId}\u0000${device}\u0000${listedUntil}`,
      userId,
      reason,
      "refused",
    );
  }

  private oneRefresh(
    key: string,
    userId: string,
    reason: string,
    after: "unlisted" | "refused",
  ): InitiatorVerdict {
    const seenAt = this.sightings.get(key);
    if (seenAt !== undefined && (this.finished.get(userId) ?? 0) > seenAt) {
      return { ok: false, verdict: after, reason: `${reason} (still, after a refresh)` };
    }
    if (seenAt === undefined) this.sightings.set(key, this.started.get(userId) ?? 0);
    this.request(userId);
    return { ok: false, verdict: "unverified", reason };
  }

  /**
   * Run `work` once, after this account's next successful refresh or wake.
   * Keyed, so repeats collapse.
   */
  after(userId: string, key: string, work: () => Promise<void>): void {
    let forUser = this.afterRefresh.get(userId);
    if (!forUser) {
      forUser = new Map();
      this.afterRefresh.set(userId, forUser);
    }
    forUser.set(key, work);
  }

  /**
   * What was concluded about an account, gone — because the contact it was
   * concluded about is over: a DM deleted (only the verification ends; the
   * pin and roster stay), or an account purged (everything goes).
   *
   * The "still unknown after a refresh" verdict is a claim about the contact as
   * it was. Kept past the end, it said "unlisted" about the first message of a
   * contact re-added a minute later and never asked for the roster again, so
   * the new conversation waited behind "Loading messages" for good. The cooldown goes too: a refresh before the end says nothing
   * about the account after it.
   *
   * THE ATTEMPT COUNTERS STAY. They only ever grow, and that is what makes a
   * sighting after this call wait for a refresh that STARTED after it. Reset,
   * a refresh still on the wire when this ran would finish as attempt N while
   * a new sighting recorded 0 — and the next message from that device would be
   * "unlisted" on the strength of an answer from before the forget.
   */
  forget(userId: string): void {
    const prefix = `${userId}\u0000`;
    for (const key of [...this.sightings.keys()]) {
      if (key.startsWith(prefix)) this.sightings.delete(key);
    }
    this.lastAttemptAt.delete(userId);
  }

  /**
   * Ask once more about every device of this account this process left "unlisted": called on the first fetch of the device mail after each
   * (re)connect, for a sender whose mail waits. Each such sighting is taken again at the
   * attempts started NOW, so the one refresh queued here — and only one that begins from
   * here — can say "unlisted" again. Not a timer and not a loop: a connect is the reason,
   * and a device that is still absent after that refresh stays unlisted until the next.
   */
  recheck(userId: string): void {
    const started = this.started.get(userId) ?? 0;
    let any = false;
    for (const key of this.sightings.keys()) {
      // `user\0device` sightings only: a lapsed device's key carries a third part.
      if (!key.startsWith(`${userId}\u0000`) || key.split("\u0000").length !== 2) continue;
      this.sightings.set(key, started);
      any = true;
    }
    if (any) this.request(userId);
  }

  /**
   * A door of `userId`'s was merged (a hand-over, `DOORS_CHANGED`): a refresh that found no door
   * to read through is asked again now — its sender may be judgeable.
   * MUTATION: not asked — a contact's new phone whose refresh found no door stays unverified
   *   until some unrelated message asks again.
   */
  doorArrived(userId: string): void {
    if (!this.awaitingDoor.delete(userId)) return;
    logger.info("senderTrust.door_arrived", { userId });
    this.request(userId);
  }

  /**
   * A relation with `userId` was just laid on this device (a join request applied on the admins'
   * topic): its roster is read now, ahead of the mail it is about to send, and whatever of its mail
   * waited for a relation is judged again after the read (`reopen`). The cooldown is set aside:
   * a refresh before the relation answered a question that has changed.
   * MUTATION: left to the cooldown — mail judged a moment before the request was applied waits
   *   up to thirty seconds, or until the next connect.
   */
  relationArrived(userId: string): void {
    if (this.halted) return;
    const waited = this.awaitingRelation.delete(userId);
    this.lastAttemptAt.delete(userId);
    logger.info("senderTrust.relation_arrived", { userId, waited });
    this.request(userId);
  }

  /**
   * Who is in which conversation moved (a participant row written): every account whose refresh
   * found no relation is asked again, its cooldown set aside. One that is still unrelated is
   * answered `no-relation` by this device alone and waits again.
   * MUTATION: not asked — mail from an account whose relation arrived by another road (a request
   *   accepted, a membership) waits for a connect.
   */
  relationsMayHaveChanged(): void {
    if (this.halted || this.awaitingRelation.size === 0) return;
    // Coalesced: a burst of participant writes (a catch-up page, a group's members) is one re-ask,
    // taken by the next drain (`askAwaitingRelation`).
    // MUTATION: asked at every call — each participant write re-asks every waiting account.
    this.relationsChanged = true;
    setTimeout(() => void this.drain(), 0);
  }

  /** How many accounts wait for a relation now (for the log and the specs). */
  get awaitingRelationCount(): number {
    return this.awaitingRelation.size;
  }

  /** Remember an account whose refresh found no relation, the oldest dropped past the cap. */
  private awaitRelation(userId: string): void {
    this.awaitingRelation.delete(userId);
    this.awaitingRelation.add(userId);
    // MUTATION: no cap — every account whose mail arrived unrelated is kept for the process's life.
    while (this.awaitingRelation.size > AWAITING_RELATION_MAX) {
      const oldest = this.awaitingRelation.values().next().value;
      if (oldest === undefined) break;
      this.awaitingRelation.delete(oldest);
    }
  }

  /** The re-ask a participant change asked for: every waiting account, its cooldown set aside. */
  private askAwaitingRelation(): void {
    this.relationsChanged = false;
    const waiting = [...this.awaitingRelation];
    this.awaitingRelation.clear();
    if (waiting.length === 0) return;
    logger.info("senderTrust.relations_changed", { waiting: waiting.length });
    for (const userId of waiting) {
      this.lastAttemptAt.delete(userId);
      this.pending.add(userId);
    }
  }

  /**
   * The socket (re)connected: every refresh that found no door is asked again, once. A door may
   * have arrived while the socket was down, by a road that raised nothing in this process.
   */
  reconnected(): void {
    const waiting = [...this.awaitingDoor];
    this.awaitingDoor.clear();
    for (const userId of waiting) this.request(userId);
  }

  request(userId: string): void {
    if (this.halted) return;
    this.pending.add(userId);
    setTimeout(() => void this.drain(), 0);
  }

  /**
   * Something that could heal what waited on this account happened — a session
   * with one of its devices landed. Runs the follow-ups on the next drain; asks
   * the network for nothing.
   */
  wake(userId: string): void {
    if (this.halted) return;
    this.woken.add(userId);
    setTimeout(() => void this.drain(), 0);
  }

  /**
   * The account's stack is being torn down. Nothing more is refreshed or
   * reopened: a refresh against a stopped RPC fails, is re-queued, and would
   * otherwise re-arm its timer for as long as the process lives.
   *
   * Returns once the drain that was running has ended — the caller closes the
   * database after it, and a drain still waking from its network call would
   * read a closed one (`[LocalDb] not initialized`). The
   * flags are set before this returns, so the caller can stop the RPC under the
   * drain first and wait for it afterwards.
   */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = null;
    this.pending.clear();
    this.woken.clear();
    this.afterRefresh.clear();
    this.awaitingDoor.clear();
    this.awaitingRelation.clear();
    this.relationsChanged = false;
    return this.drainRun ?? Promise.resolve();
  }

  /** Single-flight, and re-checks the queue before finishing (see `drainKeyReconciles`). */
  drain(): Promise<void> {
    if (this.draining || this.halted) return Promise.resolve();
    this.draining = true;
    this.drainRun = this.drainAll().finally(() => {
      this.drainRun = null;
    });
    return this.drainRun;
  }

  private async drainAll(): Promise<void> {
    // AT MOST ONE WAKE PER ACCOUNT PER DRAIN. A wake's own follow-up can land a
    // session and wake the same account again; left to the loop, a gateway
    // that keeps serving what causes that would never let the drain end
    // A repeat waits for the next drain.
    const followedUp = new Set<string>();
    // At most one re-ask of the accounts waiting for a relation per drain: one asked again and
    // still unrelated waits for the next participant change, not for this loop.
    let relationsAsked = false;
    try {
      while (
        !this.halted &&
        (this.pending.size > 0 ||
          this.wokenNotYet(followedUp).length > 0 ||
          (this.relationsChanged && !relationsAsked))
      ) {
        if (this.relationsChanged && !relationsAsked) {
          relationsAsked = true;
          this.askAwaitingRelation();
        }
        const woken = this.wokenNotYet(followedUp);
        for (const userId of woken) {
          this.woken.delete(userId);
          followedUp.add(userId);
          await this.followUp(userId, "woken");
        }
        const due = this.takeDue();
        if (due.length === 0 && this.wokenNotYet(followedUp).length === 0) {
          // Everything left is inside its cooldown. Come back when the first one
          // is due, rather than leave it to whatever sync happens to settle
          // next — our own roster change, reviewed through here, has no other
          // trigger, and "was this you?" is worth asking while it is news.
          this.armCooldownTimer();
          return;
        }
        for (const userId of due) {
          if (this.halted) return;
          await this.refreshOne(userId);
        }
      }
    } finally {
      this.draining = false;
      // A participant change said while this drain had already re-asked: the next drain takes it.
      if (this.relationsChanged && !this.halted) setTimeout(() => void this.drain(), 0);
    }
  }

  /** Torn down (`stop`), or stopped by the account (a device stop met). */
  private get halted(): boolean {
    return this.stopped || this.deviceStop !== null;
  }

  /**
   * Whether `err` is this device being stopped. If so: said once at info, the
   * queue dropped, and the refresher asks nothing more. A cooldown timer already
   * armed is cleared; a drain running now ends at its next guard.
   */
  private endedByDeviceStop(userId: string, err: unknown): boolean {
    const stop = deviceStopOfError(err);
    if (!stop) return false;
    if (this.deviceStop === null) {
      this.deviceStop = stop;
      logger.info("senderTrust.device_stopped", { userId, stop, error: errorText(err) });
    }
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = null;
    this.pending.clear();
    this.woken.clear();
    this.afterRefresh.clear();
    this.awaitingDoor.clear();
    this.awaitingRelation.clear();
    this.relationsChanged = false;
    return true;
  }

  private wokenNotYet(followedUp: ReadonlySet<string>): string[] {
    return [...this.woken].filter(userId => !followedUp.has(userId));
  }

  private armCooldownTimer(): void {
    if (this.cooldownTimer || this.pending.size === 0) return;
    const now = (this.deps.now ?? Date.now)();
    let wait = COOLDOWN_MS;
    for (const userId of this.pending) {
      const since = now - (this.lastAttemptAt.get(userId) ?? -Infinity);
      wait = Math.min(wait, Math.max(0, COOLDOWN_MS - since));
    }
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      void this.drain();
    }, wait);
  }

  /** Pending accounts past their cooldown; the rest stay for a later drain. */
  private takeDue(): string[] {
    const now = (this.deps.now ?? Date.now)();
    const due: string[] = [];
    for (const userId of this.pending) {
      if (now - (this.lastAttemptAt.get(userId) ?? -Infinity) < COOLDOWN_MS) continue;
      this.pending.delete(userId);
      this.lastAttemptAt.set(userId, now);
      due.push(userId);
    }
    return due;
  }

  private async refreshOne(userId: string): Promise<void> {
    const attempt = (this.started.get(userId) ?? 0) + 1;
    this.started.set(userId, attempt);
    let result: RosterRefreshResult;
    try {
      result = await this.deps.refresh(userId);
    } catch (err) {
      // Not served to us at all: asking every 30 s would only be
      // refused again. Dropped; the next reason to ask — a message, a roster
      // change, a membership change — asks afresh.
      if (err instanceof NoSharedConversationError) {
        logger.info("senderTrust.not_shared", { userId, reason: err.reason });
        // A contact with no door open is not "not served": its door comes in a hand-over (or a
        // reconnect finds it). Remembered, so that arrival asks again (`doorArrived`).
        // MUTATION: dropped like a refusal — the hand-over that brings the door wakes nothing.
        if (err.reason === "no-open-door") this.awaitingDoor.add(userId);
        // No relation (yet): a relation laid later asks again (`relationsMayHaveChanged`).
        // MUTATION: dropped — a join requester's grant judged before its request waits for a
        //   connect.
        else if (err.reason === "no-relation") this.awaitRelation(userId);
        return;
      }
      // The stack closed under the refresh (its RPC was stopped): the refresh
      // did not fail, it was ended. Not queued again — there is nothing left
      // to queue it on — and not a warning.
      if (this.stopped && isStopError(err)) {
        teardownLog.info("senderTrust.refresh_ended_by_stop", { userId, error: errorText(err) });
        return;
      }
      // This device was stopped by its account: not a failure, and not queued
      // again.
      if (this.endedByDeviceStop(userId, err)) return;
      // Stays pending: the next drain after the cooldown tries again. A refresh
      // that failed proves nothing about the sender, so it must not count
      // toward the "still unknown after a refresh" verdict either.
      this.pending.add(userId);
      logStepFailure("senderTrust.refresh_failed", err, { userId });
      return;
    }
    // Stopped while the refresh was on the wire and it came back anyway: what
    // follows reads and writes the database, which is about to close.
    if (this.halted) return;
    if (!result.readRoster) {
      // No roster was read: not a verdict about any device, and nothing for the follow-ups to
      // find. The work registered for the next refresh stays registered; the next reason to
      // ask (a message, a roster change, a connect) asks afresh.
      logger.info("senderTrust.refresh_read_no_roster", { userId, attempt, why: result.why });
      return;
    }
    this.finished.set(userId, Math.max(this.finished.get(userId) ?? 0, attempt));
    logger.info("senderTrust.refreshed", { userId, attempt });
    await this.followUp(userId, "refreshed");
  }

  /** Reopen what waited on the account, then the one-shot work registered for it. */
  private async followUp(userId: string, cause: "refreshed" | "woken"): Promise<void> {
    const work = this.afterRefresh.get(userId);
    this.afterRefresh.delete(userId);
    await this.runFollowUp(userId, "reopen", () => this.deps.reopen(userId, cause));
    for (const [key, run] of work ?? []) {
      if (this.halted) return;
      await this.runFollowUp(userId, key, run);
    }
  }

  private async runFollowUp(userId: string, key: string, run: () => Promise<void>): Promise<void> {
    if (this.halted) return;
    try {
      await run();
    } catch (err) {
      if (this.stopped && isStopError(err)) {
        teardownLog.info("senderTrust.follow_up_ended_by_stop", {
          userId,
          key,
          error: errorText(err),
        });
        return;
      }
      if (this.endedByDeviceStop(userId, err)) return;
      logStepFailure("senderTrust.follow_up_failed", err, { userId, key });
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
