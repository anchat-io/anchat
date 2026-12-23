/**
 * The production `DirectMessageCrypto`: rosters, sessions, and the wrap key.
 *
 * WHO IT SENDS TO is the peer's verified roster and our own (`directTargets`),
 * never a list the gateway controls.
 *
 * WHO IT ACCEPTS FROM is decided before any session is derived: a first
 * message carries its sender's account-signed credential, and
 * `authenticateInitiator` checks it against the sender's verified roster. A sender this device cannot judge yet is neither accepted nor
 * refused — the row waits for `SenderTrustRefresher`.
 *
 * A peer whose roster cannot be fetched AND verified — none published, or one
 * that fails against the pinned key — gets no message: the send fails loudly.
 * "Encrypt to a device list we cannot verify" is the one thing this design
 * exists to refuse.
 */

import { keepSendCapsule, sendCapsuleOf, type ForSend } from "@/shared/sendCapsules";
import type { ServerTime } from "@/infrastructure/time/ServerClock";
import type { RecentRosterReads } from "./RecentRosterReads";
import type { LapsedCopyRechecks } from "./LapsedCopyRechecks";
import { refuseIfThisDeviceStopped } from "./deviceRemoved";
import { logger } from "@/infrastructure/logger";
import type { ReadVia, Tx } from "@/infrastructure/db";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { RefreshPeerTrustResult } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { HeldSessionStore, RatchetSessionStore } from "@/data/crypto/v2/ratchetSessionStore";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import { HistoryLockedError, type HistoryVault } from "@/data/crypto/v2/historyVault";
import { decodeMessageBody, encodeMessageBody } from "@/data/crypto/v2/messageBody";
import type { SessionPlaintext } from "@/data/crypto/v2/boundPlaintext";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";
import { freshOuterSealKeys, freshRatchetKeys, freshRatchetKeysS2, freshX25519 } from "./freshKeys";
import {
  encryptDirectMessage,
  type RatchetTarget,
  type SessionToSave,
} from "@/core/use-cases/messages/encryptDirectMessage";
import {
  openDirectEnvelope,
  type DecryptDirectMessageDeps,
  type DecryptDirectMessageResult,
} from "@/core/use-cases/messages/decryptDirectMessage";
import {
  prepareSessionConfirm,
  presenceSharedWith,
  type PrepareSessionConfirmDeps,
  type PreparedSessionConfirm,
  type SessionConfirmRequest,
} from "@/core/use-cases/session/sessionConfirm";
import {
  deviceTarget,
  devicesOf,
  DirectMessageCryptoError,
  NoDeviceSealedError,
} from "./directTargets";
import {
  servedPrekeyBundle,
  type PrekeyBundleSource,
  type ServedSignedPrekey,
} from "@/core/use-cases/session/establishSession";
import { localMemberTrust } from "@/core/use-cases/deviceIdentity/memberTrust";
import { recordPqReplacementOn } from "@/core/use-cases/session/pqReplacement";
import { mintSenderCert } from "@/data/crypto/v2/senderCert";
import { withSenderExtensions } from "@/data/crypto/v2/dmEvent";
import { DEPOSIT_KIND, introHandshakeBody, sealDeposit } from "@/data/crypto/v2/deposit";
import { rosterHandshakeOf } from "@/infrastructure/delivery/rosterProofSource";
import {
  ENVELOPE_CONFIRM,
  ENVELOPE_HANDSHAKE,
  ENVELOPE_RATCHET,
} from "@/data/crypto/v2/directEnvelope";
import {
  OwnCopyUnreadableError,
  type ActiveSession,
  type DepositKind,
  type DepositTarget,
  type DirectMessageCrypto,
  type DmEventBody,
  type SealHow,
  type SelfSealContext,
  type RawOpenResult,
} from "./DirectMessageCrypto";

export { DirectMessageCryptoError };

