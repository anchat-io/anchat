/**
 * The session-key gate: an AnChat device identity and the gateway device key
 * its session runs on are born together, and no key serves two.
 *
 * WHY. The gateway names a session's device by its `did`, the thumbprint of
 * the per-account hardware key (deviceSessionKey.ts). On iOS the Keychain can
 * outlive the app: an install deleted and installed again signs in over the
 * key the earlier install used, and the AnChat device identity it makes then
 * (a new device id, new keys) ran as the earlier device's `did`. That earlier
 * device's binding — its own genuine signature over `user ‖ device ‖ did`,
 * which a revoker accepts — then named a session a
 * NEW device uses, and a hostile server could replay it, once the earlier
 * device was removed, to end the new one's session and have the account sign
 * a removal statement naming it.
 *
 * THE RULE. A new identity is made only over a key this install made and no
 * identity took, while the session runs on that key. A key it has no record
 * of making, or one a device took, is retired (below) and a fresh one made by
 * a sign-in; a session not yet on the key held is signed in again. The
 * device then takes the key in the key's own record, before it names itself
 * to the server — the bind, a join request, a recovery, a genesis, a prekey —
 * and every one of those asks this gate first. A record names one device for
 * as long as the key lives, so no `did` is ever bound by two devices, and a
 * removed device's binding names a `did` no live identity runs on.
 *
 * AN EXISTING IDENTITY KEEPS ITS KEY. Launches, refreshes and the credential
 * renewal change nothing. A key with no record under an identity this
 * install holds is ADOPTED: it was made before records existed, or a plain
 * logout's storage sweep took the record — the database that holds the
 * identity goes with the app exactly as the record does, so it cannot be
 * another install's key. Renewing it would make another gateway device, held
 * pending, that nothing admits again: the device would be lost.
 *
 * THE OLD KEY'S DEVICE IS ENDED AT THE GATEWAY BEFORE THE KEY GOES. A key no new identity may take names a device of the account at
 * the gateway — active, when the earlier install was admitted. Deleting it
 * alone left that device active with no key anywhere: one that looks like the
 * account's and can never come back. So a renewal RETIRES the key, in steps
 * the gate takes one at a time and records before each (deviceSessionKey.ts,
 * `DeviceKeyEnd`): the end is owed; the gateway ends the session, signed by
 * that key (`endOwnGatewaySession`); the key is deleted; a sign-in makes the
 * next one. A retired key is taken by NO identity — the rule's first question
 * — and while its end is owed it signs only the session that ends it.
 *
 * THE ORDER, AND ITS CRASH WINDOWS. The key is made first; the identity is
 * drawn only once the session runs on it; the claim is written after the
 * identity commits and before any act that names it.
 *   - killed after the end is recorded owed, before or during the gateway's
 *     answer: the next pass asks for the end again (a revoke that had landed
 *     answers "already revoked" — an end too).
 *   - the end not landed (offline, refused): the key is kept, marked, and
 *     owed; the pass is held up, and runs again on the session's next
 *     refresh (bootstrapDeviceIdentity's rerun) and at every launch.
 *   - killed after the end landed, before the key's delete: the key is
 *     "ended" — no refresh or sign-in uses it; the next sign-in, or the next
 *     pass, deletes it first.
 *   - killed after the old key is deleted, before the new one: no key; the
 *     session's refresh asks for a sign-in, which makes and records one.
 *   - killed after the key is made, before its record: an unrecorded key,
 *     which no new identity takes — retired again.
 *   - killed after the identity commits, before the claim: the next pass
 *     finds the identity and the free record, and claims it. Safe because the
 *     identity has not yet named itself to the server: nothing pairs it with
 *     that `did` anywhere but here.
 *   - a session still on the old key (the sign-in has not landed): refused,
 *     and the sign-in asked for again — the identity is never drawn, and
 *     never binds, on any `did` but its own key's.
 */

