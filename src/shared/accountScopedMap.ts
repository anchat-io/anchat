/**
 * A module-level Map that belongs to the OPEN media account, by construction.
 *
 * A store of local file paths kept for the life of the process (the avatar
 * session map; the link-preview image paths, once) used to be one Map for the whole
 * process. Its keys are built from ids both accounts can hold (a contact's id and
 * an avatar CID), so after an in-place account switch the second account asked
 * for the key the first had filled and was handed the first account's sealed
 * file. Clearing at the right moment was never the fix: any moment
 * missed is the bug again.
 *
 * Here every entry lives under the account that was open when it was written,
 * and every read, write and delete addresses the account open NOW. An entry of
 * another account cannot match, whatever was or was not cleared.
 *
 * - A read or delete with no account open finds nothing (the login picker renders
 *   before any account exists).
 * - A write with no account open throws, as `mediaRoot()` does: an entry no
 *   account owns is one nothing would ever drop.
 * - `releaseMediaAccount` drops the released account's entries. That is for
 *   memory; correctness does not depend on it.
 * - `deleteIn(accountId, key)` is for a settle that must undo ITS OWN account's
 *   entry (a single-flight's `finally`) even if another account is open by then.
 */

import { activeMediaAccount, onMediaAccountReleased } from "./mediaPaths";

export class AccountScopedMap<V> {
  private readonly byAccount = new Map<string, Map<string, V>>();
  private readonly listeners = new Set<() => void>();

  constructor() {
    onMediaAccountReleased(accountId => this.dropAccount(accountId));
  }

  /**
   * Run `listener` after every change of the entries (a write, a delete, an account dropped).
   * Returns the unsubscribe. Bound, so it can be handed to `useSyncExternalStore` as it is: a
   * view that draws what the map holds for ITS key is told when that changes, whoever changed
   * it (another view's download, a load of its own that was cancelled, a deleted file), and
   * re-renders only if its own entry moved (the snapshot is the entry, compared by value).
   */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private changed(): void {
    for (const listener of Array.from(this.listeners)) listener();
  }

  private open(): Map<string, V> | undefined {
    const account = activeMediaAccount();
    return account === null ? undefined : this.byAccount.get(account);
  }

  get(key: string): V | undefined {
    return this.open()?.get(key);
  }

  has(key: string): boolean {
    return this.open()?.has(key) ?? false;
  }

  set(key: string, value: V): this {
    const account = activeMediaAccount();
    if (account === null) {
      throw new Error("[accountScopedMap] no account is open — refusing to store outside one");
    }
    const entries = this.byAccount.get(account) ?? new Map<string, V>();
    const before = entries.get(key);
    entries.set(key, value);
    this.byAccount.set(account, entries);
    if (before !== value) this.changed();
    return this;
  }

  /**
   * Store `value` for `accountId` — only while that account is still the open
   * one; returns whether it was stored. For a write that lands after an await
   * (a download settling, a disk lookup): the account that asked captured its id
   * at the start, and a settle after the switch finds it is no longer the open
   * one and writes NOTHING, rather than putting its file into the next account's
   * map or into a released account's, which nothing would ever drop.
   */
  setIn(accountId: string | null, key: string, value: V): boolean {
    if (accountId === null || accountId !== activeMediaAccount()) return false;
    this.set(key, value);
    return true;
  }

  delete(key: string): boolean {
    const deleted = this.open()?.delete(key) ?? false;
    if (deleted) this.changed();
    return deleted;
  }

  /** Delete `key` from `accountId`'s entries, whether or not it is the open one. */
  deleteIn(accountId: string | null, key: string): boolean {
    const deleted =
      accountId === null ? false : (this.byAccount.get(accountId)?.delete(key) ?? false);
    if (deleted) this.changed();
    return deleted;
  }

  /**
   * Drop every entry, of every account, whose value is `value`. For a path whose file was
   * deleted: the entry is wrong for whoever held it, open or not.
   */
  deleteValue(value: V): number {
    let dropped = 0;
    for (const entries of this.byAccount.values()) {
      for (const [key, held] of entries) {
        if (held === value) {
          entries.delete(key);
          dropped++;
        }
      }
    }
    if (dropped > 0) this.changed();
    return dropped;
  }

  /** The open account's entry count. */
  get size(): number {
    return this.open()?.size ?? 0;
  }

  /** Drop every account's entries. */
  clear(): void {
    const had = this.byAccount.size > 0;
    this.byAccount.clear();
    if (had) this.changed();
  }

  /** Drop one account's entries — the released account's, for memory. */
  dropAccount(accountId: string): void {
    if (this.byAccount.delete(accountId)) this.changed();
  }
}
