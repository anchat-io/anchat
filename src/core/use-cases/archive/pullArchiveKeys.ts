/**
 * Collecting the archive keys handed to this device, and verifying each one.
 *
 * THE VERIFICATION IS THE REASON THIS IS NOT A THIN WRAPPER.
 *
 * A share arrives as bytes the server stored under a key id. The id is the hash
 * of the key material, so this re-derives it and refuses anything that does not
 * match. That refusal is what makes the v1 failure impossible rather than
 * merely fixed: there, the server discarded the client's id and re-bound shares
 * to whatever it considered current, and members held keys filed under versions
 * they were not. A server cannot do that here without the
 * preimage, and if it tries, the recipient — the only party that can tell — is
 * the one that catches it.
 *
 * EVERY ENVELOPE IS OPENED, AND THE MAILBOX IS DRAINED
 *
 * This once acked nothing and skipped envelopes whose key it already held —
 * both because shares were meant to live forever so a wiped device could
 * re-fetch its history instantly. That benefit was real and it is given up
 * (migration 0054), because a sealed share is one message of an ORDERED
 * pairwise stream and a stream cannot be re-read: the mailbox came back
 * unchanged on every reconcile, the ratchet refused envelopes it had already
 * consumed, and skipping one left the NEXT one unopenable for good.
 *
 * So: open every envelope in order, and ack what has been committed. The
 * duplicate a held key produces is absorbed by the store, which is keyed on the
 * hash of the key material and therefore idempotent by construction. A wiped
 * device posts a want instead, which is the path that exists for exactly this.
 */

import { LABEL_ARCHIVE_KEY_SHARE, openLabelledText } from "@/data/crypto/v2/boundPlaintext";
import type { Tx } from "@/infrastructure/db";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { openHandedArchiveKey } from "@/data/crypto/v2/archiveKey";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import { decodeArchiveKeyShare } from "./answerArchiveWants";

/** One row as `archivekey.fetch-shares` returns it. */
export interface ArchiveShareRow {
  /** The sender's id for this envelope — what an ack names. */
  share_id?: string;
  key_id: string;
  sender_user_id: string;
  sealed_share: string;
}

/**
 * Refusals that no future state can turn into an acceptance, so the envelope is
 * acked rather than left to be re-served forever.
 *
 * The ratchet ones mean it was already opened; the rest mean it never held a
 * usable key. Everything NOT named here is a refusal about this device's own
 * incomplete knowledge — no session yet, a chain not caught up — and those rows
 * stay, because a holder re-handing the key is exactly what repairs them. The
 * same split `pullSenderKeys` makes, and for the same reason.
 */
const PERMANENT_REFUSALS = new Set([
  "ratchet-refused",
  "replayed",
  "prekey-gone",
  // Past its 24 h grace: it will never open again either.
  "prekey-retired",
  "bad-envelope",
  // Judged and refused — unlike `initiator-unverified`, which heals on
  // a refresh of the sender's roster and so must stay to be opened then.
  "initiator-refused",
  // A key handed over by a device its account has removed: the
  // roster does not change back, so it is acknowledged away like a refusal.
  "sender-device-revoked",
  // Already answered once; answering again would reset the session.
  "handshake-replayed",
  // From an account that vanished: see pullSenderKeys.
  "sender-purged",
  // Its session was evicted here: nothing this device holds will
  // open it again. The sender has to start a new one.
  "session-evicted",
]);

/**
 * Refusals that mean the SENDER'S state and ours disagree, rather than that
 * this envelope was bad.
 *
 * `no-session` says no session we hold recognises the envelope — none with any
 * device of theirs, or none whose header keys open it — so it has nothing to
 * land on. `ratchet-refused` says a session recognised it and could not place
 * it. Either way the sender may have to start over, and only the sender can —
 * which is why this list exists at all. `session-evicted` says the session
 * the share's handshake made was let go here — the sender must start over too.
 * `no-session` is also the ordinary
 * state of a share sealed after a handshake this device has not taken in yet,
 * so it is kept, not acknowledged: the session landing re-pulls it.
 */
const SESSION_DISAGREEMENTS = new Set(["no-session", "ratchet-refused", "session-evicted"]);

/** True when an `openSealed` reason is permanent; reasons may carry a detail. */
function isPermanent(reason: string): boolean {
  return PERMANENT_REFUSALS.has(reason.split(":")[0]);
}

