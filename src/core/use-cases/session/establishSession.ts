/**
 * Establish a PQXDH session with one of a peer's devices.
 *
 * The step that turns the pieces into a session: fetch that device's prekey
 * bundle, refuse it unless the peer's account signed it and their roster lists
 * it, then derive `RK₀` and produce the header the responder needs.
 *
 * THE BUNDLE COMES FROM THE ADVERSARY
 *
 * `prekeys.fetch` is served by the gateway, which is the party this subsystem
 * exists to distrust. The server publishes bundles without checking their
 * signatures — deliberately, since a check it performs proves nothing to anyone
 * — so every guarantee is produced here, before a single byte is encrypted to
 * those keys. A bundle that fails any check is REFUSED with its reason; there
 * is no cached bundle to fall back to and no degraded session to open, because
 * both are indistinguishable from the attack succeeding.
 *
 * THE ROSTER IS THE AUTHORITY ON WHICH DEVICES EXIST
 *
 * The caller passes the peer's roster and account key as already-verified
 * (`refreshPeerTrust` is what verifies them). This use case checks that the
 * bundle belongs to that roster — not that the roster is genuine. Verifying it
 * here as well would let a caller skip the real check and still feel safe.
 *
 * SESSIONS ARE PER DEVICE. A peer with three devices needs three handshakes and
 * three headers: there is no account-level session, because there is no
 * account-level key to talk to.
 */

import {
  isNoSharedConversationRefusal,
  NoSharedConversationError,
} from "@/core/use-cases/peerTrust/noSharedConversation";
import { RpcError } from "@/infrastructure/sync/types";
import type { RpcClient } from "@/infrastructure/sync/types";
import { fromBase64 } from "@/data/crypto/utils/encoding";
import {
  initiateHandshake,
  type HandshakeOffer,
  type InitiatorKeys,
  type PqxdhDomain,
} from "@/data/crypto/v2/pqxdh";
import {
  verifyPrekeyBundle,
  type BundleVerdict,
  type PrekeyBundle,
} from "@/data/crypto/v2/prekeyBundle";
import { encodeHandshakeOffer } from "@/data/crypto/v2/pqxdhWire";
import {
  ACCEPTED_SESSION_SUITE_BITS,
  selectSessionSuite,
  type SessionSuiteSelection,
} from "@/data/crypto/v2/cipherSuite";
import type { SignedRoster } from "@/data/crypto/v2/roster";

interface EstablishSessionInput {
  peerUserId: string;
  peerDeviceId: string;
  /** Message and call handshakes draw from separate pools. */
  domain: PqxdhDomain;
  /** The peer's pinned account key, as `refreshPeerTrust` stored it. */
  peerAccountPublicKey: Uint8Array;
  /** The peer's roster, ALREADY verified against that key. */
  peerRoster: SignedRoster;
  /** This device's identity X25519 pair and a FRESH ephemeral pair. */
  selfKeys: InitiatorKeys;
  /** Server time (`ServerClock.nowMs`): what the bundle's device is judged lapsed against. */
  nowMs: number;
  /**
   * The pair's suite floor (`SuiteFloorRepository.floorOf`): the
   * lowest suite this handshake may run under. Suite 1 for a pair that never
   * confirmed anything higher. A served prekey whose highest common suite is
   * below it is `suite-below-floor` — a stale or withheld prekey; nothing is sent.
   */
  floor: number;
}

/**
 * Where a device's prekey bundle comes from — one source per PLANE, chosen by
 * the caller, never one tried after the other:
 *   - the account plane (`rpcPrekeyBundle`): `prekeys.fetch`, for a group
 *     co-member who is not a contact;
 *   - the delivery plane (`servedPrekeyBundle`): the bundle a contact's door
 *     served (`door.keys`), for a DM target. That path never calls
 *     `prekeys.fetch` — the server would learn the pair from it.
 * Either way the bundle is served by the party this subsystem distrusts, and
 * is verified here the same way.
 */
export type PrekeyBundleSource = (
  peerUserId: string,
  peerDeviceId: string,
  domain: PqxdhDomain,
) => Promise<PrekeyBundleAnswer>;

/**
 * A device's bundle as its source answered it: read into its typed form (not
 * verified yet — `establishSession` does that, whatever the source), or why
 * there is none.
 */
export type PrekeyBundleAnswer =
  | { ok: true; bundle: PrekeyBundle }
  | {
      ok: false;
      reason: "credential-expired" | "not-published" | "unreadable";
      detail?: string;
    };

