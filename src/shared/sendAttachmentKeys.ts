/**
 * The raw file keys of the attachments a send is preparing, by the sealed form the send hands on.
 *
 * A send seals each attachment's key in the account's history (its descriptor carries the sealed
 * form) and the message is then written from those descriptors, which opened the keys again from
 * the history. A vault closed between the two (the screen off right after the tap, past the
 * hold's bound) refused the open, and the message was not written. The send holds the raw keys
 * in memory anyway, for as long as it runs: they are kept here, by their sealed form, and the
 * open answers from here first (`DirectMessageCryptoAdapter.openAttachmentKey`), never needing the
 * vault for a key it sealed a moment ago. The send forgets them when it settles.
 */

const rawBySealed = new Map<string, string>();

/** The send sealed `raw` as `sealed`: answered from memory until it forgets it. */
export function rememberRawAttachmentKey(sealed: string, raw: string): void {
  rawBySealed.set(sealed, raw);
}

/** The raw key a running send sealed as `sealed`, or undefined. */
export function rawAttachmentKeyOf(sealed: string): string | undefined {
  return rawBySealed.get(sealed);
}

/** The send settled: its keys are no longer held here. */
export function forgetRawAttachmentKeys(sealed: Iterable<string>): void {
  for (const s of sealed) rawBySealed.delete(s);
}

/** Every key held here, gone: the account's teardown (a logout, a switch, an erase, duress). */
export function forgetAllRawAttachmentKeys(): void {
  rawBySealed.clear();
}
