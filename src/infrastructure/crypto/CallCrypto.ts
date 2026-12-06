/**
 * The seam between call signaling and the v2 machinery.
 *
 * `CallSignaling` decides WHAT goes to WHOM in a call; this decides how bytes
 * reach a device. It is the call counterpart of `DirectMessageCrypto`, built
 * from the same configuration — the device identity, its credential, the wrap
 * key, the verified rosters — so a call is sealed to exactly the devices a
 * message would be, and opened under exactly the same judgement of who sent it.
 *
 * TWO CHANNELS (`CallFrameChannel`):
 *
 * - A 1:1 call's sessions live in the `CallSessionStore` of that call, handed
 *   in by the caller and gone when the call is (3A.1).
 * - A group call's control frames — started, ended, join, leave, mute — ride the
 *   pairwise MESSAGE sessions, the channel sender keys are handed over on
 *   (3A.4). Per device, from verified rosters, so a
 *   member or device the group removed is simply not addressed. Not the group
 *   sender keys: those step inside a message's transaction and, in a public
 *   group, are the archive key every past member still holds.
 */

import { LABEL_CALL_FRAME, openLabelledText, sealLabelled } from "@/data/crypto/v2/boundPlaintext";
import type { PrekeyBundleSource } from "@/core/use-cases/session/establishSession";
import { requireSameSuite, SuiteMismatchError } from "@/data/crypto/v2/cipherSuite";
import { refuseIfThisDeviceStopped } from "./deviceRemoved";
import { peerTargets } from "./directTargets";
import type { DirectMessageCryptoConfig } from "./DirectMessageCryptoAdapter";
import { freshOuterSealKeys, freshRatchetKeys, freshRatchetKeysS2, freshX25519 } from "./freshKeys";
import { encodeCallFrame, parseCallFrame } from "@/data/crypto/v2/callFrame";
import { envelopeKind, ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import {
  ConcurrentStateWrite,
  retryOnConcurrentStateWrite,
} from "@/data/repositories/ConcurrentStateWrite";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { DirectMessageCrypto } from "./DirectMessageCrypto";
import {
  CallSessionStore,
  openCallFrame,
  sealCallFrame,
  withSessionSuites,
} from "@/core/use-cases/calls/callSessions";
import type { RatchetTarget, RefusedDevice } from "@/core/use-cases/messages/encryptDirectMessage";
import type { DecryptDirectFailure } from "@/core/use-cases/messages/decryptDirectMessage";
import { inSessionSendLanes } from "@/data/crypto/v2/sessionSendLane";

export { CallSessionStore };

class CallCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallCryptoError";
  }
}

type CallOpenResult =
  | { ok: true; data: Record<string, unknown>; senderDeviceId: string }
  | {
      ok: false;
      /**
       * `not-a-frame` — not a v2 call frame at all. `not-for-this-device` — a
       * frame that carries no envelope for this device: ordinary for a device
       * the sender did not know of, or a frame meant for the other side of a
       * call on a topic both read. Neither is a failure to decrypt, and they
       * are not reported as one.
       */
      reason: "not-a-frame" | "not-for-this-device" | "unexpected-envelope" | DecryptDirectFailure;
      detail?: string;
    };

export interface CallCrypto {
  /** This device's roster id — the key its envelope is filed under. */
  selfDeviceId(): Promise<string>;
  /**
   * The devices a call to `userId` rings: every device on their verified
   * roster (`peerTargets`). Throws when no verified roster is held or fetched.
   */
  targetsFor(userId: string): Promise<RatchetTarget[]>;
  /**
   * Seal one signaling payload for each target on this call's sessions, as a
   * frame ready to publish. Throws if no target at all could be sealed to: a
   * frame that reaches nobody would read on the other side exactly like one
   * that failed to open.
   */
  seal(
    store: CallSessionStore,
    data: Record<string, unknown>,
    targets: readonly RatchetTarget[],
  ): Promise<{ frame: Record<string, unknown>; refused: RefusedDevice[] }>;
  /**
   * Open this device's envelope in a 1:1 frame from `senderUserId`.
   *
   * `expect` says which envelope may be here, and nothing else is opened:
   * "handshake" for an invite — the one frame that creates a call's session —
   * and "session" for every frame after it, which must ride a session the
   * invite made. A handshake arriving on a call topic is never legitimate:
   * opened there, it would let any account that learned the call id start a
   * session of its own inside someone else's call.
   */
  open(
    store: CallSessionStore,
    frame: unknown,
    senderUserId: string,
    expect: "handshake" | "session",
  ): Promise<CallOpenResult>;
  /**
   * Seal a group call's control frame for every device of `userIds`, on the
   * pairwise message sessions. `whole` carries every envelope: signaling-relay
   * delivers that one frame to each party's inbox, and each device opens its
   * own envelope (a per-member split was built and never sent).
   * Throws if no device at all could be sealed to.
   */
  sealForMembers(
    data: Record<string, unknown>,
    userIds: readonly string[],
  ): Promise<{
    whole: Record<string, unknown>;
    refused: RefusedDevice[];
    /** Members with no verified roster: not addressed, and said so. */
    unverifiedMembers: string[];
  }>;
  /** Open this device's envelope in a group call frame from `senderUserId`. */
  openFromMember(frame: unknown, senderUserId: string): Promise<CallOpenResult>;
}