/** True when a refusal means the pairwise session must be re-established. */
function isSessionDisagreement(reason: string): boolean {
  return SESSION_DISAGREEMENTS.has(reason.split(":")[0]);
}

interface PullArchiveKeysInput {
  conversationId: string;
  shares: readonly ArchiveShareRow[];
  nowIso: string;
}

interface PullArchiveKeysDeps {
  keys: ArchiveKeyRepository;
  /**
   * Opens a pairwise-sealed share.
   *
   * Returns the plaintext, or the REASON it could not be opened. A boolean
   * would collapse "no session with that device", "the prekey is gone" and
   * "the ratchet refused it" into one word, and those are three different
   * problems with three different fixes — one of which is an attack.
   */
  openSealed: (
    senderUserId: string,
    sealed: string,
  ) => Promise<
    | {
        ok: true;
        plaintext: Uint8Array;
        /** The suite of the session that opened it: the share must name it. */
        suite: number;
        /** Which of the sender's devices sealed it: the session's authenticated peer. */
        senderDeviceId: string;
        /**
         * Keep what the open did — the session step, the one-time prekey it
         * spent. Called only for a share that is accepted: an envelope that
         * opened but is not this share (another label, another key id) steps
         * nothing, so the message it really is can still open where it belongs.
         */
        take: () => void;
      }
    | { ok: false; reason: string }
  >;
  /** Seals a key for storage. Sealing lives where the wrap key is, not here. */
  sealKey: (key: Uint8Array) => string;
  /**
   * Whether the era a share CLAIMS may be believed: it names a state of the
   * chain this device verified, and the member who sealed it was in that state.
   *
   * The era decides what a key may WRITE (`writableArchiveEras`), and it
   * arrives as the sender's word. Believed blindly, a member about to leave
   * could hand everyone a key labelled with the state after their own
   * departure — a hash they can compute before publishing it — and every
   * message after they left would be written under a key they hold. An era not vouched for is stored unknown: readable, never
   * writable, which costs a mint and never the rotation.
   */
  eraVouchedFor: (groupStateHash: string, senderUserId: string) => Promise<boolean>;
}

interface PullArchiveKeysResult {
  /** Keys verified and ready to store. */
  accepted: string[];
  /** Shares refused, with why — never silently dropped. */
  rejected: { keyId: string; reason: string }[];
  /**
   * The share ids this device is done with: accepted, and refused in a way no
   * future state can change. THE CALLER ACKS THEM ONLY AFTER `commit` LANDS —
   * acking earlier throws away the reason a durable copy exists, which is a
   * device that fetched and then died.
   */
  acknowledge: string[];
  /**
   * Shares this device cannot open YET — no session, a sender not judged yet, a
   * chain not caught up: every refusal that is not final. They stay on the
   * server to be opened later, so a pull that leaves any of them has not
   * settled what it was served (the purge's proof).
   */
  waiting: { keyId: string; reason: string }[];
  /**
   * Members whose sealed envelopes this device cannot place at all.
   *
   * THE ONE FACT A PAIRWISE RATCHET HAS NO WAY TO SEND BACK. A sender whose
   * session has moved past the receiver's — because an envelope was dropped, or
   * because the receiver never got the handshake — goes on producing ciphertext
   * that will never open, is never told, and re-answers the same want forever.
   * Reported so the caller can hand it back with its next ask, which is the
   * only thing that ends the deadlock.
   *
   * Only refusals that mean "your state and mine disagree" belong here. A
   * refusal about a prekey or a malformed body is not about the session.
   */
  unopenableFrom: string[];
  /**
   * The card hand-overs that rode accepted shares, each with the session that
   * carried it (the account the share was opened as, and the device its session
   * proved). Stored by the caller in the transaction that stores the keys; a
   * card that is refused there costs no key.
   */
  cards: { senderUserId: string; senderDeviceId: string; bytes: Uint8Array }[];
  /** Commit alongside whatever the caller does next. */
  commit: (tx: Tx) => Promise<void>;
}