export interface DirectMessageCryptoConfig {
  selfUserId: string;
  /** Server time: what "this device has lapsed" is judged by. */
  serverTime: Pick<ServerTime, "nowMs">;
  /** Once per listed lapse, a stored copy is read again before it is believed. */
  lapsedRechecks: LapsedCopyRechecks;
  /** The peer rosters verified a moment ago: a seal of the next few seconds leans on them. */
  recentRosterReads: RecentRosterReads;
  /** This device's roster id (`device_credentials.device_id`). */
  selfDeviceId: string;
  /** This device's identity X25519 pair, opened once at composition. */
  selfIdentity: { secret: Uint8Array; public: Uint8Array };
  wrapKey: Uint8Array;
  installSalt: Uint8Array;
  /**
   * The account's history (`historyVault.ts`): every own copy —
   * a body, an attachment key, a kept delivery — is sealed here, under the
   * history key while the device is unlocked and to the inbox key while it is
   * locked; never under the wrap key.
   */
  history: HistoryVault;
  /**
   * A target device's prekey bundle for `fanOut` and `sealToDevices`, on the
   * road its account's relation names (`keysByRelation.ts`). Handed in: this
   * adapter never calls `prekeys.fetch` itself, because it cannot know whether
   * the account it would name is one the server may be asked about.
   */
  prekeyBundle: PrekeyBundleSource;
  /** The signed prekey a target device serves now, on the same road. */
  servedSignedPrekey: (userId: string, deviceId: string) => Promise<ServedSignedPrekey>;
  sessions: RatchetSessionStore;
  peerTrust: PeerTrustRepository;
  /**
   * Fetch and VERIFY a peer's roster, storing it if it holds up.
   *
   * Injected rather than imported so this stays testable without a network,
   * and so the coalescing gate keeps living where every other caller finds it.
   */
  refreshPeerTrust: (peerUserId: string) => Promise<RefreshPeerTrustResult>;
  ownRoster: OwnRosterRepository;
  /** This account's key, DERIVED from the seed — what our own roster is checked against. */
  selfAccountPublicKey: Uint8Array;
  /** Re-read this account's own roster and record it. Rejects if it did not happen. */
  refreshOwnRoster: () => Promise<void>;
  /** Judges the device that started a handshake with us. */
  authenticateInitiator: DecryptDirectMessageDeps["authenticateInitiator"];
  /** Judges the device an established session belongs to. */
  judgeSendingDevice: DecryptDirectMessageDeps["judgeSendingDevice"];
  /**
   * This device's own credential, encoded, for the first messages it sends, read on the connection named (the caller's `tx` inside a
   * transaction). Rejects when the device holds none — see `ensureDeviceKeys`.
   */
  selfCredential: (via: ReadVia) => Promise<Uint8Array>;
  prekeySecrets: DevicePrekeySecretRepository;
  /**
   * This device's Ed25519 signing key (`seed ‖ public`), opened from the sealed
   * identity row on each call and never cached here: it signs a
   * sender certificate per deposit, and lives no longer than that seal.
   */
  loadDeviceSigningKey: () => Promise<Uint8Array>;
}

export class DirectMessageCryptoAdapter implements DirectMessageCrypto {
  private resolved: Promise<DirectMessageCryptoConfig> | null = null;

  /**
   * Takes a LOADER, not a config.
   *
   * Everything this needs — the wrap key, the device identity, the roster id —
   * comes from the Keychain and the local database, and the composition root
   * runs before either is necessarily ready. Resolving on first use keeps the
   * app's startup free of a native Keychain read, and the promise is cached so
   * a hundred concurrent sends resolve it once.
   */
  constructor(private readonly load: () => Promise<DirectMessageCryptoConfig>) {}

