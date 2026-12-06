/**
 * Keeps what the iPhone's notification extension is shared current: the delivery
 * key ring (current + previous), the peek signing seed, the mailbox id, the peek
 * function's URL, and `told_through`.
 *
 * WRITTEN WHEN SOMETHING CHANGES, NEVER ON A TIMER. A pass runs at `start` and on
 * the two emits that can change what is shared:
 *
 *  - `mailbox_state_changed`, emitted by `MailboxStateRepository` after the
 *    transaction that registered the mailbox, moved the cursor or recorded a loss
 *    commits: a new mailbox id, and the app's cursor, which IS `told_through`
 *    (after every pull the app writes its cursor; the extension writes the same
 *    fact after it told);
 *  - the account's own roster topic, emitted when a renewal that rotates the
 *    delivery key is adopted: the ring.
 *
 * One pass at a time; an emit during a pass makes it run once more. A write whose
 * text equals the last one written is skipped, as is a `told_through` that did not
 * move. A failed pass is reported by its job (`run`'s onFailure) and the next emit
 * tries again: nothing is retried on a clock.
 *
 * The ring is read through the same reconcile every reader of the stored keys goes
 * through (`readRing`), so what the extension holds is what the credential commits
 * to. A device holding no key its credential commits to throws, by name: an
 * extension handed a ring it cannot open with would skip every deposit, silently.
 *
 * The writer never writes after `stop()`; the erase paths stop it and wait for the
 * write in flight BEFORE they erase, or a late write would put the secrets back.
 */

import {
  MAILBOX_STATE_CHANGED,
  type MailboxStateRow,
} from "@/data/repositories/MailboxStateRepository";
import type { DeliveryKeyRing } from "@/data/crypto/v2/deliveryKey";
import { logger } from "@/infrastructure/logger";
import { peekPublicJson, peekSecretsJson } from "./peekShare";

export interface PeekShareWriterDeps {
  /** The account the share is written for: the native store's key. */
  accountId: string;
  /** The account's own roster topic (`ownRosterTopic`): a rotation of the ring is adopted by it. */
  rosterTopic: string;
  /** The device's mailbox, read fresh; null before it is registered. */
  readMailbox: () => Promise<Pick<MailboxStateRow, "mailbox_id" | "after_seq"> | null>;
  readRing: () => Promise<DeliveryKeyRing>;
  /** The peek key (`PeekKeeper.ensure`). */
  peekSeed: () => Promise<Uint8Array>;
  /** The URL of the `mailbox-peek` function on the namespace's gateway. */
  peekUrl: string;
  writeShare: (accountId: string, publicJson: string, secretsJson: string) => Promise<void>;
  advanceToldThrough: (accountId: string, mailboxId: string, seq: number) => Promise<void>;
  subscribe: (topic: string, handler: () => void) => () => void;
  /** Starts tracked work (`InfraLifetime.run`): a quiesce waits for it. */
  run: (label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void) => void;
}

export class PeekShareWriter {
  private unsubscribes: Array<() => void> = [];
  private stopped = false;
  private started = false;
  private writing: Promise<void> | null = null;
  private again = false;
  private lastShare: string | null = null;
  private lastTold: string | null = null;

  constructor(private readonly deps: PeekShareWriterDeps) {}

  /** Writes now and keeps the share current until `stop()`. A start after a stop is a new attempt. */
  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    for (const topic of [MAILBOX_STATE_CHANGED, this.deps.rosterTopic]) {
      this.unsubscribes.push(this.deps.subscribe(topic, () => this.request()));
    }
    this.request();
  }

  /** Ends the subscriptions and resolves once the pass in flight has finished; nothing is written after. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    await this.writing?.catch(() => undefined);
    // What was written may be erased next; the next start writes again.
    this.lastShare = null;
    this.lastTold = null;
  }

  private request(): void {
    if (this.stopped) return;
    if (this.writing) {
      this.again = true;
      return;
    }
    const pass = this.passes();
    this.writing = pass;
    this.deps.run(
      "notify.peek_share_write",
      () => pass,
      err =>
        logger.error("notify.peek_share_write_failed", err, { accountId: this.deps.accountId }),
    );
  }

  /** Writes until a pass finds nothing newer than what it wrote. */
  private async passes(): Promise<void> {
    try {
      do {
        this.again = false;
        await this.writeOnce();
      } while (this.again && !this.stopped);
    } finally {
      this.writing = null;
    }
  }

  private async writeOnce(): Promise<void> {
    const { accountId } = this.deps;
    const mailbox = await this.deps.readMailbox();
    // Not registered yet: nothing to share (the register's own emit comes after it).
    if (!mailbox || this.stopped) return;
    const input = {
      mailboxId: mailbox.mailbox_id,
      peekUrl: this.deps.peekUrl,
      peekSeed: await this.deps.peekSeed(),
      ring: await this.deps.readRing(),
    };
    if (this.stopped) return;
    const secrets = peekSecretsJson(input);
    const publicText = peekPublicJson(input);
    const share = `${publicText}\n${secrets}`;
    if (share !== this.lastShare) {
      await this.deps.writeShare(accountId, publicText, secrets);
      this.lastShare = share;
    }
    // The share is in place before the position that names its mailbox.
    const told = `${mailbox.mailbox_id}:${mailbox.after_seq}`;
    if (told !== this.lastTold) {
      await this.deps.advanceToldThrough(accountId, mailbox.mailbox_id, mailbox.after_seq);
      this.lastTold = told;
    }
  }
}