interface EstablishSessionDeps {
  prekeyBundle: PrekeyBundleSource;
}

/** Every way a bundle can be refused, plus a response too malformed to judge. */
export type EstablishSessionFailure =
  | Extract<BundleVerdict, { ok: false }>["reason"]
  | "unreadable"
  /** No session suite both devices accept, or the highest below the floor. */
  | Extract<SessionSuiteSelection, { ok: false }>["reason"]
  /**
   * The device is listed by its account and has not published what a
   * handshake needs yet — no credential registered, or no current signed
   * prekey (`detail` says which). Ordinary for a device its account admitted a
   * moment ago; it is skipped for this send alone, and asks for what it missed or is handed its key later.
   */
  | "not-published";

/** The server's names for a device that has not published yet (`prekeys.fetch`). */
export const NOT_PUBLISHED_REASONS: ReadonlySet<string> = new Set([
  "no_credential",
  "no_signed_prekey",
]);

/*
 * A `prekeys.fetch` refused under its budget (`oramahost/prekeybudget.go`: `prekey_budget`, `prekey_target_budget`) is RATE_LIMITED
 * with `retry_after`. Never a reason to open a session without a one-time prekey: the
 * refusal is thrown as it came, and the outbox holds the send for the time the server
 * names, as it holds every such refusal (`serverNamedWait`, `outboxWait.ts`).
 */

export type EstablishSessionResult =
  | {
      ok: true;
      /** The session root. Persisting it is B3's business. */
      rootKey: Uint8Array;
      transcript: Uint8Array;
      /** The handshake header, serialized for the sealed envelope. */
      headerBytes: Uint8Array;
      offer: HandshakeOffer;
      /**
       * The device credential's published keys — what the bootstrap envelope's
       * outer seal is addressed to. Returned from here because this is
       * where the bundle was VERIFIED; a caller that fetched them separately
       * would be sealing to keys nothing checked.
       */
      recipientDeviceKeys: { x25519PublicKey: Uint8Array; mlkemPublicKey: Uint8Array };
      /**
       * The responder's first ratchet key pair, public halves.
       *
       * It is the signed prekey. The protocol requires the responder's initial ML-KEM
       * ratchet key to be "an explicit output of PQXDH... so the initiator has a
       * key to encapsulate to on turn 1" — the SPK is that output: it is
       * account-chain signed, it is in the bundle the initiator just verified,
       * and both its halves are already bound into the transcript. Minting a
       * separate initial ratchet key would add a second published key with the
       * same job and one more thing to rotate.
       */
      peerInitialRatchetKeys: { x25519Public: Uint8Array; mlkemPublic: Uint8Array };
      /** What the responder's key-confirmation MAC must equal. */
      expectedConfirmation: Uint8Array;
      /** True when the peer's pool was empty — a degraded, alarmable state. */
      oneTimePrekeyExhausted: boolean;
    }
  | {
      ok: false;
      reason: EstablishSessionFailure;
      detail?: string;
    };

/**
 * One device's served bundle, as `prekeys.fetch` answers it and as
 * `door.keys` serves each device of a contact ("as prekeys.fetch
 * answers"): the same fields, whichever plane served them.
 */
export interface ServedPrekeyBundle {
  /** The credential's suite and the signed prekey's, as stored. */
  cred_suite?: number;
  spk_suite?: number;
  ed25519_pub?: string;
  x25519_pub?: string;
  mlkem_pub?: string;
  /** The delivery-key commitment the account signed, and the keys beside it. */
  delivery_keys_hash?: string;
  delivery_x25519_pub?: string;
  delivery_mlkem_pub?: string;
  account_sig?: string;
  cred_created_at?: string;
  expires_at?: string;
  spk_id?: string;
  spk_seq?: number;
  /**
   * The session suites the signed prekey advertises, a `u16`
   * bitmap signed inside it (`anchat-prekey-v5`). 0 for a row stored before the
   * column (a v4 prekey): the bundle verdict names it (`no-session-suites`).
   */
  session_suites?: number;
  x25519_spk_pub?: string;
  mlkem_spk_pub?: string;
  device_sig?: string;
  spk_created_at?: string;
  opk_exhausted?: boolean;
  opk?: {
    opk_id?: string;
    x25519_opk_pub?: string;
    mlkem_opk_pub?: string;
  };
}

function requireField(value: string | undefined, what: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`prekeys.fetch: ${what} missing`);
  }
  return value;
}

/**
 * The suite a row was served with. Absent is 0 ("no suite"), which the bundle
 * verdict names (`no-suite`) — it is not guessed at here, and not read as the
 * current one.
 */