  private config(): Promise<DirectMessageCryptoConfig> {
    // Not cached on failure: a device that was not provisioned yet must be able
    // to succeed later, rather than holding a rejected promise for the session.
    if (!this.resolved) {
      this.resolved = this.load().catch(err => {
        this.resolved = null;
        throw err;
      });
    }
    return this.resolved;
  }

  /**
   * `forSend`: the copy a send on its way hands on (the tap's, an edit's, the one the upload
   * puts the fetch caps into): its plaintext is kept in memory until the send settles, and
   * `openOwn` answers from there first (`sendCapsules.ts`), vault or not.
   */
  async sealForSelf(
    text: string,
    linkPreview?: Record<string, unknown>,
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>,
    forSend?: ForSend,
  ): Promise<string> {
    const config = await this.config();
    const body = encodeMessageBody({ text, linkPreview, attachmentKeys });
    const sealed = config.history.sealText(body);
    if (forSend) keepSendCapsule(sealed, new TextEncoder().encode(body), forSend);
    return sealed;
  }

  /** `forSend`: a send's file key, kept as `sealForSelf` keeps its copy. */
  async sealAttachmentKey(rawHex: string, forSend?: ForSend): Promise<string> {
    const config = await this.config();
    const sealed = config.history.sealText(rawHex);
    if (forSend) keepSendCapsule(sealed, new TextEncoder().encode(rawHex), forSend);
    return sealed;
  }

  /**
   * `HistoryLockedError` while the device is locked: the caller waits for the unlock. A key a
   * send on its way sealed is answered from memory (`sendCapsules.ts`), vault or not: the send
   * already holds it.
   */
  async openAttachmentKey(sealed: string): Promise<string> {
    const held = sendCapsuleOf(sealed);
    if (held !== undefined) return textOfCapsule(held);
    const config = await this.config();
    return config.history.openText(sealed, "attachment key");
  }

  async openOwn(sealed: string): Promise<{
    text: string;
    linkPreview?: Record<string, unknown>;
    attachmentKeys?: Record<string, { key: string; thumbnailKey?: string; name?: string }>;
  }> {
    // A copy a send on its way sealed: from memory, vault or not (`sendCapsules.ts`).
    const held = sendCapsuleOf(sealed);
    if (held !== undefined) return decodeMessageBody(textOfCapsule(held));
    // The config load is OUTSIDE the catch below: a Keychain that is not
    // readable yet (before first unlock, before provisioning) rejects here and
    // reaches the caller as what it is, a failure to retry.
    const config = await this.config();
    try {
      return decodeMessageBody(config.history.openText(sealed, "own copy"));
    } catch (err) {
      // Locked is not unreadable: the copy opens after the unlock, so the lock
      // reaches the caller as itself and the caller waits (`HistoryLockedError`).
      if (err instanceof HistoryLockedError) throw err;
      throw new OwnCopyUnreadableError(err);
    }
  }

  /**
   * Seal the confirmation a `session.confirm` row owes, or say why
   * it is moot. A removed device confirms nothing, as it sends nothing.
   */
  async prepareSessionConfirm(
    input: { mailId: string; request: SessionConfirmRequest },
    store: (tx: Tx, sealed: Record<string, unknown>) => Promise<void>,
    db: PrepareSessionConfirmDeps["db"] & Parameters<typeof presenceSharedWith>[0],
  ): Promise<PreparedSessionConfirm> {
    const config = await this.config();
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    return prepareSessionConfirm(input, store, {
      sessions: config.sessions,
      selfUserId: config.selfUserId,
      presenceShared: peerUserId => presenceSharedWith(db, config.selfUserId, peerUserId),
      db,
      freshRatchetKeys,
      freshRatchetKeysS2,
      deviceNowMs: () => Date.now(),
    });
  }

  /**
   * Run a batch (a page of deposits, a turn of seals, a page of device mail) with the wrap key
   * of the account these sessions are this stack's — the session store's own (`holdWrapKey`) —
   * read once before it and wiped after it.
   */
  async holdWrapKey<T>(work: (held: HeldWrapKey) => Promise<T>): Promise<T> {
    const config = await this.config();
    return config.sessions.holdWrapKey(work);
  }

