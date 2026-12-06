/**
 * RevokedSessionEnder — ends at the gateway the session of every device this
 * account removed (serverless/device-sessions-owed).
 *
 * Removing a device from the roster stops every function that asks for the
 * device: its session stays bound to it (DeviceSessionBinder), and is refused
 * whatever device it names. A function that does not ask could still be
 * reached over the gateway's own routes (`/v1/functions/{name}/invoke`), which
 * any session of the namespace may call. So the session itself is ended at
 * the gateway, and that is recorded on the server, so any device of the
 * account finishes what another began.
 *
 * WHO ENDS IT. Under the namespace's device policy `function` a
 * session may revoke only its own device: the SDK's revoke of another device
 * is refused `DEVICE_REVOKE_RESERVED`, every time. The namespace's own function
 * does it — `device.session-ended` checks this device's signature and that the
 * session is a removed device's, revokes it through `revoke_device` with the
 * evidence this device sends, and records it ended only once the gateway took
 * it. One call; this device builds the evidence (`removalEvidence`), because
 * only a device holds the seed it is signed with.
 *
 * Asked once this session is bound, and after every roster change of ours.
 *
 * ONLY A PAIRING THIS DEVICE HAS PROVED. Ending a
 * session also signs, with the account key, a statement naming its `did` and
 * the removed device — one a phone with no database erases itself on. So the
 * server's word that a session is a removed device's is never enough: each
 * session comes with the removed device's own signature over the pairing and
 * the keys its revocation kept, and is ended only when the keys hash to what
 * this device's own verified roster chain listed for that device and the
 * signature verifies under them (`sessionBindingProof.ts`). A session that does
 * not prove out ends nothing and signs nothing; it is said by name — a
 * misbehaving server at error level — and stays owed.
 */

import { Buffer } from "buffer";
import { logger } from "@/infrastructure/logger";
import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import { parseOwedSession, proveOwedSession, type RemovalListing } from "./sessionBindingProof";

/**
 * What the ending device signs to record a session ended — byte for byte
 * `oh.DeviceSessionEndedMessage`. A lifted access token carries no device key,
 * so it cannot record a session ended that was not.
 */
export function deviceSessionEndedMessage(
  userId: string,
  enderDeviceId: string,
  revokedDeviceId: string,
  sessionDeviceId: string,
): Uint8Array {
  return new TextEncoder().encode(
    `anchat-device-session-ended-v1\n${userId}\n${enderDeviceId}\n${revokedDeviceId}\n${sessionDeviceId}`,
  );
}

export interface RevokedSessionEnderDeps {
  rpc: Pick<RpcClient, "invoke">;
  /** The account's `users.user_id`, or null with no account. */
  userId: () => string | null;
  /** This device's id when it stands on its roster, or why it does not yet. */
  device: () => Promise<{ deviceId: string } | { deferred: string }>;
  /**
   * The account's signed statement that the gateway device `sessionDeviceId`,
   * run as the removed AnChat device `removedDeviceId`, was removed
   * (`encodeRemovalEvidence`): sent with `device.session-ended`,
   * which hands it to the gateway's revoke to keep with the tombstone, where the
   * removed phone reads and checks it. `removal` says where this device's
   * verified state records the removal: the head's revoked set, or — the device
   * cleared from "Removed" since — the cumulative revoked set alone.
   */
  removalEvidence: (
    sessionDeviceId: string,
    removedDeviceId: string,
    removal: "in-head" | "cleared",
  ) => Promise<string>;
  /**
   * What this device's own verified roster holds of `deviceId`: a device that
   * stands, one no accepted link took off, or the keys it was last listed
   * under (`roster_revoked_ids.listed_keys_hash`). Read fresh: a removal this
   * device's review recorded a moment ago is what asked.
   */
  removalListing: (deviceId: string) => Promise<RemovalListing>;
  /** This install's own gateway device (`did`, the session's), or null with none. */
  sessionDid: () => Promise<string | null>;
  /** Sign with this device's Ed25519 key. */
  sign: (message: Uint8Array) => Promise<Uint8Array>;
}

type EndOutcome =
  /**
   * Every session owed was looked at, each with one of these answers: ended
   * (at the gateway, and recorded); refused for good by `device.session-ended`
   * (said and skipped); unproven — the server's answer does not prove the session is the
   * removed device's (said at error level: a misbehaving server); awaiting our
   * roster — it records no removal of that device yet; keys unrecorded — it
   * recorded the removal before it kept the keys the device was listed under.
   * Only an ended one is recorded; the others stay owed.
   */
  | {
      outcome: "settled";
      ended: number;
      /**
       * Of those ended, the ones whose removal the head no longer lists — the
       * device cleared from "Removed" before its session was ended. Its
       * statement rests on the chain's cumulative revoked set.
       */
      endedCleared: number;
      refused: number;
      unproven: number;
      awaitingRoster: number;
      keysUnrecorded: number;
    }
  | { outcome: "deferred"; reason: string }
  /**
   * The server could not answer now, or the gateway did not take the revoke
   * (`step`: "owed", the list; "end", the revoke and its record): asked again
   * on the next roster change or launch.
   */
  | { outcome: "unavailable"; ended: number; step: "owed" | "end" };

const ASK_TIMEOUT_MS = 15_000;

