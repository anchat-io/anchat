/**
 * This phone's push topics: every push to this device
 * goes to a topic the phone registered with Orama, and its wake names no account (a tag `t` the
 * phone maps back, `pushTag.ts`). This is EVERY wake — deposits, rings and the
 * nine account wakes alike — and nothing registers this device under its account any more
 * (Orama's push device registration is gone from the app).
 *
 * TOPIC CAPABILITIES, NO SESSION. A topic is registered, refreshed and deleted at the gateway's
 * relayed route with a topic capability and nothing else (`X-Orama-Topic-Cap`):
 * the request names no account and carries no session. Caps are minted under the serving
 * account's session (`POST /v1/push/topic-caps`, 8 at a time, 7 days) and belong to the PHONE:
 * below 4 caps with a day of life left a pass mints 8. One cap per registration or deletion,
 * oldest first, then discarded whatever it answered.
 *
 * ONE PAIR PER ACCOUNT. A pass for the serving account, in this order:
 *   1. its pair: drawn when the account first serves here, again after 30 days ± 3, and again when
 *      its mailbox is replaced. A provider token change re-registers the SAME secrets with the new
 *      token: no new pair;
 *   2. the caps, minted if the stock is low;
 *   3. registered (`shared_token: true`) when the pair is new, the token changed, or the last
 *      registration is 7 days ± 2 old (Orama keeps one 30 to 31 days). A token that holds
 *      16 topics already answers 409: the serving pair is registered once without `shared_token`,
 *      which evicts every other topic of that token, and the delete entries of that token go;
 *   4. the account's mailbox row names it (`mailbox.push-topic` with the account's own tag),
 *      unless it already does. A replaced pair's secrets go on the delete list only now: both pairs
 *      were live in between, so no push is lost (`replaces_topic_secret` is never used);
 *   5. the tag table the push composers read (`PushTagWriter`);
 *   6. the delete list is worked through, one cap each; what is left waits for the next pass.
 * Passes run one at a time. A pass that cannot finish throws, said by its caller, and is run again
 * on a backoff while the account serves (`RETRY_BACKOFF_MS`), besides the next serve, foreground,
 * background wake or token change, from the stored state.
 *
 * ONE ACCOUNT IS SERVED AT A TIME, AND ONLY IT IS PUSHED HERE. An
 * account that leaves (`leave`: a log out, kept or forgotten, a switch, a vanish, a removal) has its
 * mailbox row CLEARED under its own session while it still has one, and its pair goes on the delete
 * list: the DELETE needs only a cap and the secret, so this leave — with the caps in stock — or a
 * later pass of ANY account removes the topic itself. A clear that cannot land no longer leaves
 * the phone pushed for an account nobody is signed in to for longer than that.
 * The accounts ON THE PHONE are the device account registry's (`accountsOnPhone`): an entry of an
 * account no longer in it (forgotten, vanished, removed) is dropped and its pair deleted.
 *
 * Logging: counts, statuses, step names and error codes only, never a secret, cap, topic id, tag
 * or mailbox id.
 */
import { pushTagOf, pushTopicIdOf } from "@/data/crypto/v2/pushTag";
import type { PushProvider } from "@/channels/pushTypes";
import { logger } from "@/infrastructure/logger";
import { isDeviceLockWait } from "@/shared/keychain/keychainLock";
import {
  CAP_MINT_COUNT,
  CAP_TTL_SECONDS,
  PREVIOUS_KEPT_MS,
  REGISTER_EVERY_MS,
  REGISTER_JITTER_MS,
  ROTATE_EVERY_MS,
  ROTATE_JITTER_MS,
  accountOfTag,
  capsLow,
  jittered,
  parsePushTopicState,
  tagTable,
  takeCap,
  type AccountTopics,
  type PendingDelete,
  type PushTopicState,
  type TopicCap,
  type TopicKind,
  type TopicRegistration,
} from "./pushTopicState";

/** The gateway's provider names a topic is registered under (`RegisterTopicRequest.Provider`). */
export type TopicProvider = PushProvider | "apns_voip";

/** What this phone registers: the alert transport's token, and on an iPhone PushKit's. */
export interface PushTokens {
  provider: PushProvider;
  token: string;
  /** PushKit's token, once it arrived; null before, and on every build but the App Store's. */
  voipToken: string | null;
}

