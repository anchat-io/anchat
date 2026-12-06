/**
 * What a mailbox pull laid in is told to the person, whichever pull it was
 * (Android).
 *
 * The notification used to belong to the TRIGGER: only a pull started by a wake
 * or a push while the app was behind posted. A pull started for any other
 * reason (the connect, the minute, the foreground pull still running when the
 * person left the app) laid the same rows in and told nobody, and the wake that
 * followed found nothing new (a request arrived with the app
 * just put behind, and no notification).
 *
 * So it belongs to the ROWS: one running mark for the stack, moved forward
 * after every page a pull commits. The interval between two marks is told once:
 * posted when the person is not looking at the app, and passed over when they
 * are (the chat list and the open chat show it). "In front" is read when the
 * rows land, not when the pull began.
 *
 * What a DM or a PRIVATE group message is owed is judged HERE, from the opened
 * row, after the open: the mute and the mention are the device's
 * facts, and `owedNotifications` reads both. The post then carries the verdict
 * (`mention` rings past a mute) to the native composer. A public group's wake
 * never passes through this teller: the server composes it and the composer's own
 * mute check is its whole decision.
 *
 * A PRIVATE GROUP'S INVITATION is the one thing told that no interval of
 * rows holds: it lands as `group_log_invitations_in`, a row the follow DELETES
 * once the log is read (its network read races the pull's own `after`), and the
 * group's conversation and this account's PENDING row are projected later, by
 * the follow, outside any pull — or never, when the follow fails. So the row's
 * writer says it in its transaction (`GROUP_INVITATION_LAID_IN`, a command: it
 * fires after the commit, with its payload, even inside a coalescing batch), the
 * teller keeps it, and the next `after` tells it with the interval it closes —
 * once, whatever the follow and its projection do later (a
 * Seeker pulled and followed an invitation and posted nothing).
 *
 * WHO ASKED, BY NAME. A request and an invitation name the
 * person behind them when this device knows a name for them at the post
 * (`nameOwed`). A stranger's request usually does not: the requester's profile
 * comes through the door the request handed over, fetched after the commit. Such
 * a post is remembered, and when a name lands (`users_changed` →
 * `peopleChanged`) it is posted again, in place and quietly, naming them — only
 * if the person has not dismissed it (the native post's `update`).
 */

import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import {
  nameOwed,
  notificationMark,
  owedNotifications,
  type FreshReads,
  type LaidInInvitation,
  type NotificationMark,
  type OwedNotification,
} from "./depositNotifications";
import { wakeMark } from "@/infrastructure/notify/wakeMark";

/**
 * A private group's invitation was laid in (`GroupLogRuntime.onInvitation`), after its commit:
 * `{ conversationId, inviterUserId }`. Declared a command where the teller listens.
 */
export const GROUP_INVITATION_LAID_IN = "group_invitation_laid_in";

export interface OpenedPostOptions {
  /**
   * A notification already posted, posted again in place now that its person is named: shown
   * only if it is still on screen (dismissed stays dismissed), and without a sound.
   */
  update: boolean;
}

export interface OpenedTellerDeps {
  db: FreshReads;
  selfUserId: string;
  /** The person is looking at the app (or this build never posts from JS). */
  inFront: () => boolean;
  post: (owed: OwedNotification, options: OpenedPostOptions) => Promise<void>;
}

/**
 * An interval judged in the transaction that moved the mailbox cursor over a page:
 * its ends, the invitations it tells, and what it owes (null: told to nobody — the app in front,
 * or nothing moved).
 */
interface InCommitJudgement {
  from: NotificationMark;
  to: NotificationMark;
  invited: LaidInInvitation[];
  owed: OwedNotification[] | null;
}

/** A transaction's reads as the fresh reads the judgement takes: they see what has committed. */
const txReads = (tx: Tx): FreshReads => ({
  getFresh: (sql, args) => tx.get(sql, args),
  getAllFresh: (sql, args) => tx.getAll(sql, args),
});

const moved = (from: NotificationMark, to: NotificationMark): boolean =>
  to.messages !== from.messages || to.conversations !== from.conversations || to.pins !== from.pins;

/** A request or invitation posted without its person's name, by kind and chat. */
const unnamedKey = (n: OwedNotification): string => `${n.kind}\u0000${n.conversationId}`;