export class RevokedSessionEnder {
  private inFlight: Promise<EndOutcome> | null = null;
  private again = false;

  constructor(private readonly deps: RevokedSessionEnderDeps) {}

  /** End every session owed an end. One at a time; asked again once it settles. */
  endOwed(reason: string): Promise<EndOutcome> {
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const run = this.run(reason).finally(() => {
      this.inFlight = null;
      if (this.again) {
        this.again = false;
        void this.endOwed("asked_again").catch(err =>
          logger.error("device_session.end_failed", err, { reason: "asked_again" }),
        );
      }
    });
    this.inFlight = run;
    return run;
  }

  private async run(reason: string): Promise<EndOutcome> {
    const userId = this.deps.userId();
    if (!userId) return { outcome: "deferred", reason: "no-account" };
    const device = await this.deps.device();
    if ("deferred" in device) return { outcome: "deferred", reason: device.deferred };
    let owed: unknown[];
    try {
      const answer = await this.deps.rpc.invoke<{ device_id: string }, { sessions?: unknown }>(
        "device.sessions-owed",
        { device_id: device.deviceId },
        { timeoutMs: ASK_TIMEOUT_MS },
      );
      if (!Array.isArray(answer.sessions)) {
        throw new Error("device.sessions-owed answered no list of sessions");
      }
      owed = answer.sessions;
    } catch (err) {
      if (err instanceof RpcError && err.retryable) {
        logger.warn("device_session.end_unavailable", {
          step: "owed",
          code: err.code,
          asked: reason,
        });
        return { outcome: "unavailable", ended: 0, step: "owed" };
      }
      throw err;
    }
    const ownDid = await this.deps.sessionDid();
    let ended = 0;
    let endedCleared = 0;
    let refused = 0;
    let unproven = 0;
    let awaitingRoster = 0;
    let keysUnrecorded = 0;
    for (const raw of owed) {
      const parsed = parseOwedSession(raw);
      if (!parsed.ok) {
        // The server claimed a session and did not give what proves it: not
        // "nothing owed", and nothing it named is acted on.
        logger.error("device_session.pairing_unproven", undefined, {
          device: parsed.deviceId,
          reason: parsed.reason,
          asked: reason,
        });
        unproven += 1;
        continue;
      }
      const claim = parsed.claim;
      const listing = await this.deps.removalListing(claim.deviceId);
      const verdict = proveOwedSession(claim, { userId, sessionDeviceId: ownDid }, listing);
      if (!verdict.proven) {
        if (verdict.verdict === "unproven") {
          logger.error("device_session.pairing_unproven", undefined, {
            device: claim.deviceId,
            reason: verdict.reason,
            asked: reason,
          });
          unproven += 1;
        } else if (verdict.verdict === "awaiting-roster") {
          // Asked again on the next roster change, which is what records it.
          logger.warn("device_session.end_awaits_roster", {
            device: claim.deviceId,
            asked: reason,
          });
          awaitingRoster += 1;
        } else {
          logger.warn("device_session.end_keys_unrecorded", {
            device: claim.deviceId,
            asked: reason,
          });
          keysUnrecorded += 1;
        }
        continue;
      }
      const session = { device_id: claim.deviceId, session_device_id: claim.sessionDeviceId };
      // Proven means listed; which record of the removal it rests on is said.
      const removal = listing.kind === "listed" && !listing.inHead ? "cleared" : "in-head";
      // Built before anything is sent: a statement this device cannot sign
      // (no seed, no recorded link) is this app's fault, thrown as it came.
      const evidence = await this.deps.removalEvidence(
        session.session_device_id,
        session.device_id,
        removal,
      );
      const signature = await this.deps.sign(
        deviceSessionEndedMessage(
          userId,
          device.deviceId,
          session.device_id,
          session.session_device_id,
        ),
      );
      try {
        await this.deps.rpc.invoke(
          "device.session-ended",
          {
            device_id: device.deviceId,
            revoked_device_id: session.device_id,
            session_device_id: session.session_device_id,
            signature: Buffer.from(signature).toString("base64"),
            evidence,
          },
          { timeoutMs: ASK_TIMEOUT_MS },
        );
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
        if (err.retryable) {
          // Not ended, or ended and not recorded (DEVICE_REVOKE_FAILED: the
          // gateway did not take the revoke; anything else: no answer). Asked
          // again next time; a revoke that had landed is taken as it is.
          logger.warn("device_session.end_unavailable", {
            step: "end",
            code: err.code,
            asked: reason,
          });
          return { outcome: "unavailable", ended, step: "end" };
        }
        // Refused for good: said by its code, and the next session is not
        // held behind it. Left owed — nothing was ended or recorded.
        logger.error("device_session.end_refused", err, { code: err.code });
        refused += 1;
        continue;
      }
      ended += 1;
      if (removal === "cleared") {
        // The device was cleared from "Removed" before its session was ended:
        // the removal is the chain's all the same, and said as such.
        logger.info("device_session.ended_cleared_removal", { device: session.device_id });
        endedCleared += 1;
      }
    }
    if (ended > 0) logger.info("device_session.ended", { ended, endedCleared, asked: reason });
    return {
      outcome: "settled",
      ended,
      endedCleared,
      refused,
      unproven,
      awaitingRoster,
      keysUnrecorded,
    };
  }
}
