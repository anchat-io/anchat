/**
 * The mailbox puller: this device's deposits, read on the
 * credential socket.
 *
 * REGISTER once the device serves the account (live, and a member of its
 * roster): before that nobody deposits to it. `mailbox.register` answers the
 * device's mailbox, kept in `mailbox_state`.
 *
 * PULL on a wake (`user/<uid>/mailbox`), on connect, on foreground, on a push,
 * and every minute while in the foreground with no wake — a missed wake costs at
 * most that. One pull at a time; a reason arriving while one runs makes it run
 * once more, never twice in parallel. A pull reads pages while the server says
 * there are more, each settled by the pipeline.
 *
 * ACK AFTER THE COMMIT, SELECTIVELY. The cursor moves, in its own
 * transaction, only over what the page settled — applied, dropped by name, kept
 * opened, or HELD: a deposit this device cannot judge yet stays on the server.
 * Only then is the server told: `mailbox.ack {after_seq, through_seq, held,
 * release}` deletes the window (acked_through, cursor] but the held seqs this
 * device's waits name, plus the held deposits it has since settled (releases).
 * `acked_through` moves when the server answered. A failure before the commit
 * acknowledges nothing: the deposits come again and dedup on their event's id.
 * An ack lost on the way is sent again at the next pull: it is idempotent. A
 * held deposit never stops the page: the cursor moves over it. The ack names the
 * mailbox its window was read from (`mailbox_id`): one for a replaced mailbox is
 * refused by name (MAILBOX_REPLACED) and deletes nothing.
 *
 * RELEASES RIDE THE ORDINARY ACK. What a retry pass settled of the
 * held deposits is sent with the next pull's ack, never by an ack of its own right
 * after the pass: an ack seconds after a roster review would tie the released
 * seqs to that review's sender.
 *
 * HELD DEPOSITS ARE READ AGAIN BY SEQ (`readHeld`, `mailbox.pull {seqs}`) when
 * the pipeline asks one again; the answer names what the mailbox no longer
 * holds (`missing`, below `pruned_below`: pruned).
 *
 * A LOSS IS NAMED. A page whose `pruned_below` lies past the cursor means
 * deposits were pruned before this device read them (a phone away more than
 * the 30-day retention): stored as MAILBOX_DEPOSITS_LOST with the positions,
 * said in the log, raised once as a device-wide notice, and the cursor moves
 * past them. Never a silent empty page.
 */

import { startupMark } from "@/infrastructure/startup/startupMark";
import { MAILBOX_PULL } from "@/config/deliveryTiming";
import {
  ACK_MAX_LISTED,
  type DepositWaitingRepository,
} from "@/data/repositories/DepositWaitingRepository";
import type {
  MailboxLoss,
  MailboxStateRepository,
} from "@/data/repositories/MailboxStateRepository";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { isInterruption } from "@/infrastructure/sync/suspension";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import type { DepositPipeline, HeldRead, PulledDeposit } from "./depositPipeline";
import { wakeMark } from "@/infrastructure/notify/wakeMark";
import type { MailboxCatchUp } from "./mailboxCatchUp";

/** The emitter topic of a named loss: the device-wide notice reads it. */
export const MAILBOX_DEPOSITS_LOST = "mailbox_deposits_lost";

/** The account topic a deposit wakes. */
export function mailboxWakeTopic(userId: string): string {
  return `user/${userId}/mailbox`;
}

export type PullReason =
  | "wake"
  | "connect"
  | "foreground"
  | "interval"
  | "push"
  | "register"
  /** The signed-prekey purge's proof asks the mailbox read to its end (`SignedPrekeyKeeper`). */
  | "purge"
  /** A waiting deposit opened late (its key or roster arrived): told as a pull's are. */
  | "retry"
  /**
   * A ring this device learned of only after it was over: its missed-call notice waits for a read
   * of the mailbox, which may bring a sibling's `calls.seen` (`noticeLateMissedCall`).
   */
  | "late_ring"
  /**
   * A ring the caller's ring end stopped here waits for the account's word (`call.ring-word`,
   * `CallManager.awaitRingEndWord`): a pull now, not the quiet wake iOS may hold back.
   */
  | "ring_word"
  /** A page stopped at an empty door pool while the first doors were coming; they landed. */
  | "doors";