function requireSuite(value: number | undefined, what: string): number {
  if (value !== undefined && !Number.isInteger(value)) {
    throw new Error(`prekeys.fetch: ${what} is not an integer`);
  }
  return value ?? 0;
}

/**
 * The session suites a row was served with. Absent is 0 ("none"), which the bundle
 * verdict names (`no-session-suites`, a prekey of an older shape) — not guessed at
 * here, and never read as this build's own set.
 */
function requireSessionSuitesField(value: number | undefined): number {
  if (value !== undefined && !Number.isInteger(value)) {
    throw new Error("prekeys.fetch: session_suites is not an integer");
  }
  return value ?? 0;
}

function requireSeq(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("prekeys.fetch: spk_seq missing");
  }
  return value as number;
}

/**
 * The account plane's source: `prekeys.fetch`, claiming a one-time prekey of
 * the pool asked. Its refusals become the bundle answer's named facts.
 */
export function rpcPrekeyBundle(rpc: Pick<RpcClient, "invoke">): PrekeyBundleSource {
  return async (peerUserId, peerDeviceId, domain) => {
    try {
      const served = (await rpc.invoke("prekeys.fetch", {
        user_id: peerUserId,
        device_id: peerDeviceId,
        pool: domain,
      })) as ServedPrekeyBundle;
      return readServedBundle(peerUserId, peerDeviceId, served);
    } catch (err) {
      // The server judged the device lapsed on its clock — at the
      // edge of the window, where our server time and its database clock can
      // differ by moments. The same verdict this device would reach a moment
      // later, for this device only: never a reason to fail the whole send.
      if (err instanceof RpcError && err.code === "PEER_DEVICE_EXPIRED") {
        return { ok: false, reason: "credential-expired" };
      }
      // Not published yet: this device alone, never the whole send (a group send failed for every member over one new phone).
      const named = err instanceof RpcError ? err.details?.reason : undefined;
      if (
        err instanceof RpcError &&
        err.code === "NOT_FOUND" &&
        typeof named === "string" &&
        NOT_PUBLISHED_REASONS.has(named)
      ) {
        return { ok: false, reason: "not-published", detail: named };
      }
      // Nothing of this account is served to ours: named, so a
      // caller never reads it as a peer with no devices.
      if (isNoSharedConversationRefusal(err)) throw new NoSharedConversationError(peerUserId);
      throw err;
    }
  };
}

/**
 * The delivery plane's source: the bundle a contact's door served for exactly
 * this device (`door.keys`, claimed there; read into its typed form by the
 * transport). A request for any other device is a fault of the caller, refused
 * by name.
 */
export function servedPrekeyBundle(
  target: { userId: string; deviceId: string },
  bundle: PrekeyBundle,
): PrekeyBundleSource {
  return async (peerUserId, peerDeviceId) => {
    if (peerUserId !== target.userId || peerDeviceId !== target.deviceId) {
      throw new Error(
        `servedPrekeyBundle: a bundle served for ${target.deviceId} asked for ${peerDeviceId}`,
      );
    }
    return { ok: true, bundle };
  };
}

/**
 * A served bundle read into its typed form, or `unreadable` with what is
 * missing: a `prekeys.fetch` answer, and a device entry of `door.keys` (the
 * same shape, `oh.ServedKeyBundle`, with its mailbox beside it).
 */