import { logger } from "@/infrastructure/logger";
import { makeSessionBindingProof, type SessionBindingProofWire } from "./sessionKeyBinding";
import {
  claimDeviceKey,
  dropDeviceKeyEnd,
  existingDeviceSignerFor,
  heldDeviceKeyDid,
  oweDeviceKeyEnd,
  readDeviceKeyEnd,
  readDeviceKeyRecord,
  recordDeviceKeyEnded,
  retireDeviceKey,
  type DeviceKeyEnd,
  type DeviceKeyRecord,
  type GatewaySessionEnd,
} from "./deviceSessionKey";

/** What the gate sees: the key's record, its retirement, the key held, the session, and the identity (null: about to be made). */
export interface SessionKeyFacts {
  record: DeviceKeyRecord | null;
  /** The latest retirement of the account's key this install recorded, or null. */
  end: DeviceKeyEnd | null;
  /** The `did` of the key this install holds for the account, or null with none. */
  keyDid: string | null;
  /** The session's `did` (the access token's), or null with no token or one bound to no device. */
  sessionDid: string | null;
  /** This install's AnChat device id, or null for an identity about to be made. */
  deviceId: string | null;
}

type SessionKeyJudgment =
  /** The record already names this device, and the session runs on the key. */
  | { kind: "held"; did: string }
  /** A key this install made, that no device took, and the session runs on it. */
  | { kind: "free"; did: string }
  /** An identity this install holds, on a key with no record of its own: it keeps it. */
  | { kind: "adopt"; did: string }
  /**
   * Not for an identity about to be made: a key this install has no record of
   * making (one a Keychain kept across a reinstall, or one whose record went
   * with a forgotten account's), or one an earlier device took. Retired.
   */
  | { kind: "renew"; reason: "unrecorded" | "taken" }
  /**
   * The key held is retired, and taken by no identity. `end`: the gateway has
   * not ended its session yet (the session runs on it, to end it). `delete`:
   * it has; the key's delete is left. `lost`: a retirement owed an end to a key
   * that is no longer held — the end can never be made.
   */
  | { kind: "retire"; step: "end" | "delete" | "lost"; did: string }
  /** The session does not run on the key held: a sign-in on it is owed. */
  | { kind: "sign-in"; reason: "no-key" | "no-session" | "session-on-another-key" }
  /** An identity this install holds, on a key another device took. Never bound; said at error level. */
  | { kind: "refuse"; takenBy: string };

/** The rule, alone. Pure, so every crash window has a spec. */
export function judgeSessionKey(f: SessionKeyFacts): SessionKeyJudgment {
  // A retired key first: whoever asks, it is taken by no identity.
  if (f.end?.state === "owed" && f.end.did !== f.keyDid) {
    return { kind: "retire", step: "lost", did: f.end.did };
  }
  if (f.end && f.keyDid === f.end.did && f.end.state === "ended") {
    return { kind: "retire", step: "delete", did: f.end.did };
  }
  if (!f.keyDid) return { kind: "sign-in", reason: "no-key" };
  if (!f.sessionDid) return { kind: "sign-in", reason: "no-session" };
  if (f.sessionDid !== f.keyDid) return { kind: "sign-in", reason: "session-on-another-key" };
  const did = f.keyDid;
  // Owed, and the session runs on the key: the end can be asked for.
  if (f.end?.state === "owed") return { kind: "retire", step: "end", did };
  if (!f.record || f.record.did !== did) {
    return f.deviceId ? { kind: "adopt", did } : { kind: "renew", reason: "unrecorded" };
  }
  if (f.record.deviceId === null) return { kind: "free", did };
  if (f.record.deviceId === f.deviceId) return { kind: "held", did };
  return f.deviceId
    ? { kind: "refuse", takenBy: f.record.deviceId }
    : { kind: "renew", reason: "taken" };
}

/** Why a device may not act on this session yet: one of the judgments that is not a yes. */
export type SessionKeyRefusal = Extract<
  SessionKeyJudgment,
  { kind: "renew" } | { kind: "retire" } | { kind: "sign-in" } | { kind: "refuse" }
>;

export type SessionKeyAnswer =
  { ok: true; did: string } | { ok: false; refusal: SessionKeyRefusal };

/** `claim`'s yes with the proof that the session is the device's, or its no. */
export type SessionBindingAnswer =
  | { ok: true; did: string; proof: SessionBindingProofWire }
  | { ok: false; refusal: SessionKeyRefusal };