/** The request of `mailbox.push-topic`. */
export interface MailboxPushTopicPayload {
  alert: { topic_id: string; provider: PushProvider };
  voip: { topic_id: string } | null;
  tag: string;
}

/** An account this phone serves now: its mailbox, and its own session's call. */
export interface ServingAccount {
  accountId: string;
  /** The mailbox `mailbox.register` answered, or null before it did. */
  mailboxId(): Promise<string | null>;
  /** `mailbox.push-topic` on the account's session. */
  pushTopic(payload: MailboxPushTopicPayload): Promise<void>;
  /** `mailbox.push-topic {clear: true}` on the account's session: its row names no topic. */
  clearPushTopic(): Promise<void>;
}

/**
 * How a registration ended: `ok`, or `token_full` — the provider token already holds 16 shared
 * topics (409), healed by one registration without `shared_token`.
 */
export type RegisterAnswer = "ok" | "token_full";

export interface PushTopicKeeperDeps {
  state: { read(): Promise<string | null>; write(text: string): Promise<void> };
  /** 32 random bytes as 64 lowercase hex. */
  drawSecret(): string;
  /** A draw in [0, 1), for the jitter of a rotation and a re-registration. */
  random(): number;
  /** The tokens this phone registers for the serving account, or null when there are none yet. */
  tokens(accountId: string): Promise<PushTokens | null>;
  gateway: {
    /** Mints topic caps under the serving account's session (`POST /v1/push/topic-caps`). */
    mintCaps(count: number, ttlSeconds: number): Promise<TopicCap[]>;
    /** Registers a topic with a cap and nothing else (`POST /v1/push/topics/relayed`). */
    register(
      cap: string,
      secretHex: string,
      provider: TopicProvider,
      token: string,
      shared: boolean,
    ): Promise<RegisterAnswer>;
    /** "gone": the gateway holds no such topic (already removed, lapsed, evicted). */
    remove(cap: string, secretHex: string): Promise<"removed" | "gone">;
  };
  tags: { set(table: Record<string, string>): Promise<void> };
  /**
   * The accounts held on this phone (the device account registry): an entry of an account no
   * longer here is dropped. Null when that cannot be told (a registry record without its user id):
   * nothing is dropped then — "could not tell" is never "none".
   */
  accountsOnPhone(): Promise<string[] | null>;
  now(): number;
  /** A timer for a failed pass's retry; returns its cancel. */
  schedule(run: () => void, ms: number): () => void;
  /**
   * The phone's unlock, heard as its history key becoming readable (`onHistoryVaultUnlocked`):
   * a failed pass is run again then too, not only on the backoff — a pass that met the lock
   * (the accounts' names, a key under the history key) can finish at once. Returns the
   * unsubscribe. Absent: the backoff alone.
   */
  onUnlock?(run: () => void): () => void;
}

/**
 * What started a pass. `background`: a wake ran the app's JavaScript while it was not in front
 * (the iPhone's silent-push task, Android's headless tasks), so a phone left closed for days
 * still re-registers before Orama forgets its topic.
 */
export type RefreshReason = "serve" | "token" | "foreground" | "background" | "retry" | "unlock";

/**
 * A failed pass is run again after these waits, the last one repeated, while the account serves: a pass that met no network used to wait for the next foreground.
 */
export const RETRY_BACKOFF_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000];

/** How long a leaving account's clear may take before the sign-out goes on without it. */
export const LEAVE_CLEAR_BUDGET_MS = 4_000;

/**
 * How long a sign-out waits for `leave` in all: a pass already running goes first (passes run one
 * at a time), and a sign-out does not wait on a gateway that hangs. Past it the leave still runs,
 * after the pass, and is said; the sign-out goes on.
 */
export const LEAVE_WAIT_MS = 2 * LEAVE_CLEAR_BUDGET_MS;

/**
 * How a leaving account's row ended (`leave`). `unsettled`: the sign-out went on before the leave
 * ran (a pass ahead of it); the leave runs when that pass ends, and says its own outcome.
 */
export type LeaveOutcome = "cleared" | "clear_failed" | "not_served" | "no_row" | "unsettled";

