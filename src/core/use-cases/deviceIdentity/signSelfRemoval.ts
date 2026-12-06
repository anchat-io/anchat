/**
 * Sign this device's removal from the account's roster because it is about to
 * forget the account (sent with no session).
 *
 * WHY FORGET HAS TO DO THIS
 *
 * Forget destroys this device's key material, and a device that cannot prove
 * its old identity must not claim it — the next sign-in mints a fresh install
 * id on purpose (`bootstrapDeviceIdentity`). Nothing removed the old id, so it
 * stayed on the signed roster with its credential and its prekeys: every
 * Forget-and-import cycle left one more device that no longer exists, listed as
 * able to read the account's messages, until the account met DEVICE_LIMIT.
 *
 * WHY IT SIGNS AND DOES NOT SEND
 *
 * It is the link Remove builds — roster N+1 with this device moved to the
 * revoked set, co-signed by this device — but it does not go through the outbox
 * as `device.revoke`. That needs a session of the account, and the Forget ends
 * the session and erases the outbox within seconds: offline or on a slow
 * network the removal never left the phone. Signing is the one step that
 * needs the keys, so it is done here, while they exist; the caller keeps the
 * signed request in a ledger that outlives the wipe and sends it to the public
 * `device.revoke-self`, now and at every later launch, until the server answers
 * (`forgetSelfRevoke`, `owedSelfRevoke`).
 *
 * WHICH HEAD
 *
 * The newest one this device can verify. `freshSelfRemovalHead` walks the
 * chain the server serves from what this device recorded (the same rule every
 * review applies); when the network cannot answer in time, the caller builds on
 * the head this device RECORDED (`recordedSelfRemovalHead`), which a review
 * verified when it was written. One rule decides both: the server takes the
 * link only as the next of its current head, and says `link_stale` by name when
 * the chain moved, so a link on an old head is refused — never stored over a
 * newer one.
 */