/** What a call needs beyond the direct-message configuration. */
export interface CallCryptoConfig extends DirectMessageCryptoConfig {
  /**
   * Delete a consumed one-time prekey's private half in its own transaction. Rejects when there was nothing to delete: the key was spent by
   * another open already, and a second session derived from it must not stand.
   */
  consumeOneTimePrekey: (keyId: string) => Promise<void>;
  /**
   * Where a call's handshake reads the peer device's bundle: the
   * contact's door, call pool (`makeDoorPrekeyBundle`). Never `prekeys.fetch`,
   * which would tell the server who calls whom.
   */
  callPrekeyBundle: PrekeyBundleSource;
  /** The message machinery a group call's control frames ride on. */
  direct: Pick<DirectMessageCrypto, "sealToDevices" | "commitSessions" | "openEnvelopeRaw">;
  runInTransaction: <T>(work: (tx: Tx) => Promise<T>) => Promise<T>;
}

export class CallCryptoAdapter implements CallCrypto {
  private resolved: Promise<CallCryptoConfig> | null = null;

  /** A loader, not a config — the same reason as `DirectMessageCryptoAdapter`. */
  constructor(private readonly load: () => Promise<CallCryptoConfig>) {}

  private config(): Promise<CallCryptoConfig> {
    if (!this.resolved) {
      this.resolved = this.load().catch(err => {
        this.resolved = null;
        throw err;
      });
    }
    return this.resolved;
  }

  async selfDeviceId(): Promise<string> {
    return (await this.config()).selfDeviceId;
  }

  async targetsFor(userId: string): Promise<RatchetTarget[]> {
    return peerTargets(userId, await this.config());
  }

  async seal(
    store: CallSessionStore,
    data: Record<string, unknown>,
    targets: readonly RatchetTarget[],
  ): Promise<{ frame: Record<string, unknown>; refused: RefusedDevice[] }> {
    const config = await this.config();
    // A removed device rings nobody, as it sends nothing else.
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    const now = Date.now();
    const sealed = await sealCallFrame(
      store,
      {
        plaintext: JSON.stringify(data),
        targets,
        nowIso: new Date(now).toISOString(),
        nowMs: now,
      },
      {
        // Through the contact's door, call pool.
        prekeyBundle: config.callPrekeyBundle,
        selfDeviceId: config.selfDeviceId,
        selfIdentity: config.selfIdentity,
        selfCredential: config.selfCredential,
        installSalt: config.installSalt,
        freshRatchetKeys,
        freshRatchetKeysS2,
        freshEphemeralKeys: freshX25519,
        freshOuterSealKeys,
        serverTime: config.serverTime,
        // The pair's floor, read-only: a call never runs a pair below it.
        callFloors: config.sessions.floors,
      },
    );
    if (sealed.envelopes.size === 0) {
      throw new CallCryptoError(
        `no device could be sealed to: ${sealed.refused
          .map(r => `${r.userId}/${r.deviceId} (${r.reason})`)
          .join(", ")}`,
      );
    }
    return { frame: encodeCallFrame(sealed.envelopes, "call"), refused: sealed.refused };
  }