export class OpenedTeller {
  private mark: NotificationMark | null = null;
  private count = 0;
  /** What the interval since `mark` has already posted, if a post threw part-way. */
  private readonly postedInInterval = new Set<string>();
  /** Private groups' invitations laid in and not told yet (`invitationLaidIn`), by group. */
  private readonly invitations = new Map<string, LaidInInvitation>();
  /** Requests and invitations posted with no name for their person: named when one lands. */
  private readonly unnamed = new Map<string, OwedNotification>();
  /** `peopleChanged` one at a time: a second call while one runs runs once more after it. */
  private naming: Promise<void> | null = null;
  private nameAgain = false;
  /** `after` one at a time: the run in progress, and the reason of a call that joined it. */
  private telling: Promise<void> | null = null;
  private tellAgain: string | null = null;
  /** The interval the last page's cursor transaction judged, told by the next `after`. */
  private judged: InCommitJudgement | null = null;

  constructor(private readonly deps: OpenedTellerDeps) {}

  /** Before a pull reads anything: where the rows stand, taken once per stack. */
  async before(): Promise<void> {
    this.mark ??= await notificationMark(this.deps.db);
  }

  /**
   * A private group's invitation was laid in (its row committed): told by the next `after`,
   * with the interval that closes, whichever pull or replay laid it in.
   */
  invitationLaidIn(conversationId: string, inviterUserId: string): void {
    this.invitations.set(conversationId, { conversationId, inviterUserId });
  }

  /**
   * A person's row changed (`users_changed`): a request or invitation posted without their name
   * is posted again, in place, once this device knows it. Nothing to do when none waits.
   */
  async peopleChanged(): Promise<void> {
    if (this.naming) {
      this.nameAgain = true;
      return this.naming;
    }
    const run = async (): Promise<void> => {
      try {
        do {
          this.nameAgain = false;
          await this.nameWaiting();
        } while (this.nameAgain);
      } finally {
        this.naming = null;
      }
    };
    this.naming = run();
    return this.naming;
  }

  private async nameWaiting(): Promise<void> {
    if (this.unnamed.size === 0) return;
    const named = await nameOwed(this.deps.db, [...this.unnamed.values()]);
    for (const n of named) {
      if (n.personName === undefined) continue;
      // Forgotten before the post: a post that throws is said by the caller, and the next name
      // change does not post it a second time over a notification it may have replaced.
      this.unnamed.delete(unnamedKey(n));
      await this.deps.post(n, { update: true });
      logger.info("mailbox.notification_named", { kind: n.kind });
    }
  }

  /**
   * INSIDE the transaction that moves the mailbox cursor over a page: the interval
   * since the mark judged with that transaction's own reads — the page's rows committed before it,
   * so it sees them — and kept for the `after` that follows the commit, which posts it. The nine
   * separate fresh reads it replaces each took a turn on the write lane, behind whatever held it
   * (a wake's posts began 3.1-5.5 s after its page). Nothing is posted
   * here: a post comes after the commit. A judgement whose `from` is no longer the mark when its
   * `after` runs (another interval was told between) is not used: that `after` reads afresh.
   */
  async inCommit(tx: Tx): Promise<void> {
    const from = this.mark;
    if (!from) throw new Error("OpenedTeller.inCommit: no mark was taken before the pull");
    const reads = txReads(tx);
    const to = await notificationMark(reads);
    const invited = [...this.invitations.values()];
    const owed =
      (invited.length > 0 || moved(from, to)) && !this.deps.inFront()
        ? await owedNotifications(reads, this.deps.selfUserId, from, to, invited)
        : null;
    this.judged = { from, to, invited, owed };
    // The wake's timeline (`wakeMark`): what the page owes is judged in its commit.
    wakeMark("owed_judged");
    // The page owes the person nothing (nothing moved, or nothing it moved is owed a
    // notification): a wake's message, if any, is laid in by a later page or a retry pass.
    if (owed === null || owed.length === 0) wakeMark("page_owed_nothing");
  }