/** How a bounded pass ended for its caller (`refreshWithin`). */
export type BoundedRefresh = "settled" | "unsettled";

/** No cap to spend: the stock is empty and a mint did not refill it. Said by name. */
export class NoTopicCapError extends Error {
  constructor(what: string) {
    super(`push topic ${what}: no topic capability in stock`);
    this.name = "NoTopicCapError";
  }
}

const sameRegistration = (a: TopicRegistration | null, b: PushTokens): boolean =>
  !!a && a.provider === b.provider && a.token === b.token && a.voipToken === b.voipToken;

/**
 * The tokens as this pass knows them: a null PushKit token is "not known yet" (CallKit hands it
 * over on its own clock, after the app's JavaScript started), never "gone" — the token the pair
 * was registered with stands in for it, so an iPhone's launch does not register the alert topic
 * again without its VoIP token.
 */
function withKnownVoip(tokens: PushTokens, registered: TopicRegistration | null): PushTokens {
  if (
    tokens.voipToken === null &&
    registered !== null &&
    registered.voipToken !== null &&
    registered.provider === tokens.provider
  ) {
    return { ...tokens, voipToken: registered.voipToken };
  }
  return tokens;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class PushTopicKeeper {
  private serving: ServingAccount | null = null;
  private queue: Promise<void> = Promise.resolve();
  /** A pass asked for and not started yet: every trigger until it starts joins it (`refresh`). */
  private asked: Promise<void> | null = null;
  /** The pass running now and the account it serves: a keep-alive joins it (`refresh`). */
  private running: { account: ServingAccount; done: Promise<void> } | null = null;
  private failures = 0;
  private cancelRetry: (() => void) | null = null;

  constructor(private readonly deps: PushTopicKeeperDeps) {}

  /**
   * The account serves on this phone now: a pass runs (`pass`, its failure said). `detach` when
   * it stops serving.
   */
  attach(account: ServingAccount): { detach(): void; pass: Promise<void> } {
    this.serving = account;
    this.stopRetry();
    return {
      detach: () => {
        if (this.serving === account) {
          this.serving = null;
          this.stopRetry();
        }
      },
      pass: this.refreshSaid("serve"),
    };
  }

  /**
   * The account leaves this phone's session (a log out, kept or forgotten, a switch, a vanish, a
   * removal): its mailbox row's topic is cleared under its own session when it serves here now
   * and `clear` is asked (bounded by `LEAVE_CLEAR_BUDGET_MS`), its pair goes on the delete list
   * whatever the clear did, and the deletes run with the caps in stock. Runs in the pass queue;
   * never rejects.
   */
  async leave(accountId: string, opts: { clear: boolean }): Promise<LeaveOutcome> {
    // No pass for it starts from here on: it no longer serves.
    const account = this.serving?.accountId === accountId ? this.serving : null;
    if (account) {
      this.serving = null;
      this.stopRetry();
    }
    const run = this.queue.then(() => this.leaveNow(accountId, account, opts.clear));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    const said = run.catch(err => {
      logger.warn("push.topic_leave_failed", { error: errText(err) });
      return "clear_failed" as const;
    });
    let cancel: (() => void) | undefined;
    const bound = new Promise<"unsettled">(resolve => {
      cancel = this.deps.schedule(() => resolve("unsettled"), LEAVE_WAIT_MS);
    });
    try {
      const outcome = await Promise.race([said, bound]);
      if (outcome === "unsettled") logger.warn("push.topic_leave_unsettled", {});
      return outcome;
    } finally {
      cancel?.();
    }
  }

  private async leaveNow(
    accountId: string,
    account: ServingAccount | null,
    clear: boolean,
  ): Promise<LeaveOutcome> {
    let outcome: LeaveOutcome = "not_served";
    if (account && clear) {
      outcome = (await this.clearWithin(account)) ? "cleared" : "clear_failed";
    }
    const state = parsePushTopicState(await this.deps.state.read());
    const entry = state.accounts[accountId];
    if (!entry) {
      logger.info("push.topic_left", { outcome: outcome === "not_served" ? "no_row" : outcome });
      return outcome === "not_served" ? "no_row" : outcome;
    }
    this.retireEntry(state, accountId, entry);
    await this.save(state);
    await this.deps.tags.set(tagTable(state, this.deps.now()));
    logger.info("push.topic_left", { outcome });
    // The topic itself goes, with the caps in stock (no session is asked for a mint here); what
    // is left waits for the next pass of any account.
    await this.drainDeletes(state).catch(err => {
      logger.warn("push.topic_delete_failed", { error: errText(err), at: "leave" });
    });
    return outcome;
  }

  /** The clear, held to its budget: true when the server answered it. */
  private async clearWithin(account: ServingAccount): Promise<boolean> {
    let cancel: (() => void) | undefined;
    const bound = new Promise<"unsettled">(resolve => {
      cancel = this.deps.schedule(() => resolve("unsettled"), LEAVE_CLEAR_BUDGET_MS);
    });
    try {
      const outcome = await Promise.race([
        account.clearPushTopic().then(() => "cleared" as const),
        bound,
      ]);
      if (outcome === "unsettled") {
        logger.warn("push.topic_clear_failed", { reason: "unsettled" });
        return false;
      }
      return true;
    } catch (err) {
      logger.warn("push.topic_clear_failed", { reason: "refused", error: errText(err) });
      return false;
    } finally {
      cancel?.();
    }
  }

  private stopRetry(): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.failures = 0;
  }

  /**
   * A failed pass is run again on the backoff while the account it was for still serves, or at
   * the phone's unlock if that comes first (`onUnlock`): whichever fires first runs it, once.
   */
  private retryLater(): void {
    if (!this.serving || this.cancelRetry) return;
    const account = this.serving;
    const waitMs = RETRY_BACKOFF_MS[Math.min(this.failures, RETRY_BACKOFF_MS.length - 1)];
    this.failures += 1;
    logger.info("push.topic_pass_retry_scheduled", { waitMs, failures: this.failures });
    const fire = (reason: RefreshReason) => {
      const cancel = this.cancelRetry;
      this.cancelRetry = null;
      cancel?.();
      if (this.serving === account) void this.refreshSaid(reason);
    };
    const cancelTimer = this.deps.schedule(() => fire("retry"), waitMs);
    const cancelUnlock = this.deps.onUnlock?.(() => fire("unlock")) ?? (() => undefined);
    this.cancelRetry = () => {
      cancelTimer();
      cancelUnlock();
    };
  }

  /**
   * A pass for the serving account (none attached: nothing to do), one at a time, and ONE PER
   * BURST of triggers (Seeker): a pass is a dozen awaited steps (a Keystore
   * read, the registry, the token, the mailbox row, caps, the tag table, two Keystore writes), and
   * one wake that found the socket closed set off three triggers within a second — the headless
   * tasks' `background` beside each wake, the reconnect's own — and each queued a WHOLE pass
   * behind the one running: `push.topic_pass` three times in 4 s, six `secure_store.write`s, all
   * while the wake's notification waited. Every pass reads what it acts on when it STARTS
   * (`pass`: the stored state, the serving account, the tokens, the mailbox), so:
   *
   *   - a trigger while a pass is asked for and not started yet JOINS it: that pass will read
   *     everything the trigger could have changed;
   *   - a trigger while a pass RUNS joins it too when it names nothing that pass may have read
   *     before it changed: the same serving account, and not a token change. A keep-alive
   *     (`background`, `foreground`, `retry`) asks "is anything due?", which the running pass
   *     answers as of a moment ago (a registration falls due over days, not seconds);
   *   - a `token` trigger, or a serving account that changed since the running pass took its
   *     account, asks for ONE pass after it (joined by every trigger until it starts): the
   *     running pass may have read the old token or served the old account.
   *
   * MUTATION: every trigger queues its own pass — three triggers in a burst run three passes.
   * MUTATION: a token trigger joins the running pass — a token read before it moved is the one
   * registered, and the new one is registered by nobody until the next keep-alive.
   */
  refresh(reason: RefreshReason): Promise<void> {
    if (this.asked) return this.asked;
    const running = this.running;
    if (running && reason !== "token" && running.account === this.serving) {
      logger.info("push.topic_pass_joined", { reason });
      return running.done;
    }
    const run = this.queue.then(() => {
      // Started: a trigger from here on comes after what this pass reads.
      this.asked = null;
      const account = this.serving;
      if (!account) return undefined;
      const done = this.pass(account, reason);
      this.running = { account, done };
      return done.finally(() => {
        if (this.running?.done === done) this.running = null;
      });
    });
    this.asked = run;
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** `refresh` for the triggers nobody awaits: a failure is said. */
  async refreshSaid(reason: RefreshReason): Promise<void> {
    try {
      await this.refresh(reason);
      // A pass that went through: no retry is owed.
      this.stopRetry();
    } catch (err) {
      // A pass that met the lock waits for the unlock, which runs it again: a state, not a failure.
      if (isDeviceLockWait(err)) logger.info("push.topic_pass_waits_unlock", { reason });
      else logger.warn("push.topic_pass_failed", { reason, error: errText(err) });
      this.retryLater();
    }
  }

  /**
   * `refreshSaid` held to `budgetMs`, for a wake that runs on the platform's clock (the iPhone's
   * 30 s, Android's headless task). Past it the pass is not stopped (nothing can stop it): it
   * goes on while the process lives, and a pass cut short by a suspension is run again from the
   * stored state by the next trigger. Never rejects.
   */
  async refreshWithin(reason: RefreshReason, budgetMs: number): Promise<BoundedRefresh> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<BoundedRefresh>(resolve => {
      timer = setTimeout(() => resolve("unsettled"), budgetMs);
    });
    try {
      const outcome = await Promise.race([
        this.refreshSaid(reason).then(() => "settled" as const),
        bound,
      ]);
      if (outcome === "unsettled") logger.info("push.topic_pass_unsettled", { reason, budgetMs });
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The account a wake's tag names on this phone, or null (`push.tag_unknown`). */
  async accountForTag(tag: string | null): Promise<string | null> {
    const state = parsePushTopicState(await this.deps.state.read());
    return accountOfTag(state, tag, this.deps.now());
  }

  private async pass(account: ServingAccount, reason: RefreshReason): Promise<void> {
    const state = parsePushTopicState(await this.deps.state.read());
    await this.pruneAccounts(state, account.accountId);
    const found = await this.deps.tokens(account.accountId);
    const mailboxId = found ? await account.mailboxId() : null;
    if (!found || !mailboxId) {
      logger.info(found ? "push.topic_no_mailbox" : "push.topic_no_token", { reason });
      // Nothing to register yet; a leave's topics still go, with the caps in stock.
      await this.drainDeletes(state);
      return;
    }
    const entry = this.ensurePair(state, account.accountId, mailboxId, found);
    const tokens = withKnownVoip(found, entry.pair.registered);
    await this.ensureCaps(state);
    await this.register(state, entry, tokens);
    await this.moveRow(state, account, entry, tokens);
    await this.deps.tags.set(tagTable(state, this.deps.now()));
    this.forgetOldPrevious(entry);
    await this.save(state);
    await this.drainDeletes(state);
    logger.info("push.topic_pass", {
      reason,
      accounts: Object.keys(state.accounts).length,
      caps: state.caps.length,
      deleting: state.deleting.length,
    });
  }

  /** A new pair: drawn now, with its rotation's moment. */
  private drawPair(now: number, provider: PushProvider): AccountTopics["pair"] {
    return {
      alert: this.deps.drawSecret(),
      voip: provider === "apns" ? this.deps.drawSecret() : null,
      drawnMs: now,
      rotateAtMs: jittered(now, ROTATE_EVERY_MS, ROTATE_JITTER_MS, this.deps.random()),
      registered: null,
      reregisterAtMs: 0,
    };
  }

  /**
   * Step 1: the serving account's pair. Drawn when it has none, when its mailbox was replaced,
   * and when its rotation is due; a token change keeps it (the same secrets are registered with
   * the new token).
   */
  private ensurePair(
    state: PushTopicState,
    accountId: string,
    mailboxId: string,
    tokens: PushTokens,
  ): AccountTopics {
    const now = this.deps.now();
    const entry = state.accounts[accountId];
    if (!entry) {
      const fresh: AccountTopics = {
        mailboxId,
        pair: this.drawPair(now, tokens.provider),
        named: null,
        previous: null,
      };
      state.accounts[accountId] = fresh;
      logger.info("push.topic_pair_drawn", { why: "first_serve" });
      return fresh;
    }
    const replaced = entry.mailboxId !== mailboxId;
    const due = now >= entry.pair.rotateAtMs;
    if (!replaced && !due) {
      // A provider that gained PushKit (an App Store build's first PushKit token): its secret.
      if (tokens.provider === "apns") entry.pair.voip ??= this.deps.drawSecret();
      return entry;
    }
    const previous = entry.previous;
    if (previous && !previous.queued) {
      // A rotation that never reached the row: the row still names the pair before it, which
      // stays the previous one; the pair it never named is deleted.
      this.queueDeletes(state, entry.pair);
    } else {
      // A previous pair already queued is on the delete list (or deleted): its tags stop mapping
      // early, which only a second rotation within 48 h can do.
      entry.previous = {
        alert: entry.pair.alert,
        voip: entry.pair.voip,
        mailboxId: entry.mailboxId,
        retiredMs: now,
        queued: false,
      };
    }
    entry.pair = this.drawPair(now, tokens.provider);
    entry.mailboxId = mailboxId;
    logger.info("push.topic_pair_drawn", { why: replaced ? "mailbox_replaced" : "rotation" });
    return entry;
  }

  /** Step 2: caps minted when the stock is low. A failed mint is said; the stock left is used. */
  private async ensureCaps(state: PushTopicState): Promise<void> {
    const now = this.deps.now();
    if (!capsLow(state, now)) return;
    try {
      const minted = await this.deps.gateway.mintCaps(CAP_MINT_COUNT, CAP_TTL_SECONDS);
      state.caps.push(...minted);
      await this.save(state);
      logger.info("push.topic_caps_minted", { count: minted.length, stock: state.caps.length });
    } catch (err) {
      logger.warn("push.topic_caps_mint_failed", { error: errText(err), stock: state.caps.length });
    }
  }

  /** One cap out of the stock, saved as spent before its request goes out. */
  private async spendCap(state: PushTopicState, what: string): Promise<string> {
    const cap = takeCap(state, this.deps.now());
    await this.save(state);
    if (!cap) {
      logger.warn("push.topic_no_cap", { what });
      throw new NoTopicCapError(what);
    }
    return cap.token;
  }

  /** Step 3: the pair registered when it is new, the token changed, or the registration is due. */
  private async register(
    state: PushTopicState,
    entry: AccountTopics,
    tokens: PushTokens,
  ): Promise<void> {
    const now = this.deps.now();
    const pair = entry.pair;
    if (sameRegistration(pair.registered, tokens) && now < pair.reregisterAtMs) return;
    if (pair.registered) {
      logger.info("push.topic_reregistered", {
        why: sameRegistration(pair.registered, tokens) ? "due" : "token_changed",
      });
    }
    await this.registerOne(state, pair.alert, "alert", tokens.provider, tokens.token);
    if (tokens.provider === "apns" && pair.voip && tokens.voipToken) {
      await this.registerOne(state, pair.voip, "voip", "apns_voip", tokens.voipToken);
    }
    pair.registered = { ...tokens, atMs: now };
    pair.reregisterAtMs = jittered(now, REGISTER_EVERY_MS, REGISTER_JITTER_MS, this.deps.random());
    await this.save(state);
  }

  /**
   * One topic, shared with the token's other topics. A token that holds 16 already (409) is
   * healed by registering this one without `shared_token`, which evicts every other topic of that
   * token on the gateway: the delete entries of that token have nothing left to delete.
   */
  private async registerOne(
    state: PushTopicState,
    secret: string,
    kind: TopicKind,
    provider: TopicProvider,
    token: string,
  ): Promise<void> {
    const answer = await this.deps.gateway.register(
      await this.spendCap(state, "register"),
      secret,
      provider,
      token,
      true,
    );
    if (answer === "ok") return;
    const healed = await this.deps.gateway.register(
      await this.spendCap(state, "register"),
      secret,
      provider,
      token,
      false,
    );
    if (healed !== "ok") throw new Error("push topic register: the token is still full");
    const before = state.deleting.length;
    state.deleting = state.deleting.filter(d => d.kind !== kind);
    await this.save(state);
    logger.warn("push.topic_token_full_healed", {
      kind,
      deletesDropped: before - state.deleting.length,
    });
  }

  /**
   * Step 4: the serving account's row names its pair. Then, and only then, a replaced pair's
   * secrets go on the delete list.
   */
  private async moveRow(
    state: PushTopicState,
    account: ServingAccount,
    entry: AccountTopics,
    tokens: PushTokens,
  ): Promise<void> {
    const pair = entry.pair;
    const topicId = pushTopicIdOf(pair.alert);
    const named = entry.named;
    if (
      !(
        named?.mailboxId === entry.mailboxId &&
        named.topicId === topicId &&
        named.provider === tokens.provider
      )
    ) {
      await account.pushTopic({
        alert: { topic_id: topicId, provider: tokens.provider },
        voip:
          tokens.provider === "apns" && pair.voip ? { topic_id: pushTopicIdOf(pair.voip) } : null,
        tag: pushTagOf(pair.alert, entry.mailboxId),
      });
      entry.named = { mailboxId: entry.mailboxId, topicId, provider: tokens.provider };
    }
    const previous = entry.previous;
    if (previous && !previous.queued) {
      this.queueDeletes(state, previous);
      previous.queued = true;
    }
    await this.save(state);
  }

  /** A replaced pair is forgotten once its tags stopped mapping (its secrets were queued). */
  private forgetOldPrevious(entry: AccountTopics): void {
    const previous = entry.previous;
    if (previous?.queued && this.deps.now() - previous.retiredMs >= PREVIOUS_KEPT_MS) {
      entry.previous = null;
    }
  }

  private queueDeletes(state: PushTopicState, pair: { alert: string; voip: string | null }): void {
    const add = (d: PendingDelete) => {
      if (!state.deleting.some(x => x.secret === d.secret)) state.deleting.push(d);
    };
    add({ secret: pair.alert, kind: "alert" });
    if (pair.voip) add({ secret: pair.voip, kind: "voip" });
  }

  /** An account's entry goes: its pair (and a replaced pair not yet queued) to the delete list. */
  private retireEntry(state: PushTopicState, accountId: string, entry: AccountTopics): void {
    this.queueDeletes(state, entry.pair);
    if (entry.previous && !entry.previous.queued) this.queueDeletes(state, entry.previous);
    delete state.accounts[accountId];
  }

  /** The entries of accounts no longer on this phone go: their tags must not map. */
  private async pruneAccounts(state: PushTopicState, servingId: string): Promise<void> {
    const listed = await this.deps.accountsOnPhone();
    if (listed === null) {
      logger.info("push.topic_accounts_untellable", {});
      return;
    }
    const onPhone = new Set([...listed, servingId]);
    const gone = Object.keys(state.accounts).filter(id => !onPhone.has(id));
    if (gone.length === 0) return;
    for (const id of gone) this.retireEntry(state, id, state.accounts[id]);
    await this.save(state);
    logger.info("push.topic_accounts_pruned", { count: gone.length });
  }

  /**
   * Step 6: each secret on the delete list, one cap each, oldest cap first. Removed or already
   * gone: off the list. The first refusal stops the run (a gateway that refuses would only burn
   * the stock); what is left waits for the next pass, said.
   */
  private async drainDeletes(state: PushTopicState): Promise<void> {
    while (state.deleting.length > 0) {
      const next = state.deleting[0];
      const cap = takeCap(state, this.deps.now());
      if (!cap) {
        await this.save(state);
        logger.info("push.topic_deletes_waiting", { count: state.deleting.length });
        return;
      }
      await this.save(state);
      try {
        const answer = await this.deps.gateway.remove(cap.token, next.secret);
        logger.info("push.topic_deleted", { kind: next.kind, answer });
      } catch (err) {
        logger.warn("push.topic_delete_failed", {
          error: errText(err),
          left: state.deleting.length,
        });
        return;
      }
      state.deleting = state.deleting.filter(d => d.secret !== next.secret);
      await this.save(state);
    }
  }

  private save(state: PushTopicState): Promise<void> {
    return this.deps.state.write(JSON.stringify(state));
  }
}