  async open(
    store: CallSessionStore,
    frame: unknown,
    senderUserId: string,
    expect: "handshake" | "session",
  ): Promise<CallOpenResult> {
    const config = await this.config();
    // A removed device reads nothing, as it sends nothing: it must not ring.
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    // A caller that vanished rings nobody: its sessions went with it
    // and an invite from it would spend a one-time prekey on a session nothing
    // may keep. Before the frame is read, as in `openDirectEnvelope`,
    // whose own look cannot see the tombstone from a call's in-memory store.
    if (await config.sessions.senderPurged(senderUserId, "fresh")) {
      logger.warn("call.open_refused_sender_purged");
      return { ok: false, reason: "sender-purged" };
    }
    const mine = this.envelopeFor(frame, config.selfDeviceId, "call");
    if (!mine.ok) return mine;
    const envelope = mine.envelope;
    let isHandshake: boolean;
    try {
      isHandshake = envelopeKind(envelope) === ENVELOPE_HANDSHAKE;
    } catch (err) {
      return { ok: false, reason: "malformed", detail: message(err) };
    }
    if (isHandshake !== (expect === "handshake")) {
      return {
        ok: false,
        reason: "unexpected-envelope",
        detail:
          expect === "handshake"
            ? "an invite that is not a handshake"
            : "a handshake where a session frame belongs",
      };
    }

    const attempt = () =>
      openCallFrame(
        store,
        { envelope, senderUserId, nowMs: Date.now(), declaredSuite: mine.suite },
        {
          authenticateInitiator: config.authenticateInitiator,
          judgeSendingDevice: config.judgeSendingDevice,
          prekeySecrets: config.prekeySecrets,
          selfDeviceId: config.selfDeviceId,
          wrapKey: config.wrapKey,
          installSalt: config.installSalt,
          consumeOneTimePrekey: config.consumeOneTimePrekey,
          callFloors: config.sessions.floors,
        },
      );

    let opened = await attempt();
    if (!opened.ok && opened.reason === "initiator-unverified" && expect === "handshake") {
      // A caller this device cannot judge YET — a contact's new phone, or a
      // roster older than the device. A message waits for the refresher; a
      // ringing call cannot, so the roster is fetched and verified now and the
      // frame judged once more. Nothing was kept by the first attempt.
      await config.refreshPeerTrust(senderUserId);
      opened = await attempt();
    }
    if (!opened.ok) return opened;
    return parsePayload(opened.plaintext, opened.senderDeviceId);
  }

  async sealForMembers(
    data: Record<string, unknown>,
    userIds: readonly string[],
  ): ReturnType<CallCrypto["sealForMembers"]> {
    const config = await this.config();
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    const targets: RatchetTarget[] = [];
    const unverifiedMembers: string[] = [];
    for (const userId of userIds) {
      try {
        targets.push(...(await peerTargets(userId, config)));
      } catch (err) {
        // A member whose devices cannot be verified is not sealed to — the
        // alternative is sealing to a device list the server chose.
        unverifiedMembers.push(userId);
        logger.warn("call.group_frame.member_unverified", { userId, error: message(err) });
      }
    }
    // NOT a message body. These envelopes ride the message sessions, so a
    // server could splice one into the message stream; the call-frame label
    // is what the message reader refuses (and this reader refuses a body).
    // Each envelope's plaintext names the suite of the session it is sealed on.
    const control = JSON.stringify({ call_control: data });
    const plaintext = (suite: number) => sealLabelled(LABEL_CALL_FRAME, control, suite);

    // Every member device's send lane, from the seals to the raise: a deposit seal to one
    // of them committing between this commit and its raise would leave that session two sends
    // ahead of its anchor. Every retry inside it.
    // MUTATION: no lane — a call frame and a deposit seal commit a gap of two.
    const sealed = await inSessionSendLanes(config.selfUserId, targets, () =>
      retryOnConcurrentStateWrite(
        async () => {
          const now = Date.now();
          const nowIso = new Date(now).toISOString();
          const result = await config.direct.sealToDevices({
            targets,
            plaintext,
            nowIso,
            nowMs: now,
          });
          // The sessions this stepped land before anything leaves, as a message's
          // do; the anchor is raised after the commit, never before.
          const raise = await config.runInTransaction(tx =>
            config.direct.commitSessions(tx, result.sessions, nowIso),
          );
          await raise();
          return result;
        },
        (err: ConcurrentStateWrite, attempt: number) =>
          logger.info("call.group_frame.state_moved", { attempt, detail: err.message }),
      ),
    );

    if (sealed.envelopes.size === 0) {
      throw new CallCryptoError(
        `no member device could be sealed to (${targets.length} targets, ${unverifiedMembers.length} members unverified)`,
      );
    }
    return {
      whole: encodeCallFrame(withSessionSuites(sealed.envelopes, sealed.sessions), "message"),
      refused: sealed.refused,
      unverifiedMembers,
    };
  }