/**
 * How the first read of the mailbox after `onNextRead` ended: `read` to its tip, `failed` (the
 * pull threw or a page stopped short), or `stopped` with the puller.
 */
export type MailboxReadOutcome = "read" | "failed" | "stopped";

interface PullPage {
  mailbox_id: string;
  deposits: PulledDeposit[];
  pruned_below: number;
  next_seq: number;
  more: boolean;
}

export interface MailboxPullerDeps {
  rpc: Pick<RpcClient, "invoke">;
  /**
   * The account socket connected again (a `connect` pull): the network is back, so what the
   * door sockets counted against their doors during the outage is forgotten
   * (`DoorSocketPool.networkBack`).
   */
  networkBack: () => void;
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  state: MailboxStateRepository;
  /**
   * `lastPageMeasure`: what the page just settled cost (`mailbox.page_read`); a pipeline that does
   * not measure leaves every field of it null, never zero.
   */
  pipeline: Pick<DepositPipeline, "processPage" | "serverAnswered"> &
    Partial<Pick<DepositPipeline, "lastPageMeasure" | "pullRunBegan" | "retryWaiting">>;
  /** The app's state when a page is read (`AppState.currentState`); absent: null in the log. */
  appState?: () => string;
  /** The held seqs of an ack's window, and the releases owed. */
  waiting: Pick<
    DepositWaitingRepository,
    "heldInWindow" | "releasesOwed" | "releasesSent" | "releasesDue" | "wokenHeldCount"
  >;
  /**
   * The public half of this device's peek key (iPhone notification extension),
   * sent with every `mailbox.register`: the server stores it when it differs, so a
   * mailbox registered before this build gets its key at the next serve.
   */
  peekPublicKey: () => Promise<string>;
  emitter: { emit(topic: string, payload?: Record<string, unknown>): void };
  /**
   * What a pull lays in is told (`openedTeller.ts`): `before` any page
   * is read, `after` each page committed — for EVERY reason a pull runs.
   */
  told?: {
    before(): Promise<void>;
    after(reason: PullReason): Promise<void>;
    /**
     * Inside the transaction that moves the cursor over a page: what the page owes is
     * judged with that transaction's reads, so `after` posts with no read of its own.
     */
    inCommit?(tx: Tx): Promise<void>;
  };
  /**
   * The mailbox was read to its end: everything deposited for this device before the pull began
   * is here, opened or waiting by name (the retry barrier's `mailbox-drained`, which says when a
   * message that stayed shut may be asked for again). `startedAtIso` is when the pull BEGAN: a
   * fact finished at the end would claim deposits that arrived while it ran. Absent where nothing
   * asks (the headless pull of a push).
   */
  drained?: (startedAtIso: string) => Promise<void>;
  /**
   * The retry passes the pages asked for, settled (`WiredDelivery.passesSettled`): a read waiter
   * (`onNextRead`) hears "read" only after them, as a deposit a page held for a pass (a sibling's
   * `calls.seen` among them) is applied there. Absent: heard at the tip.
   */
  passesSettled?: () => Promise<void>;
  /**
   * The mailbox's catch-up (`mailboxCatchUp.ts`): told what each page said of the tip (`more`),
   * and that the run ended. Absent where nothing shows it (the headless pull of a push).
   */
  catchUp?: Pick<MailboxCatchUp, "pullBehind" | "heldWoken" | "pageSettling">;
  now?: () => number;
  pageLimit?: number;
  acksPerPull?: number;
  foregroundIntervalMs?: number;
  /**
   * Start-up upkeep's order (`ArrivalsFirst`): a pull at the register, a connect or a return to
   * the foreground holds upkeep while it runs. Absent: nothing is held.
   */
  arrivals?: { hold(why: "pull"): () => void };
  /**
   * The first round of a `pull("register")` ended: the first page this device read after it was
   * asked was stored (its cursor committed, the lists let go), or its first answer brought
   * nothing, or that pull ended or failed first. Called once per such pull, by whichever run
   * read the page. It holds nothing and delays nothing: the group log starts on it.
   */
  firstRoundEnded?: () => void;
}

/** A deposit's id as the server keeps it: 32 lowercase hex. */
const DEPOSIT_ID = /^[0-9a-f]{32}$/;