  /**
   * Open ONE envelope addressed to this device — not a fan-out — inside the
   * caller's transaction: a device's mail (`device-mail.fetch`).
   * The one opener of a single envelope here.
   *
   * `held`: the wrap key the caller's batch read before its transaction: the session is
   * opened and saved with it, and no Keychain read waits inside `tx`. `standing`: the facts the
   * deposit's transaction reads once (`DepositStanding`): the sender's purge is asked through it.
   */
  async openEnvelopeRaw(input: {
    envelope: Uint8Array;
    senderUserId: string;
    nowMs: number;
    tx: Tx;
    held?: HeldWrapKey;
    standing?: DepositStanding;
  }): Promise<RawOpenResult> {
    const config = await this.config();
    const sessions =
      input.held || input.standing
        ? config.sessions.holding(input.held, input.standing)
        : config.sessions;
    const result = await openDirectEnvelope(
      input.envelope,
      { senderUserId: input.senderUserId, nowMs: input.nowMs, via: input.tx },
      {
        sessions,
        authenticateInitiator: config.authenticateInitiator,
        // A deposit's sender's roster, judged on the row the rest of its open reads.
        judgeSendingDevice: input.standing
          ? (userId, deviceId, via) =>
              config.judgeSendingDevice(userId, deviceId, via, input.standing)
          : config.judgeSendingDevice,
        prekeySecrets: config.prekeySecrets,
        selfDeviceId: config.selfDeviceId,
        wrapKey: config.wrapKey,
        installSalt: config.installSalt,
        domain: "msg",
      },
    );
    return this.rawResult(result, input.senderUserId, input.nowMs, config, sessions);
  }

  /** What an open becomes: the commit that saves its session, or the recovery a failure owes. */
  private rawResult(
    result: DecryptDirectMessageResult,
    senderUserId: string,
    nowMs: number,
    config: DirectMessageCryptoConfig,
    sessions: Pick<HeldSessionStore, "sealInto" | "forget">,
  ): RawOpenResult {
    const input = { senderUserId, nowMs };
    if (!result.ok) {
      if (!result.forgetSession) return result;
      const dead = result.forgetSession;
      return {
        ...result,
        recover: (tx: Tx) => sessions.forget(input.senderUserId, dead.deviceId, dead.sessionId, tx),
      };
    }

    return {
      ok: true,
      plaintext: result.plaintext,
      senderDeviceId: result.senderDeviceId,
      suite: result.suite,
      confirmed: result.confirmed,
      ...(result.initiatorCredential ? { initiatorCredential: result.initiatorCredential } : {}),
      commit: async (tx: Tx) => {
        const target = result.session.target;
        const pending = await sessions.sealInto(tx, {
          peerUserId: result.session.peerUserId,
          peerDeviceId: result.session.peerDeviceId,
          state: result.session.state,
          nowIso: new Date(input.nowMs).toISOString(),
          // The peer wrote on this session, so it is the one to answer on — whether it was stored already or a handshake just made it.
          write:
            target.kind === "handshake"
              ? { kind: "handshake", activate: true }
              : {
                  kind: "receive",
                  sessionId: result.session.state.sessionId,
                  version: target.version,
                  activate: true,
                },
          handshakes: result.session.handshakes,
        });
        if (result.consumedOneTimePrekeyId) {
          // Deleting it is the forward-secrecy boundary, and it commits
          // with the session that used it or not at all.
          await config.prekeySecrets.deleteOneTimePrekey(
            config.selfDeviceId,
            result.consumedOneTimePrekeyId,
            tx,
          );
        }
        return pending.raise;
      },
    };
  }

