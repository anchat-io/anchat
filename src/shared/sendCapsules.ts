/**
 * What a send on its way needs of the history, kept in memory by the sealed form it handed on:
 * the plaintext of its own copy, of its files' keys and of its planned event.
 *
 * Every step of a send opens what it sealed a moment before: the message is written from its
 * files' keys, the upload puts the fetch caps into the message's own copy, the delivery plane
 * opens the planned event on every pass. A vault closed in between (the screen off right after
 * the tap, the app gone behind) refused those opens, and the send waited for the unlock, or the
 * message was not written at all. The send holds that plaintext anyway while it runs: it is kept
 * here, and the opens answer from here first (`DirectMessageCryptoAdapter.openOwn`,
 * `openAttachmentKey`, the scheduler's `ownSeal.open`). A miss asks the vault, as before.
 *
 * So a send started before a lock goes on for as long as the OS lets the process run, with the
 * history key already gone: only the plaintext of the sends still on their way stays, never the
 * key that opens the rest of the history.
 *
 * FORGOTTEN, each one zeroed:
 *  - when the outbox row that carries its sealed form (or its tag: a file key's attachment id, on
 *    its upload) settles, sent or refused (`OutboxRepository`'s settles);
 *  - when the background time the process runs on ends (`OutboxLifecycleGuard`): its expiry, the
 *    window's end, a round that got none. Not what a tap still running holds (`tap`): that tap
 *    holds the same plaintext itself, and writes its message from it;
 *  - at the account's teardown, before anything in it waits.
 * A capsule forgotten loses nothing: the sealed form is on its row, and goes at the unlock.
 */

interface Capsule {
  bytes: Uint8Array;
  /** Also forgotten by this name when a row that carries it settles (an attachment's id). */
  tag: string | null;
  /** Held by a tap still running (`releaseTapCapsules`): kept at the end of background time. */
  tap: boolean;
}

const capsules = new Map<string, Capsule>();
/**
 * The background time the process ran on ended while the app is behind, and none is held since
 * (`OutboxLifecycleGuard`): a tap that writes its message then lets what it made go
 * (`releaseTapCapsules`), until time is held again or the app is back in front.
 */
let timeOver = false;

/** How a seal is kept for a send (`DirectMessageCrypto.sealForSelf`, `sealAttachmentKey`). */
export interface ForSend {
  /** A second name the capsule is forgotten by: the attachment id of a file's key. */
  tag?: string;
  /** Made by the tap itself, which releases it when it settles (`releaseTapCapsules`). */
  tap?: boolean;
}

/** The send sealed `plaintext` as `sealed`: answered from memory until it is forgotten. */
export function keepSendCapsule(sealed: string, plaintext: Uint8Array, opts: ForSend = {}): void {
  capsules.get(sealed)?.bytes.fill(0);
  capsules.set(sealed, {
    bytes: plaintext.slice(),
    tag: opts.tag ?? null,
    tap: opts.tap === true,
  });
}

/** A copy of the plaintext a send on its way sealed as `sealed`, or undefined. */
export function sendCapsuleOf(sealed: string): Uint8Array | undefined {
  return capsules.get(sealed)?.bytes.slice();
}

function drop(sealed: string): void {
  const capsule = capsules.get(sealed);
  if (!capsule) return;
  capsule.bytes.fill(0);
  capsules.delete(sealed);
}

/**
 * The tap that made these capsules settled: written, they stay until their rows settle or the
 * background time ends; not written, no row will ever carry them, and they go now. Written while
 * the app is behind with its background time already over, they go now too: nothing would drop
 * them before their rows settle at the return, and the plaintext would sit through the lock.
 */
export function releaseTapCapsules(sealed: Iterable<string>, written: boolean): void {
  for (const s of sealed) {
    // MUTATION: kept as written past the background time — plaintext in memory through the lock.
    if (!written || timeOver) {
      drop(s);
      continue;
    }
    const capsule = capsules.get(s);
    if (capsule) capsule.tap = false;
  }
}

/**
 * `write` is the tap's write of the rows that carry `sealed`: released as written when it
 * commits, let go when it fails (its failure handed on).
 */
export async function releaseTapCapsulesWhen<T>(write: Promise<T>, sealed: string[]): Promise<T> {
  let written = false;
  try {
    const out = await write;
    written = true;
    return out;
  } finally {
    releaseTapCapsules(sealed, written);
  }
}

/** Forget the capsules sealed as, or tagged, any of `names`. */
export function forgetSendCapsules(names: Iterable<string>): void {
  const wanted = new Set(names);
  if (wanted.size === 0) return;
  for (const [sealed, capsule] of [...capsules]) {
    if (wanted.has(sealed) || (capsule.tag !== null && wanted.has(capsule.tag))) drop(sealed);
  }
}

/**
 * A row settled: every capsule whose sealed form, or whose tag, its payload carries goes. Read
 * from the payload's text, whatever its shape (a send's `self_sealed`, a planned event's
 * `body_sealed`, an upload's attachment ids).
 */
export function forgetSendCapsulesOnRow(payload: string): void {
  for (const [sealed, capsule] of [...capsules]) {
    if (payload.includes(sealed) || (capsule.tag !== null && payload.includes(capsule.tag))) {
      drop(sealed);
    }
  }
}

/**
 * The background time the process ran on ended: nothing keeps it running, so what it held for
 * the sends goes, except what a tap still running holds (it holds the same plaintext itself).
 */
export function forgetSendCapsulesAtTimeEnd(): void {
  timeOver = true;
  for (const [sealed, capsule] of [...capsules]) {
    if (!capsule.tap) drop(sealed);
  }
}

/** Background time is held again, or the app is back in front: sends may keep capsules again. */
export function sendCapsuleTimeHeld(): void {
  timeOver = false;
}

/** Every capsule, gone: the account's teardown (a logout, a switch, an erase, duress). */
export function forgetAllSendCapsules(): void {
  for (const sealed of [...capsules.keys()]) drop(sealed);
}

/** How many capsules are held: a settle reads its row only when there is one. */
export function sendCapsulesHeld(): number {
  return capsules.size;
}
