/**
 * Keeps the account's notification directory current.
 *
 * A lifetime job of the account's infra: it reads the names from the local
 * database and hands the whole directory to the native store, at `goLive` and
 * again whenever a name can have changed (`users_changed`,
 * `conversations_changed`). The directory is small, so it is written whole.
 *
 * COALESCED, NOT DEBOUNCED PER EVENT. A catch-up emits these topics in bursts; a
 * change schedules ONE write `NOTIFY_DIRECTORY_SETTLE_MS` later, however many
 * events land in between, and a change during a write marks it for one more pass.
 * A write whose text equals the last one written is skipped: sealing and renaming
 * a file for nothing is work the push path never benefits from.
 *
 * The writer never writes after `stop()`: the erase paths stop it and wait for
 * the write in flight BEFORE they erase, or a late write would put the names
 * back behind the erase.
 */

import {
  PARTICIPANTS_CHANGED,
  ROOMS_CHANGED,
} from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";
import {
  buildNotificationDirectory,
  serializeNotificationDirectory,
  type DirectoryBadgeBase,
  type DirectoryRing,
  type DirectorySnapshot,
} from "./notificationDirectory";

/** How long a change waits for the burst it belongs to before the directory is written. */
export const NOTIFY_DIRECTORY_SETTLE_MS = 750;

/** The topics on which a name the directory holds can have changed. */
export const NOTIFY_DIRECTORY_TOPICS = [
  "users_changed",
  // Also a mute set or lifted: the mute record's projection
  // (`ConversationMuteRepository.project/unproject`) emits this topic.
  "conversations_changed",
  // A participant row written (a request to join, an invitation): the pending map.
  PARTICIPANTS_CHANGED,
  // A room created, renamed, reordered or deleted: the rooms' titles.
  ROOMS_CHANGED,
] as const;

export interface NotificationDirectoryWriterDeps {
  /** The account the directory is written for: the native store's key. */
  accountId: string;
  readSnapshot: (accountId: string) => Promise<DirectorySnapshot>;
  write: (accountId: string, json: string) => Promise<void>;
  subscribe: (topic: string, handler: () => void) => () => void;
  /** Starts `fn` after `ms`; ends with the stack (`InfraLifetime.after`). */
  schedule: (ms: number, fn: () => void) => void;
  /**
   * iOS only: the icon's badge shared with the extension (a deposit push carries no count).
   * `unreadCount` is the number the app sets on the icon (`getTotalUnreadCount`), read to seed
   * the base when the writer starts; `now` stamps each base. Absent on Android: no `badgeBase`.
   */
  badge?: { unreadCount: (accountId: string) => Promise<number>; now: () => number };
  /**
   * The ring keys and this device's mailbox: what the PushKit handler and the
   * Android wake dispatch open a ring's seal with. `read` derives the keys from the records root and
   * the `active` contacts (`ringKeyDirectoryEntries`); `topics` are what can change them (a contact
   * record laid, the mailbox registered). Absent: the directory carries no ring keys and no phone
   * rings by name.
   */
  ring?: {
    read: (accountId: string) => Promise<DirectoryRing>;
    topics: readonly string[];
  };
  /** Starts tracked work (`InfraLifetime.run`): a quiesce waits for it. */
  run: (label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void) => void;
}

export class NotificationDirectoryWriter {
  private unsubscribes: Array<() => void> = [];
  private stopped = false;
  private started = false;
  private scheduled = false;
  private writing: Promise<void> | null = null;
  private again = false;
  private lastWritten: string | null = null;
  /** The badge the app last set, and when; null until the first set or the start's seed. */
  private badgeBase: DirectoryBadgeBase | null = null;

  constructor(private readonly deps: NotificationDirectoryWriterDeps) {}

  /**
   * Writes the directory now and keeps it current until `stop()`. A start after a
   * stop is a new live attempt (a failed `goLive` undoes and is tried again).
   */
  start(): void {
    if (this.started && !this.stopped) return;
    this.started = true;
    this.stopped = false;
    for (const topic of [...NOTIFY_DIRECTORY_TOPICS, ...(this.deps.ring?.topics ?? [])]) {
      this.unsubscribes.push(this.deps.subscribe(topic, () => this.request()));
    }
    this.flush();
  }

  /**
   * Ends the subscriptions and resolves once the write in flight has finished;
   * nothing is written after. Safe to call again.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    // A failed write was reported by its job (`run`'s onFailure); waiting here is
    // only for it to be over, not for its outcome.
    await this.writing?.catch(() => undefined);
    // What was written may be erased next; the next start writes again.
    this.lastWritten = null;
    this.badgeBase = null;
  }

  /**
   * The app set the icon's badge to `count`: the extension's base is now that, from this moment.
   * Written at once (not settled with the name changes) and ALWAYS, even for the same count: the
   * time is what tells the extension to start its own count over. Nothing without the `badge` dep.
   */
  badgeSet(count: number): void {
    const { badge } = this.deps;
    if (!badge || this.stopped || !this.started) return;
    this.badgeBase = { count, at: badge.now() };
    this.flush();
  }

  private request(): void {
    if (this.stopped || this.scheduled) return;
    this.scheduled = true;
    this.deps.schedule(NOTIFY_DIRECTORY_SETTLE_MS, () => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    if (this.stopped) return;
    if (this.writing) {
      this.again = true;
      return;
    }
    const pass = this.passes();
    this.writing = pass;
    this.deps.run(
      "notify.directory_write",
      () => pass,
      err => logger.error("notify.directory_write_failed", err, { accountId: this.deps.accountId }),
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
    const snapshot = await this.deps.readSnapshot(accountId);
    if (this.stopped) return;
    const { badge } = this.deps;
    // The first write of a run seeds the base from the same count the app sets on the icon; the
    // app's own sets replace it (`badgeSet`). Not seeded when this build shares no badge.
    if (badge && this.badgeBase === null) {
      const count = await badge.unreadCount(accountId);
      if (this.stopped) return;
      this.badgeBase ??= { count, at: badge.now() };
    }
    // The ring keys are read with the names, in the same pass: a write never carries one without
    // the other's current state.
    const ring = this.deps.ring ? await this.deps.ring.read(accountId) : undefined;
    if (this.stopped) return;
    const text = serializeNotificationDirectory(
      buildNotificationDirectory({
        ...snapshot,
        ...(this.badgeBase ? { badgeBase: this.badgeBase } : {}),
        ...(ring ? { ring } : {}),
      }),
    );
    if (text === this.lastWritten) return;
    await this.deps.write(accountId, text);
    this.lastWritten = text;
  }
}