  async sealToDevices(input: {
    targets: readonly RatchetTarget[];
    plaintext: SessionPlaintext;
    nowIso: string;
    nowMs: number;
    replaceSessionsWith?: ReadonlySet<string>;
  }) {
    const config = await this.config();
    // Sender-key hand-overs and archive answers come through here: a removed
    // device hands nobody anything either.
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    const result = await encryptDirectMessage(
      {
        plaintext: input.plaintext,
        targets: input.targets,
        nowIso: input.nowIso,
        nowMs: input.nowMs,
        replaceSessionsWith: input.replaceSessionsWith,
      },
      {
        prekeyBundle: config.prekeyBundle,
        sessions: config.sessions,
        sessionsVia: "fresh",
        domain: "msg",
        servedSignedPrekeyId: config.servedSignedPrekey,
        selfDeviceId: config.selfDeviceId,
        selfIdentity: config.selfIdentity,
        selfCredential: config.selfCredential,
        installSalt: config.installSalt,
        freshRatchetKeys,
        freshRatchetKeysS2,
        freshEphemeralKeys: freshX25519,
        freshOuterSealKeys,
        serverTime: config.serverTime,
      },
    );
    return {
      envelopes: result.envelopes,
      sessions: result.sessions,
      refused: result.refused,
      timing: result.timing,
    };
  }

  async deviceTarget(userId: string, deviceId: string) {
    const config = await this.config();
    return deviceTarget(userId, deviceId, config);
  }

  async devicesOf(userId: string) {
    const config = await this.config();
    return devicesOf(userId, config);
  }

  async activeSession(userId: string, deviceId: string): Promise<ActiveSession> {
    const config = await this.config();
    const loaded = await config.sessions.loadVersioned(userId, deviceId, "fresh");
    if (!loaded) return { kind: "none" };
    if (loaded.state === null) return { kind: "unreadable" };
    return { kind: "active", sessionId: loaded.state.sessionId };
  }

  async selfSealContext(): Promise<SelfSealContext> {
    const config = await this.config();
    const own = await config.ownRoster.find(config.selfUserId, "fresh");
    if (!own) throw new DirectMessageCryptoError("this device holds no roster of its own account");
    return {
      deviceSigningKey: await config.loadDeviceSigningKey(),
      ownRosterVersion: own.roster_version,
      serverNowMs: config.serverTime.nowMs(),
    };
  }

  async needsOneTimePrekey(
    userId: string,
    deviceId: string,
    newSession: boolean,
  ): Promise<boolean> {
    // A first contact and a hand-over forced to a new session for its proof always start one
    // (see `replaceSessionsWith` below), so their handshake takes the one-time prekey.
    if (newSession) return true;
    const config = await this.config();
    const held = await config.sessions.sessionsForPeer(userId, "fresh");
    return !held.some(s => s.deviceId === deviceId && s.active);
  }

  async holdsUnansweredSession(userId: string, deviceId: string): Promise<boolean> {
    const config = await this.config();
    // The very predicate the seal carries a handshake again by (`encryptDirectMessage`'s
    // `pending`): a session we started, awaiting the responder's confirmation, with its
    // handshake kept. Fresh: the previous seal or receive may just have committed it.
    // MUTATION: `false` — every reseal of a hand-over that needs its proof starts another
    //   session and spends another one-time prekey while the first is unanswered.
    const loaded = await config.sessions.loadVersioned(userId, deviceId, "fresh");
    const state = loaded?.state ?? null;
    return state !== null && state.expectConfirmation !== null && state.pendingHandshake !== null;
  }

