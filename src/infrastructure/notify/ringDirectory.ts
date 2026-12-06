/**
 * The ring part of the notification directory: the keys a ring push is opened with
 * and this device's mailbox, as `NotificationDirectoryWriter`'s `ring.read` and the call service
 * read them.
 *
 * DERIVED ONLY WHEN WHAT IT DERIVES FROM CHANGED (cleanup 7). The
 * writer passes on every name topic and on every mailbox state change (a pull moves the cursor),
 * and each pass used to read the seed from the secure store and derive every contact's key again,
 * for the same bytes. The keys are a function of the `active` contacts (peer, generation, and
 * whether the previous generation is still kept), the account and the mailbox id: a pass whose
 * inputs are the ones last derived answers what it derived, with no seed read and no derivation,
 * so the writer's text is the same and nothing is written.
 */
import {
  RING_KEY_PREVIOUS_KEEP_MS,
  ringKeyDirectoryEntries,
  type RingKeyContact,
} from "@/data/crypto/v2/ringKey";
import type { DirectoryRing } from "./notificationDirectory";

export interface RingDirectoryDeps {
  selfUserId: string;
  /** The account's contacts, as the records hold them. */
  contacts(): Promise<RingKeyContact[]>;
  /** This device's mailbox, or null before it is registered. */
  mailboxId(): Promise<string | null>;
  /** The account's records root, lent to `work` and wiped after (`seedRecordsRoot`). */
  withRoot<T>(work: (root: Uint8Array) => T | Promise<T>): Promise<T>;
  now(): number;
}

/** What the keys are derived from: the entries `ringKeyDirectoryEntries` would list, and the mailbox. */
function inputsOf(
  selfUserId: string,
  contacts: readonly RingKeyContact[],
  mailboxId: string | null,
  nowMs: number,
): string {
  const wanted = contacts
    .filter(c => c.state === "active" && c.peerUserId !== selfUserId)
    .map(c => {
      const previous = c.generation > 0 && nowMs - c.stateAt < RING_KEY_PREVIOUS_KEEP_MS;
      return `${c.peerUserId}\u0000${c.generation}\u0000${previous ? 1 : 0}`;
    })
    .sort();
  return JSON.stringify([selfUserId, mailboxId, wanted]);
}

export function ringDirectoryReader(deps: RingDirectoryDeps): { read(): Promise<DirectoryRing> } {
  let last: { inputs: string; ring: DirectoryRing } | null = null;
  return {
    async read() {
      const [contacts, mailboxId] = await Promise.all([deps.contacts(), deps.mailboxId()]);
      const nowMs = deps.now();
      const inputs = inputsOf(deps.selfUserId, contacts, mailboxId, nowMs);
      if (last?.inputs === inputs) return last.ring;
      const keys = await deps.withRoot(root =>
        ringKeyDirectoryEntries({
          recordsRoot: root,
          selfUserId: deps.selfUserId,
          contacts,
          nowMs,
        }),
      );
      const ring: DirectoryRing = { mailboxId, keys };
      last = { inputs, ring };
      return ring;
    },
  };
}