function readDeposits(deposits: unknown[]): void {
  for (const d of deposits as Array<Partial<PulledDeposit> | null>) {
    if (
      !d ||
      typeof d.seq !== "number" ||
      typeof d.blob !== "string" ||
      typeof d.deposited_min !== "number" ||
      !["contact", "intro", "qr"].includes(d.door_kind as string) ||
      // MUTATION: not required — a declined ring's deposit is found by nothing.
      typeof d.deposit_id !== "string" ||
      !DEPOSIT_ID.test(d.deposit_id)
    ) {
      throw new Error("mailbox.pull answered a deposit of another shape");
    }
  }
}

function readHeldPage(raw: unknown, asked: readonly number[]): HeldRead {
  const p = raw as Partial<HeldRead> | null;
  if (
    !p ||
    typeof p.mailbox_id !== "string" ||
    !Array.isArray(p.deposits) ||
    !Array.isArray(p.missing) ||
    !p.missing.every(s => typeof s === "number" && asked.includes(s)) ||
    typeof p.pruned_below !== "number" ||
    typeof p.more !== "boolean"
  ) {
    throw new Error("mailbox.pull answered a held read of another shape");
  }
  readDeposits(p.deposits);
  if (!p.deposits.every(d => asked.includes(d.seq))) {
    throw new Error("mailbox.pull answered a deposit it was not asked for");
  }
  return p as HeldRead;
}

function readPage(raw: unknown): PullPage {
  const p = raw as Partial<PullPage> | null;
  if (
    !p ||
    typeof p.mailbox_id !== "string" ||
    !Array.isArray(p.deposits) ||
    typeof p.pruned_below !== "number" ||
    typeof p.next_seq !== "number" ||
    typeof p.more !== "boolean"
  ) {
    throw new Error("mailbox.pull answered a page of another shape");
  }
  readDeposits(p.deposits);
  return p as PullPage;
}

export class MailboxPuller {
  private inFlight: Promise<void> | null = null;
  /** The start's timeline: the first page pulled and committed, and the tip, are marked once. */
  private firstPagePulled = false;
  private firstPageCommitted = false;
  private reachedTip = false;
  /** A `pull("register")` waits for its first round (`firstRoundEnded`). */
  private roundOwed = false;
  private rerun = false;
  /** The reason the pull joined while one ran runs under. */
  private rerunReason: PullReason = "retry";
  private stopped = false;
  private interval: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  /** `mailbox.pull` page requests sent so far: a read waiter counts from the one it saw last. */
  private pageFetches = 0;
  /** Who waits for the next read to the tip, with the page fetch count when they asked. */
  private readonly readWaiters = new Map<(outcome: MailboxReadOutcome) => void, number>();

