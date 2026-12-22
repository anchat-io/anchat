import { startupMark } from "@/infrastructure/startup/startupMark";

/**
 * The order a device starts serving its account in: the account records' first listing
 * commits, THEN the mailbox is registered; then the door pool's fill is started and the
 * mailbox first pulled, side by side.
 *
 * Why the pull must not go first: the listing lays the account's DM conversations (a device
 * added to the account holds no own copy of the requests and accepts that drew them,
 * `layDmFromRecord`), and the DM event applier drops for good a deposit about a conversation
 * this device does not hold (`DM_UNKNOWN_CONVERSATION`, `dmEventApplier.ts`). Seen on
 * phones: the XR, admitted as a new device of the Pixel's account, pulled its waiting receipts
 * before its listing and dropped them; the chats came minutes later.
 *
 * Why the fill follows the register: a sibling reads a device's pool record as "this device
 * has a mailbox" and hands it the account's groups and profile root then. A fill beside the
 * register could lay that record before the mailbox exists, and the sibling would seal to a
 * mailbox nobody reads yet. For a device registered before, the order costs nothing.
 *
 * Why the fill is not awaited: it is one answer of the server, and the first pull is the
 * person's messages. Neither waits for the other: a deposit that needs a door while the pool is
 * still filling stops its page by name, and the doors' landing pulls again
 * (`DepositPipeline.takeStoppedForDoors`). A fill that fails never fails or delays this run: its
 * own schedule tries again.
 *
 * A listing or a register that fails throws here, before any fill or pull: the serving run
 * fails, and the next serving run lists again (`ensureListed` forgets a failed listing).
 * Nothing waits in between: an unregistered device has no mailbox to pull
 * (`MailboxPuller.pullAll` reads none).
 */
export async function serveInOrder(deps: {
  records: { listFirst(): Promise<void> };
  delivery: { register(): Promise<void>; firstPull(): Promise<void> };
  /** Starts the pool's fill: never awaited, never throws. */
  doors: { fill(): void };
}): Promise<void> {
  await deps.records.listFirst();
  startupMark("records_listed");
  await deps.delivery.register();
  startupMark("registered");
  // MUTATION: the fill started before the register — a new device's pool record reaches its
  // siblings before its mailbox exists.
  deps.doors.fill();
  await deps.delivery.firstPull();
}

/**
 * Arrived messages are opened and stored before start-up upkeep asks for the database.
 *
 * At an account's start the first pull ran while everything the start and the admission began
 * was writing too: profile passes, the keyring, reconciles, retries, prekey upkeep. The write
 * connection is one FIFO lane, so each of the pull's transactions waited behind dozens of
 * upkeep turns. The order is made here, BEFORE the lane, by who may ask for a turn: upkeep's
 * kicks go through `after`, and run once no read of the mailbox is expected or running. The
 * lane itself stays FIFO; no class of writes goes first on it.
 *
 * Every hold is bounded, ONE BOUND AN EPISODE: the deadline is set when a hold is taken while
 * none stands, and every hold taken while one stands ends at that same deadline. So upkeep
 * waits `boundMs` at most from the first hold, whichever pull takes over, and a pull that never
 * ends cannot stop it for the session. A `pull` hold ends every `expected` one (the read it
 * stood for has begun). `dispose` drops what is queued: the stack is closing.
 *
 * What waits here is only work nobody sees (the one-time prekeys' upkeep, the clean-ups of
 * local rows): every repair of what a person sees runs as it always did, beside the pull.
 */
export class ArrivalsFirst {
  private readonly holds = new Map<number, { why: "expected" | "pull"; end: () => void }>();
  private nextId = 0;
  private queued: Array<() => void> = [];
  private disposed = false;
  /** The episode's one deadline: set by the first hold, ended with the last. */
  private episode: { cancel: () => void } | null = null;

  constructor(
    private readonly deps: {
      /** The stack's timer (`InfraLifetime.after`): nothing fires once the stack closes. */
      after(ms: number, fn: () => void): () => void;
      boundMs: number;
      /** The last hold ended: upkeep is released (the start-up mark). */
      released?: () => void;
    },
  ) {}

  /**
   * A read of the mailbox people wait on is expected or running. Returns its end (idempotent).
   * Ends by itself at the episode's bound. A `pull` hold ends every `expected` one.
   */
  hold(why: "expected" | "pull"): () => void {
    if (this.disposed) return () => undefined;
    const id = this.nextId++;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      this.holds.delete(id);
      if (this.holds.size === 0) {
        this.episode?.cancel();
        this.episode = null;
        this.release();
      }
    };
    this.holds.set(id, { why, end });
    // MUTATION: no bound — a pull that never ends holds upkeep for the whole session.
    // MUTATION: a bound for each hold — a pull taking over from the expected hold holds
    //   upkeep for twice the bound.
    if (!this.episode) {
      this.episode = {
        cancel: this.deps.after(this.deps.boundMs, () => {
          this.episode = null;
          for (const h of [...this.holds.values()]) h.end();
        }),
      };
    }
    // The read an `expected` hold stood for has begun: ended once this hold stands, so upkeep
    // is never released between the two.
    // MUTATION: ended before this hold is taken — upkeep runs the moment the pull begins.
    if (why === "pull") {
      for (const h of [...this.holds.values()]) if (h.why === "expected") h.end();
    }
    return end;
  }

  /**
   * Run `work` once no read of the mailbox is expected or running. Decided on the next macrotask,
   * so every listener of the same event has taken its hold by then: no hold, it runs then; else
   * when the last hold ends, in the order asked.
   */
  after(work: () => void): void {
    if (this.disposed) return;
    this.deps.after(0, () => {
      if (this.disposed) return;
      if (this.holds.size === 0) work();
      else this.queued.push(work);
    });
  }

  /** The stack closes: what is queued is dropped, never run; the holds' timers end. */
  dispose(): void {
    this.disposed = true;
    this.queued = [];
    for (const h of [...this.holds.values()]) h.end();
  }

  private release(): void {
    if (this.disposed) return;
    this.deps.released?.();
    const work = this.queued;
    this.queued = [];
    for (const w of work) w();
  }
}