  /**
   * After a page committed: tell what it laid in, and move the mark past it. One at a time: a
   * call while one runs joins it, and the interval is told once more after it (what landed
   * meanwhile), with the latest reason. Concurrent calls each read the same `from` and posted the
   * same rows: the mark and `postedInInterval` move only after the awaited posts (three retry passes joined one waiting pass and one message was posted three times).
   * MUTATION: not single-flight — three concurrent `after("retry")` post one message three times.
   */
  after(reason: string): Promise<void> {
    if (this.telling) {
      // A page's judgement waits behind an interval already being told (a retry pass's,
      // reading afresh): its post comes only after that one's reads and posts.
      if (this.judged !== null) wakeMark("judged_page_waited");
      this.tellAgain = reason;
      return this.telling;
    }
    const run = async (): Promise<void> => {
      try {
        for (let next: string | null = reason; next !== null; next = this.tellAgain) {
          this.tellAgain = null;
          // An interval told from a page's judgement ends where that commit read: rows another
          // writer (a retry pass) laid in after it are looked for once more, afresh, after the
          // post — or a retry's `after` that took the page's judgement would leave its own rows
          // untold until some later pull.
          // MUTATION: no fresh look after a judged interval — a message a retry pass opened
          //   just after the page's commit is never notified.
          if ((await this.tellInterval(next)) === "judged") this.tellAgain ??= next;
        }
      } finally {
        this.telling = null;
        this.tellAgain = null;
      }
    };
    this.telling = run();
    return this.telling;
  }

  private async tellInterval(reason: string): Promise<"judged" | "read"> {
    const from = this.mark;
    if (!from) throw new Error("OpenedTeller.after: no mark was taken before the pull");
    const judged = this.judged;
    this.judged = null;
    // The page's own judgement (`inCommit`), when it was made from this mark: no read at all.
    // MUTATION: used whatever its `from` — an interval another pass told in between is posted twice.
    const fromCommit = judged !== null && judged.from === from ? judged : null;
    // The page's judgement thrown away (another interval moved the mark): this interval
    // reads afresh, each read a turn on the write lane.
    if (judged !== null && fromCommit === null) wakeMark("judgement_discarded");
    const to = fromCommit ? fromCommit.to : await notificationMark(this.deps.db);
    // The invitations this interval tells: those laid in before now. One laid in while it is
    // told is the next interval's.
    const invited = fromCommit ? fromCommit.invited : [...this.invitations.values()];
    // MUTATION: the invitations left out of the "nothing moved" test — an invitation moves no
    // message, conversation or pin row and is passed over.
    const how = fromCommit ? "judged" : "read";
    if (invited.length === 0 && !moved(from, to)) {
      return how;
    }
    // MUTATION: `inFront` read when the pull began — a pull that outlives the
    // app going behind tells nobody.
    const owed = fromCommit
      ? fromCommit.owed
      : !this.deps.inFront()
        ? await owedNotifications(this.deps.db, this.deps.selfUserId, from, to, invited)
        : null;
    if (owed !== null) {
      // The wake's timeline (`wakeMark`): what the interval owes is judged and its posts
      // begin now (the native `notification_posted` follows the first). The person's
      // notifications, never anything told to the sender: the receipts and the mailbox ack come
      // after the post.
      if (owed.length > 0) wakeMark("posting");
      // The mark moves only after every post, so a post that throws leaves the
      // interval to be told again: what was already posted in it is remembered
      // (`postedInInterval`), and only what was not is posted then.
      let posted = 0;
      for (const n of owed) {
        const key = `${n.kind}\u0000${n.conversationId}\u0000${n.messageId ?? ""}`;
        if (this.postedInInterval.has(key)) continue;
        await this.deps.post(n, { update: false });
        this.postedInInterval.add(key);
        // MUTATION: not remembered — a stranger's request stays "New message request" after
        // their profile lands.
        if (
          (n.kind === "request" || n.kind === "invitation") &&
          n.senderUserId !== null &&
          n.personName === undefined
        ) {
          this.unnamed.set(unnamedKey(n), n);
        } else {
          this.unnamed.delete(unnamedKey(n));
        }
        this.count += 1;
        posted += 1;
      }
      logger.info("mailbox.pulled_in_background", { reason, posted });
    }
    // The interval is told whole (or passed over): what it posted is forgotten with it.
    this.postedInInterval.clear();
    for (const i of invited) this.invitations.delete(i.conversationId);
    this.mark = to;
    return how;
  }

  /** Notifications this stack has posted so far. */
  posted(): number {
    return this.count;
  }
}