  constructor(private readonly deps: MailboxPullerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The device serves the account: its mailbox, registered (idempotent on the server). */
  async register(): Promise<string> {
    const answer = (await this.deps.rpc.invoke("mailbox.register", {
      peek_pub: await this.deps.peekPublicKey(),
    })) as { mailbox_id?: unknown };
    const mailboxId = answer?.mailbox_id;
    if (typeof mailboxId !== "string" || !/^[0-9a-f]{32}$/.test(mailboxId)) {
      throw new Error("mailbox.register answered no mailbox id");
    }
    await this.deps.db.runInTransaction(tx => this.deps.state.register(tx, mailboxId, this.now()));
    logger.info("mailbox.registered", {});
    return mailboxId;
  }

  /** Pull now; a pull already running runs once more instead. */
  pull(reason: PullReason): Promise<void> {
    // MUTATION: not told — a door's outage failures outlive the outage and a healthy door is
    //   closed for them once a sibling opens.
    if (reason === "connect") this.deps.networkBack();
    if (reason === "register" && this.deps.firstRoundEnded) {
      this.roundOwed = true;
      // The backstop: a pull that ends or fails before any page (unregistered, the mailbox
      // moved, the first request failed) still ends the round.
      // MUTATION: no backstop — a failed first pull never starts the group log.
      const ended = () => this.endRound();
      return this.startHeld(reason).then(ended, err => {
        ended();
        throw err;
      });
    }
    if (reason !== "register" && reason !== "connect" && reason !== "foreground") {
      return this.start(reason, () => this.pullAll(reason));
    }
    return this.startHeld(reason);
  }

  /** The round a `pull("register")` waits for ended: said once. */
  private endRound(): void {
    if (!this.roundOwed) return;
    this.roundOwed = false;
    this.deps.firstRoundEnded?.();
  }

  /** A pull of the messages people wait on: upkeep's hold for its run. */
  private startHeld(reason: PullReason): Promise<void> {
    // The messages people wait on: upkeep that asks for the database waits until this read
    // ends (or its bound).
    // MUTATION: no hold — the first page's transactions queue behind upkeep's on the lane.
    return this.start(reason, async () => {
      const end = this.deps.arrivals?.hold("pull");
      try {
        await this.pullAll(reason);
      } finally {
        end?.();
      }
    });
  }

  /**
   * The held deposits at `seqs` (ascending, of this device's current mailbox), read again from
   * the server. A read, not a pull: it moves nothing and runs beside one.
   */
  async readHeld(seqs: readonly number[]): Promise<HeldRead> {
    return readHeldPage(await this.deps.rpc.invoke("mailbox.pull", { seqs: [...seqs] }), seqs);
  }

  /**
   * `then` hears how the first read of the mailbox to its tip whose LAST page was asked for after
   * this call ended, or the first failure. A page asked for before it may not hold what was
   * deposited just before this call; one asked for after holds everything deposited until then.
   * A pull of a device not registered yet reads nothing and settles no waiter. Answers how to stop
   * waiting. Nothing is pulled for it: the caller asks for a pull when it wants one.
   * MUTATION: settled by a page asked for before the call — a sibling's `calls.seen` deposited
   *   just before is not read, and the notice it would have stopped is posted.
   */
  onNextRead(
    then: (outcome: MailboxReadOutcome) => void,
    opts: { orRunning?: boolean } = {},
  ): () => void {
    if (this.stopped) {
      then("stopped");
      return () => undefined;
    }
    // `orRunning`: the asker learned what it waits about FROM the pull that runs (a ring on one of
    // its pages): that pull's tip is enough — what came after the ring in the mailbox is read by it,
    // and the account's own deposits settle first in a page.
    this.readWaiters.set(then, opts.orRunning && this.inFlight ? 0 : this.pageFetches);
    return () => {
      this.readWaiters.delete(then);
    };
  }

  /** The waiters a read settles: all on a failure; on a read, those that asked before `fetchNo`. */
  private settleReadWaiters(outcome: MailboxReadOutcome, fetchNo?: number): void {
    const settled: Array<(outcome: MailboxReadOutcome) => void> = [];
    for (const [then, since] of [...this.readWaiters]) {
      if (fetchNo !== undefined && since >= fetchNo) continue;
      this.readWaiters.delete(then);
      settled.push(then);
    }
    if (settled.length === 0) return;
    if (outcome !== "read" || !this.deps.passesSettled) {
      for (const then of settled) then(outcome);
      return;
    }
    // A read is heard after the retry passes its pages asked for, never awaited by the pull itself.
    // MUTATION: heard at the tip — a `calls.seen` held for a pass applies after the notice posts.
    void this.deps.passesSettled().then(
      () => settled.forEach(then => then("read")),
      () => settled.forEach(then => then("failed")),
    );
  }

  /** One run at a time: a call while one runs makes it pull once more, never twice in parallel. */
  private start(reason: PullReason, first: () => Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight) {
      this.rerun = true;
      this.rerunReason = reason;
      return this.inFlight;
    }
    const run = (async () => {
      try {
        this.rerun = false;
        await first();
        while (this.rerun && !this.stopped) {
          this.rerun = false;
          await this.pullAll(this.rerunReason);
        }
      } catch (err) {
        // A read that failed tells its waiters so: they do not wait out their bound for a pull
        // that may not come again soon.
        this.settleReadWaiters("failed");
        throw err;
      } finally {
        this.inFlight = null;
        // The run ended (at the tip, stopped short, failed or stopped): no pull is catching up.
        // MUTATION: not told — a pull stopped short by the network leaves "Updating…" up for good.
        this.deps.catchUp?.pullBehind(false);
        // Nor is any page being settled: the lists are never left held.
        this.deps.catchUp?.pageSettling(false);
      }
    })();
    this.inFlight = run;
    return run;
  }