  async sealDepositFor(
    tx: Tx,
    body: DmEventBody,
    target: DepositTarget,
    self: SelfSealContext,
    how: SealHow,
    held?: HeldWrapKey,
  ): Promise<{
    blob: Uint8Array;
    kind: DepositKind;
    sessionId: string;
    raiseAnchor: () => Promise<void>;
  }> {
    const { firstContact } = how;
    if (firstContact && how.newSession) {
      throw new DirectMessageCryptoError(
        "a first contact starts its session already: no newSession",
      );
    }
    if (firstContact && how.proofRequired) {
      throw new DirectMessageCryptoError("a first contact carries its reply door, never a proof");
    }
    // A new session is asked for the proof it carries: without one it is a handshake the peer
    // judges by what it holds, which is the very thing it lacks.
    if ((how.newSession || how.proofRequired) && !how.rosterProof) {
      throw new DirectMessageCryptoError("a proof required with no roster proof to carry");
    }
    if (how.newSession && !how.proofRequired) {
      throw new DirectMessageCryptoError("a new session is asked for a required proof alone");
    }
    // A first contact, and a hand-over forced to a new session for its proof, start one.
    const startsSession = firstContact !== undefined || how.newSession === true;
    const config = await this.config();
    // The wrap key the seal's turn read before its transaction, when it holds one: the session
    // is loaded and saved with it, and no Keychain read waits inside `tx`.
    const sessions = held ? config.sessions.holding(held) : config.sessions;
    // A removed device deposits nothing, as it seals nothing. Read
    // through the deposit's own transaction: this runs inside it.
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, tx);
    // The roster the bundle must belong to, as this device holds it — read in
    // the deposit's transaction, never fetched: the door served it, and C3
    // verified and stored it before any job of this device was planned.
    const trust = await localMemberTrust(
      target.userId,
      {
        selfUserId: config.selfUserId,
        selfAccountPublicKey: config.selfAccountPublicKey,
        peerTrust: config.peerTrust,
        ownRoster: config.ownRoster,
      },
      tx,
    );
    if (!trust) {
      throw new DirectMessageCryptoError(`no verified roster for ${target.userId} to seal to`);
    }
    // The certificate for THIS device in THIS epoch, and the moment of the seal: the deposit must reach the server within the accept window of it.
    // The certificate keeps suite 1 (not a session's object); the event
    // names the suite of the session it is sealed in, known only inside the seal, so the plaintext is a function of it.
    const extensions = {
      senderCert: mintSenderCert({
        suite: CURRENT_SUITE.id,
        senderUserId: config.selfUserId,
        senderDeviceId: config.selfDeviceId,
        rosterVersion: self.ownRosterVersion,
        recipientUserId: target.userId,
        recipientDeviceId: target.deviceId,
        nowMs: self.serverNowMs,
        deviceSecretKey: self.deviceSigningKey,
      }),
      sealedAtMs: self.serverNowMs,
    };
    const plaintext = (suite: number) => withSenderExtensions(body, extensions, suite);
    const now = Date.now();
    const result = await encryptDirectMessage(
      {
        plaintext,
        targets: [
          {
            userId: target.userId,
            deviceId: target.deviceId,
            accountPublicKey: trust.accountPublicKey,
            roster: trust.roster,
          },
        ],
        nowIso: new Date(now).toISOString(),
        nowMs: now,
        // A first contact starts a new session: it is a new generation
        // of the relation, and a session this device kept from an earlier
        // one (a request cancelled, declined or deleted, then asked again) would
        // carry it as a ratchet message the stranger's door refuses. The old
        // session stays for reading what is still in flight on it.
        // A second request was refused
        // `first-contact-has-session` and erased.
        // A hand-over forced to a new session is the same: the peer has named no other
        // door of ours to read our roster through, so the deposit must be a handshake carrying
        // the proof (0x06).
        ...(startsSession ? { replaceSessionsWith: new Set([target.deviceId]) } : {}),
      },
      {
        // The delivery plane: the door's bundle, never `prekeys.fetch`.
        prekeyBundle: servedPrekeyBundle(target, target.prekeyBundle),
        sessions,
        sessionsVia: tx,
        domain: "msg",
        selfDeviceId: config.selfDeviceId,
        selfIdentity: config.selfIdentity,
        selfCredential: config.selfCredential,
        installSalt: config.installSalt,
        freshRatchetKeys,
        freshRatchetKeysS2,
        freshEphemeralKeys: freshX25519,
        freshOuterSealKeys,
        serverTime: config.serverTime,
        // The signed prekey the door serves now, WITH its bundle: the evidence an
        // unanswered session is replaced on and the advertisement an
        // established one is compared with ("and on every bundle
        // fetch"), from the same answer. The id alone compared nothing, on the path
        // nearly every DM takes.
        // MUTATION: `kind: "served"` — a DM never compares the advertisement, and a
        // pair never moves up a suite through its messages.
        servedSignedPrekeyId: async () => ({
          kind: "advertised",
          spkId: target.prekeyBundle.signedPrekey.spkId,
          bundle: target.prekeyBundle,
        }),
      },
    );
    const envelope = result.envelopes.get(target.deviceId);
    if (!envelope) {
      throw new NoDeviceSealedError(
        `deposit to ${target.deviceId} not sealed: ${result.refused.map(r => r.reason).join(",")}`,
        result.refused,
      );
    }
    if (result.oneTimePrekeyExhausted.length > 0) {
      // A handshake with no one-time prekey has no DH4 — said, never absorbed.
      logger.warn("sealDepositFor.one_time_prekey_exhausted", { deviceId: target.deviceId });
    }
    // A first contact is a handshake, or it is not one: a session
    // already held means this device is no stranger to that device, and the
    // caller's reply door would be handed to someone who has ours already.
    if (firstContact && envelope[0] !== ENVELOPE_HANDSHAKE) {
      throw new FirstContactNotHandshakeError(target.deviceId);
    }
    // A hand-over that must prove our roster: anything but a handshake carries no proof, and the
    // peer could never judge it. Asked for a new session, that is the encryption not doing what
    // it was asked; sealed on our unanswered session, the peer answered it between the scheduler's
    // look and this seal — named, the attempt counted, and the next pass forces a new one.
    // MUTATION: not held — a ratchet goes out as the hand-over and waits `sender-unknown`.
    if (how.proofRequired && envelope[0] !== ENVELOPE_HANDSHAKE) {
      if (how.newSession) {
        throw new DirectMessageCryptoError(
          `a new session to ${target.deviceId} came out of the encryption as no handshake`,
        );
      }
      throw new HandoverSessionAnsweredError(target.deviceId);
    }
    // A first contact carries its reply door (0x05); a handshake to a contact carries this
    // account's roster proof when it was prepared (0x06); anything else is its envelope.
    // Made BEFORE the sessions are written: a required proof that cannot ride throws with nothing
    // of the seal written.
    const { kind, body: depositBody } = firstContact
      ? {
          kind: DEPOSIT_KIND.INTRO_HANDSHAKE as DepositKind,
          body: introHandshakeBody(firstContact.replyDoorToken, envelope),
        }
      : how.rosterProof && envelope[0] === ENVELOPE_HANDSHAKE
        ? rosterHandshakeOf(
            how.rosterProof,
            envelope,
            config.selfUserId,
            config.selfDeviceId,
            how.proofRequired === true,
          )
        : { kind: depositKindOf(envelope[0]), body: envelope };
    const raise = await this.commitSessions(
      tx,
      result.sessions,
      new Date(now).toISOString(),
      sessions,
    );
    const blob = sealDeposit({
      suite: target.credentialSuite,
      mailboxId: target.mailboxId,
      recipient: {
        x25519Pub: target.deliveryX25519Pub,
        mlkemPub: target.deliveryMlkemPub,
        deliveryKeysHash: target.deliveryKeysHash,
      },
      kind,
      senderUserId: config.selfUserId,
      senderDeviceId: config.selfDeviceId,
      body: depositBody,
      tell: how.tell,
    });
    // The session the envelope stepped: the one a retry of this copy is
    // answered on (`message_addressed_devices`).
    const stepped = result.sessions.find(s => s.peerDeviceId === target.deviceId);
    if (!stepped) {
      throw new Error(`sealDepositFor: the seal to ${target.deviceId} stepped no session`);
    }
    return { blob, kind, sessionId: stepped.state.sessionId, raiseAnchor: raise };
  }

  /** `store`: where the sessions are saved — the store, or a batch's view of it holding the wrap key. */
  async commitSessions(
    tx: Tx,
    sessions: SessionToSave[],
    nowIso: string,
    store?: Pick<HeldSessionStore, "sealInto" | "floors" | "pqReserve">,
  ): Promise<() => Promise<void>> {
    const config = await this.config();
    const into = store ?? config.sessions;
    const pending: { raise(): Promise<void> }[] = [];
    for (const session of sessions) {
      // A braid replacement's cap, in the transaction that stores the replacing
      // session: the seal could not write it when it ran outside one.
      if (session.pqReplacement) {
        const r = session.pqReplacement;
        await recordPqReplacementOn(r.verdict, r.replaced, r.peer, into.floors, r.atMs, tx);
        // Its reserve is emptied once this commit landed: a rollback leaves the
        // handshake for the next seal to use, never a second fetch.
        pending.push({
          raise: async () => into.pqReserve.release(r.peer, r.reserveToken),
        });
      }
      pending.push(
        await into.sealInto(tx, {
          peerUserId: session.peerUserId,
          peerDeviceId: session.peerDeviceId,
          state: session.state,
          nowIso,
          write: { kind: "send", expected: session.expected },
        }),
      );
    }
    // Whether a replaced session left a device without our sender keys is no
    // longer signalled from here: the group send compares the session each key
    // was sealed into with the one held now (`owedSenderKeyDevices`).
    return async () => {
      for (const p of pending) await p.raise();
    };
  }
}