export async function pullArchiveKeys(
  input: PullArchiveKeysInput,
  deps: PullArchiveKeysDeps,
): Promise<PullArchiveKeysResult> {
  const accepted: string[] = [];
  const rejected: PullArchiveKeysResult["rejected"] = [];
  const acknowledge: string[] = [];
  const waiting: PullArchiveKeysResult["waiting"] = [];
  const unopenable = new Set<string>();
  const toStore: { keyId: string; sealed: string; groupStateHash: string | null }[] = [];
  const cards: PullArchiveKeysResult["cards"] = [];

  // NOT SKIPPED WHEN THE KEY IS ALREADY HELD, which is the opposite of what
  // this did. Holding the key says nothing about the ENVELOPE: skip the
  // handshake that opens a device's stream because its key arrived by another
  // route, and every later envelope from that device is refused for a session
  // that was never established. The stream is opened in order; the duplicate
  // key is absorbed by a store keyed on the key's own hash.
  for (const share of input.shares) {
    const opened = await deps.openSealed(share.sender_user_id, share.sealed_share);
    if (!opened.ok) {
      // The REASON travels, because "no session", "prekey gone" and "ratchet
      // refused" need different answers — and only the last kind is final. A
      // refusal this device may outgrow leaves the row where it is, so a holder
      // re-handing the key still repairs it.
      rejected.push({ keyId: share.key_id, reason: opened.reason });
      if (isPermanent(opened.reason)) {
        if (share.share_id) acknowledge.push(share.share_id);
      } else {
        waiting.push({ keyId: share.key_id, reason: opened.reason });
      }
      // Reported even when the row stays: the row is kept because a handshake
      // may still arrive, and the report is sent because if one does not, only
      // the sender can start the session over.
      if (isSessionDisagreement(opened.reason)) unopenable.add(share.sender_user_id);
      continue;
    }

    let carried: ReturnType<typeof decodeArchiveKeyShare>;
    try {
      carried = decodeArchiveKeyShare(
        openLabelledText(opened.plaintext, LABEL_ARCHIVE_KEY_SHARE, opened.suite),
      );
    } catch {
      // Opened, and not an archive share — another purpose's envelope filed
      // here, or a share this build cannot read. Nothing it did is kept (no
      // `take`); acked, or it is served forever.
      rejected.push({ keyId: share.key_id, reason: "malformed" });
      if (share.share_id) acknowledge.push(share.share_id);
      continue;
    }

    try {
      // Verified against the id the share CARRIES, and then checked against the
      // id the server filed it under. Both, because they answer different
      // questions: the first that the bytes are the key they claim to be, the
      // second that the server did not move them.
      openHandedArchiveKey({
        groupId: input.conversationId,
        keyId: fromBase64(carried.keyId),
        key: carried.key,
      });
      if (carried.keyId !== share.key_id) {
        rejected.push({ keyId: share.key_id, reason: "id-mismatch" });
        if (share.share_id) acknowledge.push(share.share_id);
        continue;
      }
    } catch {
      rejected.push({ keyId: share.key_id, reason: "id-mismatch" });
      if (share.share_id) acknowledge.push(share.share_id);
      continue;
    }

    // Accepted: now, and only now, the open's session step is kept.
    opened.take();
    toStore.push({
      keyId: carried.keyId,
      sealed: deps.sealKey(carried.key),
      groupStateHash:
        carried.groupStateHash !== null &&
        (await deps.eraVouchedFor(carried.groupStateHash, share.sender_user_id))
          ? carried.groupStateHash
          : null,
    });
    accepted.push(carried.keyId);
    // Only with an accepted share: a card on an envelope that was not this share
    // was sealed by nobody this device has judged.
    if (carried.card) {
      cards.push({
        senderUserId: share.sender_user_id,
        senderDeviceId: opened.senderDeviceId,
        bytes: carried.card,
      });
    }
    if (share.share_id) acknowledge.push(share.share_id);
  }

  const commit = async (tx: Tx): Promise<void> => {
    for (const row of toStore) {
      await deps.keys.save(
        {
          conversation_id: input.conversationId,
          key_id: row.keyId,
          sealed_key: row.sealed,
          created_at: input.nowIso,
          // Carried by the share. A key whose era is known can be WRITTEN with
          // once the chain head matches; one without is readable only.
          group_state_hash: row.groupStateHash,
        },
        tx,
      );
    }
  };

  return {
    accepted,
    rejected,
    acknowledge,
    waiting,
    unopenableFrom: [...unopenable],
    cards,
    commit,
  };
}