/** "renew:unrecorded", "retire:end", "sign-in:no-key", "refuse": one line for a log or a result. */
export function describeRefusal(r: SessionKeyRefusal): string {
  switch (r.kind) {
    case "refuse":
      return "refuse:taken-by-another-device";
    case "retire":
      return `retire:${r.step}`;
    default:
      return `${r.kind}:${r.reason}`;
  }
}

export interface SessionKeyGate {
  /**
   * Before a NEW identity's keys are drawn: whether the session runs on a key
   * this install made and no device took. On a no it takes the remedy's steps
   * (retire the old key — its end at the gateway, its delete — then a
   * sign-in on a fresh one), judging again after each, and says where it stopped.
   */
  forNewIdentity(): Promise<SessionKeyAnswer>;
  /**
   * Before `deviceId` names itself to the server: the session's key is this
   * device's, taken now if it was free (or adopted). On a no nothing is sent.
   */
  claim(deviceId: string): Promise<SessionKeyAnswer>;
  /**
   * `claim`, then the proof BOTH keys make that the claimed session is this
   * device's (server migration 0163): the device signs with
   * `signDevice` (its Ed25519 key), and the hardware key this install holds
   * for the account — the session's own — signs the same bytes beside it
   * (`makeSessionBindingProof`). What the device sends wherever it names its
   * session to the server: device.bind, a join request, a recovery start, a
   * genesis. On a no nothing is signed.
   */
  proveBinding(
    input: { userId: string; deviceId: string },
    signDevice: (message: Uint8Array) => Promise<Uint8Array>,
  ): Promise<SessionBindingAnswer>;
}

interface SessionKeyGateDeps {
  /**
   * The Solana address (the device key's name) of the account whose database
   * holds the identity; null when the signed-in account is not that one.
   */
  address: () => string | null;
  sessionDid: () => Promise<string | null>;
  /**
   * A sign-in now, on the key this install holds — or a new one it makes and
   * records, when it holds none: the session manager's refresh, whose first
   * tier needs the key's proof and whose second signs in (deviceSignerFor).
   * Rejects when it did not land (a locked wallet, no network).
   */
  signInAgain: () => Promise<void>;
  /**
   * End, at the gateway, the session of the retired key `did` this install
   * holds, signed by it (`endOwnGatewaySession`). Resolves with the gateway's
   * answer; rejects only when it could not be asked.
   */
  endSession: (did: string) => Promise<GatewaySessionEnd>;
}