  async openFromMember(frame: unknown, senderUserId: string): Promise<CallOpenResult> {
    const config = await this.config();
    await refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, "fresh");
    const mine = this.envelopeFor(frame, config.selfDeviceId, "message");
    if (!mine.ok) return mine;
    // Opened and committed in one transaction, as a message is: the session it
    // stepped lands with nothing else, and a failure keeps nothing.
    const attempt = async (): Promise<CallOpenResult> => {
      const outcome = await config.runInTransaction(async tx => {
        // This device's envelope alone, opened as one: the frame was the map.
        const opened = await config.direct.openEnvelopeRaw({
          envelope: mine.envelope,
          senderUserId,
          nowMs: Date.now(),
          tx,
        });
        if (!opened.ok) {
          if (opened.recover) await opened.recover(tx);
          return {
            result: { ok: false, reason: opened.reason, detail: opened.detail } as CallOpenResult,
            raise: null,
          };
        }
        // Read BEFORE the session step commits: a message envelope spliced
        // into a call frame is refused without being consumed, so the message
        // it was stays deliverable instead of arriving later as a replay.
        const control = readCallControl(opened.plaintext, mine.suite, opened.suite);
        if (!control.ok) return { result: control, raise: null };
        return {
          result: {
            ok: true,
            data: control.data,
            senderDeviceId: opened.senderDeviceId,
          } as CallOpenResult,
          raise: await opened.commit(tx),
        };
      });
      if (outcome.raise) await outcome.raise();
      return outcome.result;
    };

    let opened = await attempt();
    if (!opened.ok && opened.reason === "initiator-unverified") {
      // A member's device this device cannot judge yet — the same one-shot
      // refresh as a 1:1 invite, for the same reason: a call cannot wait for
      // the background refresher.
      await config.refreshPeerTrust(senderUserId);
      opened = await attempt();
    }
    return opened;
  }

  private envelopeFor(
    frame: unknown,
    selfDeviceId: string,
    channel: "call" | "message",
  ):
    | { ok: true; envelope: Uint8Array; suite: number | null }
    | Extract<CallOpenResult, { ok: false }> {
    let parsed;
    try {
      parsed = parseCallFrame(frame);
    } catch (err) {
      return { ok: false, reason: "not-a-frame", detail: message(err) };
    }
    if (parsed.channel !== channel) {
      return {
        ok: false,
        reason: "not-a-frame",
        detail: `a ${parsed.channel} frame where a ${channel} frame belongs`,
      };
    }
    const mine = parsed.envelopes.get(selfDeviceId);
    return mine
      ? { ok: true, envelope: mine.envelope, suite: mine.suite }
      : { ok: false, reason: "not-for-this-device" };
  }
}

/**
 * A group call control frame's body, or why it is not one. `declaredSuite` is the
 * frame's declaration for this envelope (null: it travelled alone), `sessionSuite`
 * the suite of the session that opened it: the declaration and the sealed copy are
 * each compared with the session's.
 */
function readCallControl(
  plaintext: Uint8Array,
  declaredSuite: number | null,
  sessionSuite: number,
): { ok: true; data: Record<string, unknown> } | Extract<CallOpenResult, { ok: false }> {
  let control: unknown;
  try {
    // MUTATION: the declaration not compared — a frame relabelled in flight.
    if (declaredSuite !== null) {
      requireSameSuite("call frame envelope", declaredSuite, sessionSuite);
    }
    control = (
      JSON.parse(openLabelledText(plaintext, LABEL_CALL_FRAME, sessionSuite)) as {
        call_control?: unknown;
      }
    ).call_control;
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof SuiteMismatchError ? "bound-field-mismatch" : "malformed",
      detail: `payload: ${message(err)}`,
    };
  }
  if (typeof control !== "object" || control === null || Array.isArray(control)) {
    return { ok: false, reason: "malformed", detail: "not a call control frame" };
  }
  return { ok: true, data: control as Record<string, unknown> };
}

function parsePayload(text: string, senderDeviceId: string): CallOpenResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: "malformed", detail: `payload: ${message(err)}` };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, reason: "malformed", detail: "payload is not an object" };
  }
  return { ok: true, data: data as Record<string, unknown>, senderDeviceId };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
