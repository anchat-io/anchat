/**
 * One device's `CallCrypto` over the real v2 pipeline (`sealCallFrame` / `openCallFrame`), with the
 * rosters a test says each account has: the call specs' shared party (call-signaling-v2,
 * call-over-doors). Moved here from call-signaling-v2.test.ts unchanged.
 */
import { rpcPrekeyBundle } from "@/core/use-cases/session/establishSession";
import {
  CallSessionStore,
  openCallFrame,
  sealCallFrame,
} from "@/core/use-cases/calls/callSessions";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import type { InitiatorVerdict } from "@/core/use-cases/messages/decryptDirectMessage";
import type { CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { encodeCallFrame, parseCallFrame } from "@/data/crypto/v2/callFrame";
import { envelopeKind, ENVELOPE_HANDSHAKE } from "@/data/crypto/v2/directEnvelope";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { verifyDeviceCredential } from "@/data/crypto/v2/prekeyBundle";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { getWrapKey } from "@/data/crypto/v2/secretStore";
import { deriveInstallSalt } from "@/data/crypto/v2/installSalt";
import { freshRatchetKeysS2 } from "@/infrastructure/crypto/freshKeys";
import { freshKeys, prekeyStore, type Party, JUDGE_NOW_MS } from "./v2Party";

const keys = freshKeys();

export function targetOf(p: Party): RatchetTarget {
  return {
    userId: p.userId,
    deviceId: p.deviceId,
    accountPublicKey: p.account.publicKey,
    roster: p.roster(),
  };
}

/**
 * One device's `CallCrypto`: the real pipeline, with the roster this test says
 * each account has. `fetches` counts the one-time prekeys it spent.
 *
 * The group channel rides the MESSAGE sessions in production; here it is a
 * store this device keeps for its whole life (as message sessions outlive a
 * call), sealed without one-time prekeys, which is how a handshake on it looks
 * once a pool has been drawn by others.
 */
export async function deviceCrypto(
  self: Party,
  roster: Map<string, Party[]>,
  fetches: string[],
  /** Each group frame's members, as `sealForMembers` was asked. */
  sealedFor: string[][] = [],
  /** Call handshakes take the peer's bundle without its one-time prekey (the pool ran dry). */
  opts: { callWithoutOpk?: boolean } = {},
): Promise<CallCrypto> {
  const wrapKey = await getWrapKey(`root-${self.deviceId}`);
  const prekeys = prekeyStore(self, wrapKey, "call");
  const listed = async (userId: string, deviceId: string): Promise<InitiatorVerdict> =>
    (roster.get(userId) ?? []).some(p => p.deviceId === deviceId)
      ? { ok: true }
      : { ok: false, verdict: "refused", reason: "device-revoked" };
  // The first message's sender, judged as production judges it: the credential
  // against its account key and verified roster (`verifyDeviceCredential`).
  const admit = async (credential: SignedDeviceCredential): Promise<InitiatorVerdict> => {
    const owner = (roster.get(credential.userId) ?? []).find(
      p => p.deviceId === credential.deviceId,
    );
    if (!owner) return { ok: false, verdict: "unverified", reason: "no verified roster" };
    const verdict = verifyDeviceCredential(
      credential,
      owner.account.publicKey,
      owner.roster(),
      JUDGE_NOW_MS,
    );
    return verdict.ok ? { ok: true } : { ok: false, verdict: "refused", reason: verdict.reason };
  };
  const devicesOf = (userId: string) => {
    const devices = roster.get(userId);
    if (!devices) throw new Error(`no verified roster for ${userId}`);
    return devices.map(targetOf);
  };
  const messageSessions = new CallSessionStore();

  const sealOn = async (
    store: CallSessionStore,
    data: Record<string, unknown>,
    targets: readonly RatchetTarget[],
    withOpk: boolean,
  ) =>
    sealCallFrame(
      store,
      {
        plaintext: JSON.stringify(data),
        targets,
        nowIso: new Date().toISOString(),
        nowMs: Date.now(),
      },
      {
        prekeyBundle: rpcPrekeyBundle({
          invoke: (async (_op: string, payload: unknown) => {
            const { device_id } = payload as { device_id: string };
            if (withOpk) fetches.push(device_id);
            const peer = [...roster.values()].flat().find(p => p.deviceId === device_id);
            if (!peer) throw new Error(`no bundle for ${device_id}`);
            return peer.bundle(withOpk);
          }) as never,
        }),
        selfDeviceId: self.deviceId,
        selfIdentity: { secret: self.identity.secretKey, public: self.identity.publicKey },
        selfCredential: async () => encodeCredential(self.signedCredential),
        installSalt: deriveInstallSalt(wrapKey),
        freshRatchetKeys: keys.ratchet,
        freshRatchetKeysS2,
        freshEphemeralKeys: keys.ephemeral,
        freshOuterSealKeys: keys.outer,
        serverTime: { nowMs: () => JUDGE_NOW_MS },
        // No pair here confirmed anything above suite 1.
        callFloors: { floorOf: async () => 1 },
      },
    );

  const openOn = async (
    store: CallSessionStore,
    frame: unknown,
    channel: "call" | "message",
    senderUserId: string,
    expect?: "handshake" | "session",
  ) => {
    const parsed = parseCallFrame(frame);
    if (parsed.channel !== channel) return { ok: false as const, reason: "not-a-frame" as const };
    const mine = parsed.envelopes.get(self.deviceId);
    if (!mine) return { ok: false as const, reason: "not-for-this-device" as const };
    const envelope = mine.envelope;
    // As the adapter: an invite is a handshake, everything after it is not.
    if (expect && (envelopeKind(envelope) === ENVELOPE_HANDSHAKE) !== (expect === "handshake")) {
      return { ok: false as const, reason: "unexpected-envelope" as const };
    }
    const opened = await openCallFrame(
      store,
      { envelope, senderUserId, nowMs: Date.now(), declaredSuite: mine.suite },
      {
        authenticateInitiator: admit,
        judgeSendingDevice: listed,
        prekeySecrets: prekeys,
        selfDeviceId: self.deviceId,
        wrapKey,
        installSalt: deriveInstallSalt(wrapKey),
        consumeOneTimePrekey: async keyId => {
          prekeys.consume(keyId);
        },
        callFloors: { floorOf: async () => 1 },
      },
    );
    return opened.ok
      ? {
          ok: true as const,
          data: JSON.parse(opened.plaintext) as Record<string, unknown>,
          senderDeviceId: opened.senderDeviceId,
        }
      : opened;
  };

  return {
    selfDeviceId: async () => self.deviceId,
    targetsFor: async userId => devicesOf(userId),
    seal: async (store, data, targets) => {
      const sealed = await sealOn(store, data, targets, !opts.callWithoutOpk);
      return { frame: encodeCallFrame(sealed.envelopes, "call"), refused: sealed.refused };
    },
    open: (store, frame, senderUserId, expect) =>
      openOn(store, frame, "call", senderUserId, expect),
    sealForMembers: async (data, userIds) => {
      const targets: RatchetTarget[] = [];
      const unverifiedMembers: string[] = [];
      for (const userId of userIds) {
        try {
          targets.push(...devicesOf(userId));
        } catch {
          unverifiedMembers.push(userId);
        }
      }
      sealedFor.push([...userIds]);
      const sealed = await sealOn(messageSessions, data, targets, false);
      return {
        whole: encodeCallFrame(sealed.envelopes, "message"),
        refused: sealed.refused,
        unverifiedMembers,
      };
    },
    openFromMember: (frame, senderUserId) =>
      openOn(messageSessions, frame, "message", senderUserId),
  };
}