export function readServedBundle(
  peerUserId: string,
  peerDeviceId: string,
  response: ServedPrekeyBundle,
): PrekeyBundleAnswer {
  const input = { peerUserId, peerDeviceId };
  let bundle: PrekeyBundle;
  try {
    const opk = response.opk;
    bundle = {
      credential: {
        suite: requireSuite(response.cred_suite, "cred_suite"),
        userId: input.peerUserId,
        deviceId: input.peerDeviceId,
        ed25519Pub: fromBase64(requireField(response.ed25519_pub, "ed25519_pub")),
        x25519Pub: fromBase64(requireField(response.x25519_pub, "x25519_pub")),
        mlkemPub: fromBase64(requireField(response.mlkem_pub, "mlkem_pub")),
        deliveryKeysHash: fromBase64(
          requireField(response.delivery_keys_hash, "delivery_keys_hash"),
        ),
        accountSig: fromBase64(requireField(response.account_sig, "account_sig")),
        // Both signatures cover the creation time, so a response without it
        // cannot be verified at all — the server serves it for this reason.
        createdAt: requireField(response.cred_created_at, "cred_created_at"),
        expiresAt: requireField(response.expires_at, "expires_at"),
      },
      deliveryKeys: {
        x25519Pub: fromBase64(requireField(response.delivery_x25519_pub, "delivery_x25519_pub")),
        mlkemPub: fromBase64(requireField(response.delivery_mlkem_pub, "delivery_mlkem_pub")),
      },
      signedPrekey: {
        suite: requireSuite(response.spk_suite, "spk_suite"),
        sessionSuites: requireSessionSuitesField(response.session_suites),
        spkId: requireField(response.spk_id, "spk_id"),
        spkSeq: requireSeq(response.spk_seq),
        x25519SpkPub: fromBase64(requireField(response.x25519_spk_pub, "x25519_spk_pub")),
        mlkemSpkPub: fromBase64(requireField(response.mlkem_spk_pub, "mlkem_spk_pub")),
        deviceSig: fromBase64(requireField(response.device_sig, "device_sig")),
        createdAt: requireField(response.spk_created_at, "spk_created_at"),
      },
      oneTimePrekey: opk
        ? {
            opkId: requireField(opk.opk_id, "opk.opk_id"),
            x25519OpkPub: fromBase64(requireField(opk.x25519_opk_pub, "opk.x25519_opk_pub")),
            mlkemOpkPub: fromBase64(requireField(opk.mlkem_opk_pub, "opk.mlkem_opk_pub")),
          }
        : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "unreadable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true, bundle };
}

export async function establishSession(
  input: EstablishSessionInput,
  deps: EstablishSessionDeps,
): Promise<EstablishSessionResult> {
  const answer = await deps.prekeyBundle(input.peerUserId, input.peerDeviceId, input.domain);
  if (!answer.ok) {
    return answer.detail === undefined
      ? { ok: false, reason: answer.reason }
      : { ok: false, reason: answer.reason, detail: answer.detail };
  }
  const bundle = answer.bundle;

  const verdict = verifyPrekeyBundle(
    bundle,
    input.peerAccountPublicKey,
    input.peerRoster,
    input.nowMs,
  );
  if (!verdict.ok) {
    return {
      ok: false,
      reason: verdict.reason,
      detail:
        verdict.reason === "malformed" || verdict.reason === "prekey-key-invalid"
          ? verdict.detail
          : undefined,
    };
  }

  // The handshake runs under the SELECTED session suite: the
  // highest this build and the VERIFIED advertisement share, and not below the
  // pair's floor. Before any key is used: the bundle already spent a one-time
  // prekey, and nothing more is spent on a suite this pair may not run under.
  // MUTATION: the floor passed as 1 — a gateway serving a suite-1-only prekey
  // walks a pair that confirmed suite 2 back to suite 1.
  const selection = selectSessionSuite(
    ACCEPTED_SESSION_SUITE_BITS,
    bundle.signedPrekey.sessionSuites,
    input.floor,
  );
  if (!selection.ok) {
    return {
      ok: false,
      reason: selection.reason,
      detail:
        selection.reason === "suite-below-floor"
          ? `the served prekey's highest common suite ${selection.suite} is below the floor ${selection.floor}`
          : `this device accepts 0x${ACCEPTED_SESSION_SUITE_BITS.toString(16)}, the served prekey 0x${bundle.signedPrekey.sessionSuites.toString(16)}`,
    };
  }

  const initiated = initiateHandshake(
    {
      sessionSuites: bundle.signedPrekey.sessionSuites,
      identityPub: bundle.credential.x25519Pub,
      spkId: bundle.signedPrekey.spkId,
      signedPrekeyPub: bundle.signedPrekey.x25519SpkPub,
      signedPrekeyMlkemPub: bundle.signedPrekey.mlkemSpkPub,
      oneTimePrekey: bundle.oneTimePrekey
        ? {
            opkId: bundle.oneTimePrekey.opkId,
            x25519Pub: bundle.oneTimePrekey.x25519OpkPub,
            mlkemPub: bundle.oneTimePrekey.mlkemOpkPub,
          }
        : undefined,
    },
    input.selfKeys,
    input.domain,
    { suite: selection.suite, initiatorSuites: ACCEPTED_SESSION_SUITE_BITS },
  );

  return {
    ok: true,
    rootKey: initiated.rootKey,
    transcript: initiated.transcript,
    headerBytes: encodeHandshakeOffer(initiated.offer),
    offer: initiated.offer,
    recipientDeviceKeys: {
      x25519PublicKey: bundle.credential.x25519Pub,
      mlkemPublicKey: bundle.credential.mlkemPub,
    },
    peerInitialRatchetKeys: {
      x25519Public: bundle.signedPrekey.x25519SpkPub,
      mlkemPublic: bundle.signedPrekey.mlkemSpkPub,
    },
    expectedConfirmation: initiated.expectedConfirmation,
    // A handshake with no one-time prekey has no DH4 and is recoverable from
    // the peer's seed alone — the caller surfaces this rather than
    // treating it as an ordinary session.
    oneTimePrekeyExhausted: !bundle.oneTimePrekey,
  };
}

/**
 * Which signed prekey the server serves for a device now — without spending
 * one of its one-time prekeys (`prekeys.fetch` with
 * `claim_one_time: false`).
 *
 * The evidence an unanswered session is replaced on: the responder has moved
 * to a newer signed prekey, and past its grace it cannot answer a handshake
 * that rests on the old one. The id is not verified, and need not be: it only
 * decides whether to make a fresh handshake, and that handshake fetches and
 * verifies its own bundle. A server that lies can make this device re-handshake
 * once per check interval, which it could already do by refusing the handshake
 * outright.
 *
 * The answer carries the whole served bundle (`advertised`), and with it the
 * session suites the device advertises: what an established session's suite is
 * compared with. That one IS verified before it counts
 * (`verifiedAdvertisement`): it decides a replacement under a higher suite.
 */
export async function servedSignedPrekeyId(
  rpc: Pick<RpcClient, "invoke">,
  userId: string,
  deviceId: string,
): Promise<ServedSignedPrekey> {
  let response: ServedPrekeyBundle;
  try {
    response = (await rpc.invoke("prekeys.fetch", {
      user_id: userId,
      device_id: deviceId,
      pool: "msg",
      claim_one_time: false,
    })) as ServedPrekeyBundle;
  } catch (err) {
    // The same verdicts a handshake's fetch reaches (above): a lapsed device
    // is refused for that device alone, and an account nothing is served to
    // is named.
    if (err instanceof RpcError && err.code === "PEER_DEVICE_EXPIRED") return { kind: "expired" };
    if (isNoSharedConversationRefusal(err)) throw new NoSharedConversationError(userId);
    return { kind: "unknown", detail: err instanceof Error ? err.message : String(err) };
  }
  if (typeof response.spk_id !== "string" || response.spk_id === "") {
    return { kind: "unknown", detail: "prekeys.fetch answered without spk_id" };
  }
  // The whole served bundle, read into its typed form: the advertisement it
  // carries is judged only after `verifiedAdvertisement` checked it.
  const read = readServedBundle(userId, deviceId, response);
  if (!read.ok) return { kind: "unknown", detail: read.detail ?? read.reason };
  return { kind: "advertised", spkId: response.spk_id, bundle: read.bundle };
}

/**
 * What `servedSignedPrekeyId` learned — three facts, not one string:
 *  - served: the device's current signed prekey id;
 *  - expired: the device has lapsed — refused like any send to it;
 *  - unknown: could not tell (a network failure, no current signed prekey) —
 *    nothing to act on; the session keeps carrying its handshake and the
 *    question is asked again at the next interval.
 */
export type ServedSignedPrekey =
  | { kind: "served"; spkId: string }
  /**
   * The same, with the whole bundle it was served in (not verified yet): what the
   * session-suite advertisement is judged from (`verifiedAdvertisement`). "served" alone names the id and no advertisement.
   */
  | { kind: "advertised"; spkId: string; bundle: PrekeyBundle }
  | { kind: "expired" }
  | { kind: "unknown"; detail: string };

/**
 * The session suites a served bundle advertises — only once the bundle verified
 * against the peer's pinned key and roster ("the verified
 * advertisement"). A prekey nobody's account signed advertises nothing: a
 * gateway that could forge one could steer a pair into a replacement it chose.
 */
export function verifiedAdvertisement(
  bundle: PrekeyBundle,
  peer: { accountPublicKey: Uint8Array; roster: SignedRoster },
  nowMs: number,
): { ok: true; spkId: string; sessionSuites: number } | { ok: false; reason: string } {
  const verdict = verifyPrekeyBundle(bundle, peer.accountPublicKey, peer.roster, nowMs);
  // MUTATION: the verdict not asked — an unsigned advertisement replaces a session.
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  return {
    ok: true,
    spkId: bundle.signedPrekey.spkId,
    sessionSuites: bundle.signedPrekey.sessionSuites,
  };
}