  /** The app came to the foreground (pull, and every minute) or left it (stop the minute). */
  setForeground(foreground: boolean): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    if (!foreground || this.stopped) return;
    this.interval = setInterval(
      () => void this.pullSaid("interval"),
      this.deps.foregroundIntervalMs ?? MAILBOX_PULL.foregroundIntervalMs,
    );
  }

  /** A pull whose failure is said, for the triggers nobody awaits. */
  async pullSaid(reason: PullReason): Promise<void> {
    try {
      await this.pull(reason);
    } catch (err) {
      // Cut off by the app's suspension: said at info, the next pull runs it again.
      if (isInterruption(err)) {
        logger.info("mailbox.pull_failed", { reason, interrupted: true });
        return;
      }
      logger.warn("mailbox.pull_failed", {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.setForeground(false);
    await this.inFlight?.catch(() => undefined);
    this.settleReadWaiters("stopped");
  }

  private async pullAll(reason: PullReason): Promise<void> {
    const state = (await this.deps.state.current()) ?? null;
    if (!state) {
      // Not registered yet: the device does not serve the account, or the
      // register has not run. Said, and nothing read.
      logger.info("mailbox.pull_unregistered", { reason });
      return;
    }
    let after = state.after_seq;
    const mailboxId = state.mailbox_id;
    const startedAtIso = new Date(this.now()).toISOString();
    // The acks this pull may still send, across all its pages.
    const acks = { left: this.deps.acksPerPull ?? MAILBOX_PULL.acksPerPull, windowAcked: false };
    await this.deps.told?.before();
    // A new run: a sender whose doors did not answer in the last may answer now.
    this.deps.pipeline.pullRunBegan?.();
    for (;;) {
      if (this.stopped) return;
      const pullAt = this.now();
      const fetchNo = ++this.pageFetches;
      const page = readPage(
        await this.deps.rpc.invoke("mailbox.pull", {
          after_seq: after,
          limit: this.deps.pageLimit ?? MAILBOX_PULL.pageLimit,
        }),
      );
      const pullMs = this.now() - pullAt;
      // The server answered: an ask for a held deposit's sender made now is made connected.
      this.deps.pipeline.serverAnswered();
      // More pages behind this one: the pull is not at the tip. The last page lowers it only
      // once its cursor committed (below): it is still being laid in until then.
      // MUTATION: not told — a backlog of a hundred pages is read with nothing on screen.
      if (page.more) this.deps.catchUp?.pullBehind(true);
      if (page.mailbox_id !== mailboxId) {
        // The server's mailbox for this device is another one (the account's
        // mailboxes were purged and it was registered again): take it, from its start.
        logger.warn("mailbox.moved", {});
        await this.deps.db.runInTransaction(tx =>
          this.deps.state.register(tx, page.mailbox_id, this.now()),
        );
        this.rerun = true;
        this.rerunReason = reason;
        return;
      }
      if (page.pruned_below > after + 1) {
        const loss: MailboxLoss = { from: after + 1, to: page.pruned_below - 1 };
        await this.deps.db.runInTransaction(tx =>
          this.deps.state.recordLoss(tx, mailboxId, loss, page.pruned_below),
        );
        logger.warn("mailbox.deposits_lost", { from: loss.from, to: loss.to });
        this.deps.emitter.emit(MAILBOX_DEPOSITS_LOST, { from: loss.from, to: loss.to });
        after = loss.to;
      }
      const fresh = page.deposits.filter(d => d.seq > after);
      // The start's timeline (`startupMark`): the first page that brought something.
      if (fresh.length > 0 && !this.firstPagePulled) {
        this.firstPagePulled = true;
        startupMark("first_page_pulled");
      }
      const processAt = this.now();
      // The lists hold their re-reads while the page is settled, and read once at its end (its
      // cursor committed below): a one-page backlog is no catch-up and showed one by one.
      if (fresh.length > 0) this.deps.catchUp?.pageSettling(true);
      let settled: number | null = null;
      // Lowered once the page and its cursor committed (and the catch-up was judged), or when
      // either failed; the run's own `finally` is the backstop.
      try {
        settled = fresh.length > 0 ? await this.deps.pipeline.processPage(mailboxId, fresh) : null;
        // Every page that brought something, whatever pulled it (a wake, the minute,
        // the foreground): the receiver's half of a delivery's time, beside the
        // sender's `delivery.row_settled`.
        if (fresh.length > 0) {
          // Where the page's time went. A step nobody measured is null, never 0.
          const cost = this.deps.pipeline.lastPageMeasure?.() ?? null;
          logger.info("mailbox.page_read", {
            reason,
            deposits: fresh.length,
            pull_ms: pullMs,
            process_ms: this.now() - processAt,
            keys_ms: cost?.keys_ms ?? null,
            open_ms: cost?.open_ms ?? null,
            proof_ms: cost?.proof_ms ?? null,
            sender_ms: cost?.sender_ms ?? null,
            tx_wait_ms: cost?.tx_wait_ms ?? null,
            tx_ms: cost?.tx_ms ?? null,
            retry_pass_running: cost?.retry_pass_running ?? null,
            app_state: this.deps.appState?.() ?? null,
          });
        }
        if (settled !== null && settled > after) {
          const through = settled;
          // What the page owes is judged in the cursor's own transaction: one turn on the
          // write lane for both, and the post after the commit needs none.
          // MUTATION: judged outside it — each of the teller's reads waits its own turn on the lane.
          // `told.inCommit` MUST stay read-only and must never open history (no `openHistory`, no
          // key read that can meet the lock): it runs inside this transaction, and a throw there
          // rolls the cursor's advance back — the page is read again, and nothing is acknowledged.
          await this.deps.db.runInTransaction(async tx => {
            await this.deps.state.advance(tx, mailboxId, through);
            await this.deps.told?.inCommit?.(tx);
          });
          after = settled;
          // The wake's timeline (`wakeMark`): the page's rows and its cursor committed.
          wakeMark("first_page_committed");
          if (!this.firstPageCommitted) {
            this.firstPageCommitted = true;
            startupMark("first_page_committed");
          }
        }
        // At the tip, the page laid in: the pull is caught up. Woken held rows left (senders that
        // became readable): the held half is raised BEFORE the pull's falls and their pass started,
        // so the fact never falls between the tip and the pass that follows it (the list would
        // re-read once at the tip and again after the pass).
        // MUTATION: lowered before the page settled — "Updating…" clears and the list's order flips
        //   while the last page is still being laid in.
        // MUTATION: the held half raised by the pass alone — the list re-reads twice.
        if (!page.more) {
          if (this.deps.catchUp && (await this.deps.waiting.wokenHeldCount()) > 0) {
            this.deps.catchUp.heldWoken(true);
            void this.deps.pipeline.retryWaiting?.().catch(err =>
              logger.warn("mailbox.retry_after_tip_failed", {
                error: err instanceof Error ? err.name : "unknown",
              }),
            );
          }
          this.deps.catchUp?.pullBehind(false);
        }
      } finally {
        this.deps.catchUp?.pageSettling(false);
      }
      // A page stored (or an answer that brought nothing): the start's first round ended.
      // MUTATION: at the pull's end — the group log waits for the whole catch-up.
      this.endRound();
      // Every pass, not only one that read deposits: a telling that failed
      // (a post refused) is owed again by the next pull, which reads none.
      await this.deps.told?.after(reason);
      await this.acknowledgeOwed(acks);
      const stoppedShort =
        settled === null ? fresh.length > 0 : settled < fresh[fresh.length - 1].seq;
      // A page the pipeline stopped short on is read again at the next pull,
      // not now: what stopped it (the network, a failed transaction) is not
      // over in a moment.
      if (stoppedShort) {
        this.settleReadWaiters("failed");
        return;
      }
      if (!page.more) {
        // The start's timeline: read to the tip, every page committed.
        if (!this.reachedTip) {
          this.reachedTip = true;
          startupMark("pull_at_tip");
        }
        // Read to the tip, every page committed: what this page's request could see is here.
        this.settleReadWaiters("read", fetchNo);
        await this.deps.drained?.(startedAtIso);
        return;
      }
    }
  }

  /**
   * The acks owed, sent: the window (acked_through, cursor] but its held seqs, cut
   * into consecutive acks of at most `ACK_MAX_LISTED` held each, and the releases owed at or below
   * each ack's `after_seq`, 128 an ack. Each names the mailbox its window was read from. Each
   * answered ack moves `acked_through` and forgets its releases in one transaction. At most
   * `MAILBOX_PULL.acksPerPull` a PULL (`budget`, shared by its pages); the rest is said and waits
   * for the next pull. A window of a mailbox the server has replaced is refused MAILBOX_REPLACED:
   * said, and left — the next page read takes the new mailbox from its start.
   * MUTATION: the held list read for the whole mailbox instead of the window — a flood of held
   *   deposits from one sender makes every ack carry them all, past the server's bound.
   * MUTATION: the budget counted per call — a pull of ten pages sends eighty acks.
   *
   * RELEASES RIDE A WINDOW: an ack that names no window (releases alone) is sent only
   * in a pull that has already acknowledged a window, so the released seqs leave with deposits the
   * server just handed out, at a moment the server already sees (a deposit's arrival and its
   * pull), never on their own a minute after the pass that made them due. A device that receives
   * nothing keeps its releases owed until something comes; the server keeps those deposits
   * meanwhile (inside the retention, and counted against the door's and the mailbox's bounds).
   * MUTATION: a release-only ack on every pull — the foreground minute's pull sends the seqs a
   *   roster review released, alone, within a minute of the review.
   *
   * RELEASES THAT PILE UP LEAVE ALONE: past `MAILBOX_PULL.releasesAloneAtCount`
   * owed, or once the oldest owed is `releasesAloneAfterMs` old, a pull with no window sends them
   * (`mailbox.releases_alone`), within the pull's ack budget.
   * MUTATION: never alone — a door full of deposits this device settled stays shut to its own
   *   sender on a quiet device until other traffic or the 30-day prune.
   */
  private async acknowledgeOwed(budget: { left: number; windowAcked: boolean }): Promise<void> {
    for (;;) {
      const state = await this.deps.state.current();
      if (!state) return;
      const { mailbox_id: mailboxId, acked_through: acked, after_seq: cursor } = state;
      let through = cursor;
      let held: number[] = [];
      if (cursor > acked) {
        held = await this.deps.waiting.heldInWindow(mailboxId, acked, cursor, ACK_MAX_LISTED + 1);
        if (held.length > ACK_MAX_LISTED) {
          // More held than one ack lists: this ack ends just before the first it cannot list.
          through = held[ACK_MAX_LISTED] - 1;
          held = held.slice(0, ACK_MAX_LISTED);
        }
      }
      const after = through > acked ? acked : through;
      const window = through > acked;
      // Releases alone behind a window this pull acknowledged, or when they piled up.
      if (!window && !budget.windowAcked) {
        if (after < 1) return;
        const due = await this.deps.waiting.releasesDue(mailboxId, after);
        const aged =
          due.oldestMs !== null && this.now() - due.oldestMs >= MAILBOX_PULL.releasesAloneAfterMs;
        if (due.count < MAILBOX_PULL.releasesAloneAtCount && !aged) return;
        logger.info("mailbox.releases_alone", { count: due.count, aged });
      }
      const release =
        after >= 1 ? await this.deps.waiting.releasesOwed(mailboxId, after, ACK_MAX_LISTED) : [];
      if (!window && release.length === 0) return;
      if (budget.left <= 0) {
        logger.info("mailbox.acks_deferred", { acked_through: acked, cursor });
        return;
      }
      budget.left--;
      try {
        await this.deps.rpc.invoke("mailbox.ack", {
          mailbox_id: mailboxId,
          after_seq: after,
          through_seq: through,
          held,
          release,
        });
      } catch (err) {
        // MUTATION: thrown as any failure — a replaced mailbox fails every pull before its page
        //   read could take the new one.
        // Matched as text, as the delivery plane's codes are (`DepositScheduler`).
        const code: string | undefined = err instanceof RpcError ? err.code : undefined;
        if (code === "MAILBOX_REPLACED") {
          logger.warn("mailbox.ack_mailbox_replaced", {});
          return;
        }
        throw err;
      }
      await this.deps.db.runInTransaction(async tx => {
        await this.deps.state.acknowledged(tx, mailboxId, through);
        await this.deps.waiting.releasesSent(tx, mailboxId, release);
      });
      if (window) budget.windowAcked = true;
    }
  }
}
