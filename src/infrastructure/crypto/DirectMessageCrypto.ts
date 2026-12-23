/**
 * The seam between a use case and the v2 direct-message machinery.
 *
 * `sendTextMessage` must not know about rosters, prekey bundles, ratchets or
 * the Keychain — it orchestrates one local transaction, and the architecture
 * rules put I/O and key material behind a dependency it is handed. But the v2
 * shape cannot hide behind `IEncryptionService` either: that interface is
 * `(plaintext, ctx) => string`, and a v2 send produces N envelopes AND advances
 * N ratchets whose new state has to commit with the message.
 *
 * So this is the port for what v2 actually does:
 *   - `sealForSelf`    — the copy this device keeps and reads.
 *   - `sealDepositFor` — one deposit per recipient device, plus the
 *                        session the caller commits in the deposit's transaction.
 *   - `openEnvelopeRaw` — one envelope that arrived (a deposit, a device mail).
 *
 * (The one-payload fan-out of a DM, `fanOut`, is gone with the `message.create`
 * that carried it: a DM is deposits.)
 *
 * Sessions come back rather than being saved here for the reason spelled out
 * in `encryptDirectMessage`: they belong in the caller's transaction, and this
 * port does network I/O that has no business inside one.
 */

import type { ForSend } from "@/shared/sendCapsules";
import type { Tx } from "@/infrastructure/db";
import type { SessionPlaintext } from "@/data/crypto/v2/boundPlaintext";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import type {
  SessionToSave,
  RefusedDevice,
  RatchetTarget,
} from "@/core/use-cases/messages/encryptDirectMessage";
import type { DecryptDirectFailure } from "@/core/use-cases/messages/decryptDirectMessage";
import type { MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import type { DEPOSIT_KIND } from "@/data/crypto/v2/deposit";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import type {
  DepositTarget,
  FirstContact,
  SealHow,
  SelfSealContext,
} from "@/infrastructure/delivery/interfaces";

export type { DepositTarget, FirstContact, SealHow, SelfSealContext };

/**
 * `openOwn` reached the key and the sealed copy does not open under it: not a
 * sealed v2 row, failed to authenticate, did not open to text, or not a body. A fact about the COPY, the same on every attempt.
 *
 * Told apart from everything else `openOwn` can throw — above all the loading
 * of the wrap key and the device identity from the Keychain, which fails before
 * the first unlock after a reboot and between login and provisioning and
 * succeeds later. That is not a verdict about any message and is never final.
 */
export class OwnCopyUnreadableError extends Error {
  constructor(readonly underlying: unknown) {
    super(underlying instanceof Error ? underlying.message : "own sealed copy does not open");
    this.name = "OwnCopyUnreadableError";
  }
}

/** Why an envelope did not open, and the recovery a failed session confirmation owes. */
export type OpenFailure = {
  ok: false;
  reason: DecryptDirectFailure;
  detail?: string;
  /**
   * `ratchet-refused` only: was the refusal the peer's
   * authenticated word? Absent on every other failure.
   */
  authenticated?: boolean;
  /**
   * The defined recovery: drop the dead session inside the caller's
   * transaction so the next send re-handshakes. Without it a session that
   * fails confirmation stays dead forever, which turns a named failure
   * into a silently broken conversation — the exact outcome the confirmation exists
   * to prevent.
   */
  recover?: (tx: Tx) => Promise<void>;
};

/**
 * An opened envelope before it is read as a message body — for payloads that
 * ride the pairwise sessions but are not messages (a group call's control
 * frames): commit inside the caller's transaction, then raise the
 * anchor.
 */
export type RawOpenResult =
  | {
      ok: true;
      /** Labelled (`boundPlaintext`): the caller checks the label it expects. */
      plaintext: Uint8Array;
      senderDeviceId: string;
      /**
       * The suite of the session that opened it ("a mixed pair"): what the
       * DM-event reader compares the body's own suite with.
       */
      suite: number;
      /** It checked the confirmation proof a session of ours was waiting for. */
      confirmed: boolean;
      /**
       * A handshake's credential, admitted in this open by the initiator judge against the
       * roster held (absent on a ratchet open): the sender device's standing for a handshake.
       */
      initiatorCredential?: SignedDeviceCredential;
      commit: (tx: Tx) => Promise<() => Promise<void>>;
    }
  | OpenFailure;

/**
 * What a DM planner hands the scheduler to seal: the plaintext as
 * `encodeBoundBody` / `sealLabelled` make it, its extension slot empty — the
 * certificate is put in at each device's seal.
 */
export type DmEventBody = Uint8Array;

/** How a sealed DM deposit's body is opened: its envelope's kind. */
export type DepositKind =
  | typeof DEPOSIT_KIND.RATCHET
  | typeof DEPOSIT_KIND.CONFIRM
  | typeof DEPOSIT_KIND.HANDSHAKE
  | typeof DEPOSIT_KIND.INTRO_HANDSHAKE
  | typeof DEPOSIT_KIND.ROSTER_HANDSHAKE;

export interface DirectMessageCrypto {
  /**
   * This device's side of one deposit seal: the signing key loaded from the
   * Keychain now (the caller drops the context after the seal), the own roster
   * version it holds, and server time.
   */
  selfSealContext(): Promise<SelfSealContext>;

  /**
   * Seal ONE deposit to ONE device: the sender certificate
   * minted for that device and this moment, the event put in the sealed layer
   * with it, the pairwise session stepped (a handshake from the door's bundle
   * when none is held — never `prekeys.fetch`), the envelope sealed to the
   * device's delivery key. The stepped session is committed in `tx`; the
   * anchor raise it owes runs AFTER that commit, so the caller runs
   * `raiseAnchor` once `tx` has committed and never before.
   *
   * With `firstContact` the deposit is an intro handshake (kind 0x05): the
   * envelope must be a handshake, and the reply door rides beside it inside
   * the seal. Without it, the kind is the envelope's (0x02, 0x03, 0x04).
   *
   * Throws `NoDeviceSealedError` when the device cannot be sealed to (its
   * refusal named), `FirstContactNotHandshakeError` when a first contact finds
   * a session already held, `DepositTooLargeError` for an event past the
   * largest class.
   */
  sealDepositFor(
    tx: Tx,
    body: DmEventBody,
    target: DepositTarget,
    self: SelfSealContext,
    how: SealHow,
    /** The wrap key the caller's batch read before `tx` (`withWrapKeyHeld`). */
    held?: HeldWrapKey,
  ): Promise<{
    blob: Uint8Array;
    kind: DepositKind;
    sessionId: string;
    raiseAnchor: () => Promise<void>;
  }>;

  /**
   * Whether a seal to this device starts a session (a first contact, or no
   * active session held with it), and so wants a one-time prekey claimed with
   * the bundle the door serves. A seal on an active session claims none.
   */
  needsOneTimePrekey(userId: string, deviceId: string, firstContact: boolean): Promise<boolean>;

  /**
   * Whether the session held active with this device is one this device started and the peer has
   * not answered (it still carries its handshake): a hand-over that must prove our roster
   * is sealed on it, not on a second new session (`DepositSealer.holdsUnansweredSession`).
   */
  holdsUnansweredSession(userId: string, deviceId: string): Promise<boolean>;

  /**
   * Seal a message for this device's own row.
   *
   * Async because the wrap key lives in the Keychain, which is a native call:
   * the adapter resolves its key material on first use rather than making the
   * composition root await a Keychain read before the app can render.
   * See `sealMessageContent` for why a local copy is sealed at all.
   */
  sealForSelf(
    text: string,
    linkPreview?: Record<string, unknown>,
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>,
    /** A send's own copy: its plaintext kept in memory until the send settles (`sendCapsules.ts`). */
    forSend?: ForSend,
  ): Promise<string>;

  /** Read back a row this device sealed. Throws; an unreadable row is not empty. */
  openOwn(sealed: string): Promise<{
    text: string;
    linkPreview?: Record<string, unknown>;
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
  }>;

  /**
   * Seal a raw attachment key for `message_attachments.encryption_key`.
   *
   * The key arrives from the encrypted body as raw bytes and must not be
   * written down that way: the database is encrypted at rest under a
   * key derived from the same wrap key, but an open database's rows are read by
   * the app, so a raw file key there would undo for the FILE exactly what sealing
   * does for the message. Sealed under the same Keychain-held key as everything else.
   */
  sealAttachmentKey(
    rawHex: string,
    /** A send's file key: kept in memory until the send settles (`sendCapsules.ts`). */
    forSend?: ForSend,
  ): Promise<string>;

  /** The raw file key again, for the download path. Throws if it will not open. */
  openAttachmentKey(sealed: string): Promise<string>;

  /**
   * Open ONE envelope addressed to this device — a device's mail,
   * not a fan-out — inside the caller's transaction. The caller owns the format
   * and must choose one the message reader refuses.
   */
  openEnvelopeRaw(input: {
    envelope: Uint8Array;
    senderUserId: string;
    nowMs: number;
    tx: Tx;
    /** The wrap key the caller's batch read before `tx` (`withWrapKeyHeld`). */
    held?: HeldWrapKey;
    /** The facts the deposit's transaction reads once (`DepositStanding`, bound to `tx`). */
    standing?: DepositStanding;
  }): Promise<RawOpenResult>;

  /**
   * Seal arbitrary bytes into each of a set of devices' pairwise sessions.
   *
   * The group layer's way in: a sender-key distribution is sealed
   * exactly like a message, so it inherits the session confirmation and the
   * post-auth commit. Exposed here rather than duplicated there because this
   * is the object that holds the pairwise configuration — one place decides
   * HOW bytes reach a device.
   */
  sealToDevices(input: {
    targets: readonly RatchetTarget[];
    /**
     * Labelled (`boundPlaintext`), never a bare payload, under the suite of each
     * session it is sealed in: a function of that suite ("a mixed pair").
     */
    plaintext: SessionPlaintext;
    nowIso: string;
    nowMs: number;
    /** Devices whose session is replaced by a new handshake (a retry's repair). */
    replaceSessionsWith?: ReadonlySet<string>;
  }): Promise<{
    envelopes: Map<string, Uint8Array>;
    sessions: SessionToSave[];
    refused: RefusedDevice[];
  }>;

  /**
   * Commit what a fan-out produced, and hand back the anchor raise.
   *
   * Separate from `fanOut` because the transaction is the caller's: the
   * sessions have to land with the message row and the outbox row or not at
   * all.
   */
  commitSessions(tx: Tx, sessions: SessionToSave[], nowIso: string): Promise<() => Promise<void>>;

  /**
   * One device of an account, this account's own included, from the account's
   * verified roster refreshed first — what a retry is answered to.
   * `target` is null when the device is not listed and valid now.
   */
  deviceTarget(
    userId: string,
    deviceId: string,
  ): Promise<{ trust: MemberTrust; target: RatchetTarget | null }>;

  /**
   * Every live device of an account from its verified roster, refreshed first —
   * what a profile grant, want or key bundle is addressed to. For
   * this account: its other devices.
   */
  devicesOf(userId: string): Promise<RatchetTarget[]>;

  /** The session this device holds with that device now (is the one a message went on still it?). */
  activeSession(userId: string, deviceId: string): Promise<ActiveSession>;
}

/** None, one this build cannot read, or the active one by its id — three facts, never folded. */
export type ActiveSession =
  { kind: "none" } | { kind: "unreadable" } | { kind: "active"; sessionId: string };