import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import type { DevicePrekeySecretRepository } from "@/data/repositories/DevicePrekeySecretRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { recordedOwnHead, refreshOwnRoster } from "./refreshOwnRoster";
import {
  buildNextLink,
  CosignerLapsedError,
  loadThisDeviceCosigner,
  rosterPayload,
  type ThisDeviceCosigner,
} from "./ownRosterChange";
import type { DeviceCredentialFields } from "@/data/crypto/v2/canonical";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import type { LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import type { ServerClock } from "@/infrastructure/time/ServerClock";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { SelfRevokeRequest } from "@/shared/purgeLedger";

interface SelfRemovalAccount {
  userId: string;
  deviceId: string;
}

interface SelfRemovalHeadDeps {
  /** Measured on the chain read below; what the removal is signed with. */
  clock: Pick<ServerClock, "observe" | "deviceNowMs" | "nowMs" | "issuedAtNotBefore">;
  rpc: Pick<RpcClient, "invoke">;
  accountIdentity: AccountIdentityKeyPair;
  ownRoster: Pick<OwnRosterRepository, "find">;
  revokedIds: Pick<RosterRevokedIdRepository, "list">;
  ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
}

/**
 * The head the removal is built on: where it came from (said in the log), and
 * a renewal of this device the head lists that no review adopted yet.
 */
export type SelfRemovalHead =
  | {
      kind: "head";
      from: "served" | "recorded";
      head: RosterChainHead;
      renewal: DeviceCredentialFields | null;
    }
  /** No roster, already revoked, or never approved onto it: nothing to take off. */
  | { kind: "not_on_roster" }
  /**
   * The served chain is one this device cannot extend (refused, or two links
   * at one version). Nothing is signed: N+1 on it would put the account's
   * signature on a history no verifier accepts. A fact about the chain, not a
   * failure of the network, so it is never answered with the recorded head.
   */
  | { kind: "unextendable"; verdict: "refused" | "equivocation"; rosterVersion: number };

/**
 * The chain as the server serves it, walked from what this device recorded.
 * Throws only what the read throws (the network, the database): every verdict
 * on the chain is an answer.
 */
export async function freshSelfRemovalHead(
  account: SelfRemovalAccount,
  deps: SelfRemovalHeadDeps,
): Promise<SelfRemovalHead> {
  const { verdict, head, renewal } = await refreshOwnRoster(
    {
      userId: account.userId,
      deviceId: account.deviceId,
      accountPublicKey: deps.accountIdentity.publicKey,
    },
    deps,
  );
  if (verdict.kind === "refused" || verdict.kind === "equivocation") {
    return { kind: "unextendable", verdict: verdict.kind, rosterVersion: verdict.rosterVersion };
  }
  if (!head || verdict.kind !== "current") return { kind: "not_on_roster" };
  return { kind: "head", from: "served", head, renewal };
}

/** The head this device recorded: what a review verified, read with no network. */
export async function recordedSelfRemovalHead(
  account: SelfRemovalAccount,
  deps: Pick<SelfRemovalHeadDeps, "accountIdentity" | "ownRoster" | "revokedIds">,
): Promise<SelfRemovalHead> {
  const head = await recordedOwnHead(account.userId, deps.accountIdentity.publicKey, deps);
  if (!head || !head.roster.devices.some(d => d.deviceId === account.deviceId)) {
    return { kind: "not_on_roster" };
  }
  return { kind: "head", from: "recorded", head, renewal: null };
}

interface SignSelfRemovalInput extends SelfRemovalAccount {
  policy: LifetimePolicy;
}

interface SignSelfRemovalDeps {
  clock: Pick<ServerClock, "issuedAtNotBefore">;
  /**
   * The profile the removal commits to, as THIS device last verified it — a Forget
   * signs with no network at all: the profile it last applied for its own account
   * (`knownProfileCommitment`). A publish that landed since makes the server refuse the removal
   * by name (`roster_profile_version_stale`), final for a phone that erased itself: the
   * account's other devices remove it instead.
   */
  knownProfileCommitment: () => Promise<ProfileAtRemoval>;
  accountIdentity: AccountIdentityKeyPair;
  prekeySecrets: Pick<DevicePrekeySecretRepository, "findOne">;
  ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
  wrapKey: Uint8Array;
}

export type SignSelfRemovalResult =
  /** Roster N+1 without this device, signed: the request `device.revoke-self` takes. */
  | { outcome: "signed"; rosterVersion: number; request: SelfRevokeRequest }
  /**
   * This device has lapsed: it has no authority to sign its own
   * removal, and needs none — the next link any valid device of the account
   * signs prunes it.
   */
  | { outcome: "lapsed" };

export async function signSelfRemoval(
  input: SignSelfRemovalInput,
  on: Extract<SelfRemovalHead, { kind: "head" }>,
  deps: SignSelfRemovalDeps,
): Promise<SignSelfRemovalResult> {
  const { head, renewal } = on;
  // A renewal of ours the walk carried and no review adopted yet: the removal
  // is co-signed under it, as the head lists it — never under the credential
  // before it, which every verifier refuses for good and would leave this
  // wiped device listed. Signed again with `I_acct`; not
  // stored, since this device is about to forget everything.
  const stored = await loadThisDeviceCosigner(input.deviceId, deps);
  const cosigner = renewal ? coSignerUnder(stored, renewal, deps.accountIdentity) : stored;
  const issuedAt = deps.clock.issuedAtNotBefore(
    head.roster.issuedAt,
    input.policy.signedTimeQuantumMs,
  );
  try {
    // `buildNextLink` does what the chain rule asks of every link: the
    // companions that have lapsed are pruned with this device, and the primary
    // role moves to the successor when this device held it. The
    // server accepts exactly that and nothing more (`oh.SelfRemovalOnly`).
    const link = buildNextLink(
      head,
      {
        revoke: [input.deviceId],
        issuedAt,
        expiresAt: formatStrictTime(parseStrictTime(issuedAt) + input.policy.rosterLifetimeMs),
        // What the removal commits to: the profile version this device knows.
        profileAtRemoval: await deps.knownProfileCommitment(),
      },
      cosigner,
      deps.accountIdentity,
    );
    return {
      outcome: "signed",
      rosterVersion: link.rosterVersion,
      request: { user_id: input.userId, ...rosterPayload(link) },
    };
  } catch (err) {
    // Not a failure to hide: a fact about this device, reported as itself.
    if (err instanceof CosignerLapsedError) return { outcome: "lapsed" };
    throw err;
  }
}

/** This device as co-signer, under a renewal of its own credential (same keys). */
function coSignerUnder(
  stored: ThisDeviceCosigner,
  renewal: DeviceCredentialFields,
  accountIdentity: AccountIdentityKeyPair,
): ThisDeviceCosigner {
  const signed = signDeviceCredential(renewal, accountIdentity);
  return { ...stored, credential: renewal, credentialBytes: encodeCredential(signed) };
}