export function createSessionKeyGate(deps: SessionKeyGateDeps): SessionKeyGate {
  const factsFor = async (address: string, deviceId: string | null): Promise<SessionKeyFacts> => ({
    record: await readDeviceKeyRecord(address),
    end: await readDeviceKeyEnd(address),
    keyDid: await heldDeviceKeyDid(address),
    sessionDid: await deps.sessionDid(),
    deviceId,
  });

  const signIn = async (refusal: SessionKeyRefusal): Promise<boolean> => {
    try {
      await deps.signInAgain();
      return true;
    } catch (err) {
      // Owed, not lost: the next pass asks again (the bootstrap arms one on
      // the session's next refresh).
      logger.warn("device_key.sign_in_owed", {
        refusal: describeRefusal(refusal),
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };

  /**
   * One step of what a refusal owes, for an identity about to be made; true
   * when it landed. Never the retirement of an identity's key: only a new
   * one's — an identity this install holds is never ended at the gateway here.
   */
  const remedy = async (
    address: string,
    refusal: SessionKeyRefusal,
    deviceId: string | null,
  ): Promise<boolean> => {
    if (refusal.kind === "refuse") return false;
    if (refusal.kind === "sign-in") return signIn(refusal);
    if (deviceId) {
      // A key under retirement or to be retired, under an identity this install
      // holds: no step writes this, so it is said, and nothing is ended.
      logger.error("device_key.retired_key_under_identity", undefined, {
        refusal: describeRefusal(refusal),
      });
      return false;
    }
    if (refusal.kind === "renew") {
      const did = await heldDeviceKeyDid(address);
      if (!did) return false;
      // Recorded BEFORE the end is asked for: from here no identity takes the
      // key, and a kill at any point leaves the end owed, never forgotten.
      await oweDeviceKeyEnd(address, did);
      logger.warn("device_key.retirement_begun", { reason: refusal.reason });
      return true;
    }
    switch (refusal.step) {
      case "end": {
        const answer = await deps.endSession(refusal.did);
        if (!answer.ended) {
          // Kept, marked, owed: asked again on the next pass.
          logger.warn("device_key.session_end_owed", {
            code: answer.code,
            httpStatus: answer.httpStatus,
            error: answer.message,
          });
          return false;
        }
        await recordDeviceKeyEnded(address, refusal.did);
        logger.info("device_key.session_ended", { how: answer.how });
        return true;
      }
      case "delete":
        try {
          await retireDeviceKey(address, refusal.did);
        } catch (err) {
          // Ended, so no sign-in or refresh uses it meanwhile; asked again.
          logger.warn("device_key.retired_key_delete_owed", {
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
        logger.info("device_key.retired", {});
        return true;
      case "lost":
        // The key went without its end (a key store that lost it): nothing can
        // sign that end now. Said at error level, and the record of it owing
        // one goes, so the account is not held up by an end no key can make.
        logger.error("device_key.session_end_lost", undefined, {});
        await dropDeviceKeyEnd(address);
        return true;
    }
  };

  /**
   * Judge; on a yes take the key (for an identity this install holds); on a no
   * take the remedy's step and judge again — each kind of refusal remedied at
   * most once per call, so a step that does not move the facts is said, never
   * chased round again, and the call ends where it stopped.
   */
  const decide = async (deviceId: string | null): Promise<SessionKeyAnswer> => {
    const address = deps.address();
    if (!address) throw new Error("session key: the signed-in account is not this device's");
    let judgment = judgeSessionKey(await factsFor(address, deviceId));
    const remedied = new Set<string>();
    while (isRefusal(judgment) && !remedied.has(describeRefusal(judgment))) {
      remedied.add(describeRefusal(judgment));
      if (!(await remedy(address, judgment, deviceId))) break;
      judgment = judgeSessionKey(await factsFor(address, deviceId));
    }
    switch (judgment.kind) {
      case "held":
        return { ok: true, did: judgment.did };
      case "free":
      case "adopt":
        // An identity about to be made takes the key once it is committed
        // (`claim`); one this install holds takes it now.
        if (deviceId) await claimDeviceKey(address, deviceId, judgment.did);
        if (judgment.kind === "adopt") logger.info("device_key.adopted", {});
        return { ok: true, did: judgment.did };
      case "refuse":
        // A key this install recorded for one device, under another: two
        // identities on one `did` is what this gate exists to stop.
        logger.error("device_key.taken_by_another_device", undefined, {});
        return { ok: false, refusal: judgment };
      case "renew":
      case "retire":
      case "sign-in":
        return { ok: false, refusal: judgment };
    }
  };

  return {
    forNewIdentity: () => decide(null),
    claim: deviceId => decide(deviceId),
    proveBinding: async (input, signDevice) => {
      const claimed = await decide(input.deviceId);
      if (!claimed.ok) return claimed;
      const address = deps.address();
      if (!address) throw new Error("session key: the signed-in account is not this device's");
      // The key the claim just judged the session to run on; an ended one is
      // never handed out (`existingDeviceSignerFor`), and a claim never holds
      // one — so none here is a key store that lost it in between.
      const signer = await existingDeviceSignerFor(address);
      if (!signer) throw new Error("session key: the key the session runs on is gone");
      const proof = await makeSessionBindingProof(
        { userId: input.userId, deviceId: input.deviceId, did: claimed.did },
        signDevice,
        signer,
      );
      return { ok: true, did: claimed.did, proof };
    },
  };
}

function isRefusal(j: SessionKeyJudgment): j is SessionKeyRefusal {
  return j.kind === "renew" || j.kind === "retire" || j.kind === "sign-in" || j.kind === "refuse";
}