/** The deposit kind of a pairwise envelope: how its body is opened. */
function depositKindOf(envelopeKind: number): DepositKind {
  if (envelopeKind === ENVELOPE_RATCHET) return DEPOSIT_KIND.RATCHET;
  if (envelopeKind === ENVELOPE_CONFIRM) return DEPOSIT_KIND.CONFIRM;
  if (envelopeKind === ENVELOPE_HANDSHAKE) return DEPOSIT_KIND.HANDSHAKE;
  throw new DirectMessageCryptoError(`an envelope of kind ${envelopeKind} is no deposit kind`);
}

/**
 * A hand-over that must prove our roster was sealed on the session this device started and the
 * peer had not answered — and the seal found it answered (the peer's confirmation landed between
 * the scheduler's look and the seal): the envelope is a ratchet, which carries no proof. Not a
 * refusal: the attempt is counted, and the next pass, finding no unanswered session, forces a
 * new one. Nothing was committed (thrown before the session commit).
 */
export class HandoverSessionAnsweredError extends DirectMessageCryptoError {
  constructor(deviceId: string) {
    super(`the unanswered session with ${deviceId} a required proof was to ride was answered`);
    this.name = "HandoverSessionAnsweredError";
  }
}

/**
 * A first-contact deposit (kind 0x05) came out of the encryption as no
 * handshake. A first contact replaces any session held with the device, so this
 * is the encryption not doing what it was asked: final for that seal, a defect
 * to fix, never a relation to work around.
 */
export class FirstContactNotHandshakeError extends DirectMessageCryptoError {
  constructor(deviceId: string) {
    super(`a first contact to ${deviceId} found a session already held`);
    this.name = "FirstContactNotHandshakeError";
  }
}

/** A capsule's text, its bytes zeroed once read (each read is a copy of its own). */
function textOfCapsule(bytes: Uint8Array): string {
  try {
    return new TextDecoder().decode(bytes);
  } finally {
    bytes.fill(0);
  }
}
