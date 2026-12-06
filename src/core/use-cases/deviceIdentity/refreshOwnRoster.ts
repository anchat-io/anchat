/**
 * Fetch this account's own roster chain and judge it.
 *
 * Walked from the head this device recorded, by the same rule a peer applies:
 * our own roster decides who gets our self-copies and sender keys, so a link a
 * seed holder signed alone must not extend it here either. Nothing is recorded
 * by this function — `reviewOwnRoster` records; this only fetches and judges.
 */

import { RpcError, type RpcClient } from "@/infrastructure/sync/types";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  evaluateOwnWalk,
  isOwnKeys,
  type OwnDeviceKeys,
  type OwnRosterVerdict,
} from "@/data/crypto/v2/ownRoster";
import {
  headFromStored,
  verifyStandaloneLink,
  walkChain,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import type {
  OwnRosterRepository,
  OwnRosterSeenRow,
} from "@/data/repositories/OwnRosterRepository";
import type {
  Departure,
  RosterRevokedIdRepository,
} from "@/data/repositories/RosterRevokedIdRepository";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import { decodeCredential } from "@/data/crypto/v2/credentialWire";
import type { ReadVia } from "@/infrastructure/db";
import { credentialHash, entryDescribes, type SignedRoster } from "@/data/crypto/v2/roster";
import { deviceKeysHash, type DeviceCredentialFields } from "@/data/crypto/v2/canonical";
import { fetchRosterChain, type ClockObserver } from "./fetchRosterChain";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";

interface RefreshOwnRosterInput {
  userId: string;
  deviceId: string;
  /** This account's own `I_acct` public half, derived from the seed. */
  accountPublicKey: Uint8Array;
}

interface RefreshOwnRosterDeps {
  rpc: Pick<RpcClient, "invoke">;
  ownRoster: Pick<OwnRosterRepository, "find">;
  revokedIds: Pick<RosterRevokedIdRepository, "list">;
  /**
   * This device's own credential, as it recorded it with its keys: what "the
   * roster lists THIS device" is judged against — its key, not its id alone.
   */
  ownCredential: Pick<OwnDeviceCredentialRepository, "find">;
  /**
   * Where the answer's server clock goes, and what a link's `issued_at` is
   * judged against.
   */
  clock: ClockObserver;
}

/** Who authorized the link that added a device. */
export type RosterAuthorizer =
  /** A device, identified by the keys it co-signed with — not its id alone. */
  | { kind: "device"; deviceId: string; keysHash: Uint8Array }
  | { kind: "recovery" }
  | { kind: "genesis" };

interface RefreshOwnRosterResult {
  verdict: OwnRosterVerdict;
  /**
   * The chain head this device should hold after this refresh: the newest
   * link the walk accepted, or what was already recorded. Null only when
   * nothing has ever been accepted.
   */
  head: RosterChainHead | null;
  /** True when the walk accepted links newer than the recorded head. */
  advanced: boolean;
  /** When each device joined, keyed by device id. Owner-only. */
  joinedAt: Record<string, string>;
  /** What each device calls itself. Owner-only. */
  names: Record<string, string>;
  /**
   * For each device a link accepted by THIS walk added: who authorized that
   * link. Read only from the links the walk verified, so the review can tell a
   * device this phone approved from one it did not.
   */
  addedBy: Record<string, RosterAuthorizer>;
  /**
   * For each device a link accepted by THIS walk took off the roster: who
   * authorized that link. A removal is answered when it LANDS — this is how
   * the review learns that one of this phone's own removals did.
   */
  removedBy: Record<string, RosterAuthorizer>;
  /**
   * Each time a link accepted by THIS walk moved the primary role
   * WHILE THIS DEVICE WAS A MEMBER WATCHING IT: to which device, and who
   * authorized it — so the review can tell the owner about a move this phone
   * did not make.
   *
   * Witnessed only: the role moved away from a primary this device
   * had recorded (a held head, so never at a first read, which walks the whole
   * history from genesis), and the link before the move listed this device
   * (so never for the link that admits it — a recovery's, which also makes the
   * recovering phone primary — nor while it waits for approval). A phone
   * entering the 12 words is not yet a device of the account and was told
   * "another of your devices is now your primary".
   */
  primaryMoves: Array<{ to: string; by: RosterAuthorizer }>;
  /**
   * Devices a link accepted by THIS walk revoked while its co-signer removed
   * ITSELF in that same link (a Forget, an App Lock destruct) — the lapsed
   * companions every link prunes. Their group keys still have to
   * retire, and the device that pruned them is gone: a device that
   * stays owes it.
   */
  prunedByLeaver: Array<{ deviceIds: string[]; rosterVersion: number }>;
  /**
   * When a link accepted by THIS walk took this device off: the `revoked_at`
   * that link signed (its own `issued_at`, by the chain rule) and the window
   * the link before it listed for this device. Whether it was removed or
   * pruned for disuse is judged from these two — never from the
   * device clock, nor from a credential this device presents.
   */
  selfLeft: { revokedAt: string; listedUntil: string } | null;
  /**
   * Why each device a link accepted by THIS walk revoked left the roster:
   * `left` when the link is the device's own, `lapsed` when the link revoked
   * it at or after the window the link before listed for it (pruned for
   * disuse), `removed` otherwise — so My devices can tell a phone
   * left in a drawer, or one forgotten by its owner, from a removal, which is
   * what points at a compromise. With each, the `keys_hash` the link before
   * listed it under: the one thing a device ending its gateway session may
   * check the server's pairing against.
   */
  departures: Departure[];
  /**
   * The row the walk started from, read once. The review diffs against THIS,
   * so its baseline and the walk's cannot be two different reads with a
   * concurrent review's write between them.
   */
  recorded: OwnRosterSeenRow | null;
  /**
   * This device as it knows itself — its keys and the credential it presents
   * — or null when it holds none yet. Read here, once, from local storage,
   * never from a roster.
   */
  ownKeys: OwnDeviceKeys | null;
  /** The credential this device presents, as read (wire form): what an adoption replaces. */
  presentedCredential: string | null;
  /**
   * The renewal of this device the head lists, when it is not the credential
   * this device presents: taken from the verified link that carried it, for the review to adopt. Null when the head lists what it
   * presents, or lists it not at all.
   */
  renewal: DeviceCredentialFields | null;
}

/** The head this device recorded for its own chain, or null if none yet. */
export async function recordedOwnHead(
  userId: string,
  accountPublicKey: Uint8Array,
  deps: Pick<RefreshOwnRosterDeps, "ownRoster" | "revokedIds">,
  via?: ReadVia,
): Promise<RosterChainHead | null> {
  return headOfRecorded(
    await deps.ownRoster.find(userId, via),
    userId,
    accountPublicKey,
    deps,
    via,
  );
}

async function headOfRecorded(
  seen: OwnRosterSeenRow | null,
  userId: string,
  accountPublicKey: Uint8Array,
  deps: Pick<RefreshOwnRosterDeps, "revokedIds">,
  via?: ReadVia,
): Promise<RosterChainHead | null> {
  if (!seen?.roster_blob || !seen.account_sig || !seen.root_hash) return null;
  return headFromStored(
    parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig),
    fromBase64(seen.root_hash),
    await deps.revokedIds.list(userId, via),
    accountPublicKey,
  );
}

export async function refreshOwnRoster(
  input: RefreshOwnRosterInput,
  deps: RefreshOwnRosterDeps,
): Promise<RefreshOwnRosterResult> {
  const recorded = await deps.ownRoster.find(input.userId);
  const held = await headOfRecorded(recorded, input.userId, input.accountPublicKey, deps);
  const served = await fetchRosterChain(input.userId, held?.roster.rosterVersion ?? 0, deps);
  // This device's own credential, read AFTER the fetch: a concurrent review
  // may have adopted a renewal meanwhile, and the adoption it compares against
  // must be the latest. Fresh, for the same reason.
  const ownCredential = input.deviceId
    ? await deps.ownCredential.find(input.deviceId, "fresh")
    : null;
  const presentedCredential = ownCredential?.credential ?? null;
  const presented = presentedCredential ? decodeCredential(fromBase64(presentedCredential)) : null;
  const ownKeys: OwnDeviceKeys | null = presented
    ? { keysHash: deviceKeysHash(presented), credHash: credentialHash(presented) }
    : null;
  if (!served) {
    // NOT_FOUND: the account has no genesis yet. A device that recorded a head
    // and now hears "nothing" is being lied to or talking to a reset namespace;
    // either way it is not "no roster" to this device.
    if (held)
      throw new Error(
        "refreshOwnRoster: the server serves no roster for an account with a recorded chain",
      );
    return {
      verdict: { kind: "no-roster" },
      head: null,
      advanced: false,
      joinedAt: {},
      names: {},
      addedBy: {},
      removedBy: {},
      primaryMoves: [],
      prunedByLeaver: [],
      selfLeft: null,
      departures: [],
      recorded,
      ownKeys,
      presentedCredential,
      renewal: null,
    };
  }
  if (served.accountPublicKeyB64 !== toBase64(input.accountPublicKey)) {
    // The key beside our own roster is not the one our seed derives: the
    // gateway is serving another account's anchor, or this seed is not this
    // account's. Nothing about this device can be judged from it.
    throw new Error("refreshOwnRoster: the served account key is not this seed's");
  }

  const walk = walkChain(
    held,
    served.links,
    input.userId,
    input.accountPublicKey,
    held?.rootHash ?? null,
    // Measured by the fetch just above.
    deps.clock.nowMs() + ISSUED_AT_FUTURE_SKEW_MS,
  );
  const head = walk.head ?? held;
  return {
    verdict: evaluateOwnWalk(walk, input.deviceId, ownKeys),
    head,
    advanced: walk.head !== null && walk.head !== held,
    joinedAt: served.joinedAt,
    names: served.names,
    ...authorizersOfChanges(held, walk.accepted, input.deviceId),
    recorded,
    ownKeys,
    presentedCredential,
    renewal: head ? renewalListedFor(head.roster, input.deviceId, ownKeys, walk.accepted) : null,
  };
}

/**
 * The credential the head lists for this device, when it is a renewal of the
 * one it presents: same keys, another hash. Found in the links THIS walk
 * accepted — a renewal is carried whole by the link that made it
 * (`renewed_credential`), and the chain rule checked there that the entry
 * describes it. Newest first: a later renewal supersedes an earlier one.
 *
 * Listed under another window and not carried by this walk is this device's
 * own slot seen from a head the adoption is already past: a concurrent review
 * adopted a renewal from a newer head while this one walked a lagging copy.
 * Nothing to adopt — and still this device, by its keys.
 */
function renewalListedFor(
  head: SignedRoster,
  deviceId: string,
  own: OwnDeviceKeys | null,
  accepted: ReadonlyArray<SignedRoster>,
): DeviceCredentialFields | null {
  const entry = head.devices.find(d => d.deviceId === deviceId);
  if (!entry || !own || !isOwnKeys(entry.keysHash, own)) return null;
  if (constantTimeEqual(entry.credHash, own.credHash)) return null;
  for (let i = accepted.length - 1; i >= 0; i--) {
    const renewed = accepted[i].renewedCredential;
    if (renewed && renewed.deviceId === deviceId && entryDescribes(entry, renewed)) return renewed;
  }
  return null;
}

/**
 * Who authorized each addition and each removal in the links this walk
 * accepted — the exact objects the chain rule verified, in order. Never the
 * served array by version range: it can hold a link the walk refused at a
 * version it reached.
 */
function authorizersOfChanges(
  held: RosterChainHead | null,
  accepted: ReadonlyArray<SignedRoster>,
  deviceId: string,
): Pick<
  RefreshOwnRosterResult,
  "addedBy" | "removedBy" | "primaryMoves" | "prunedByLeaver" | "selfLeft" | "departures"
> {
  const addedBy: Record<string, RosterAuthorizer> = {};
  const removedBy: Record<string, RosterAuthorizer> = {};
  const primaryMoves: Array<{ to: string; by: RosterAuthorizer }> = [];
  const prunedByLeaver: Array<{ deviceIds: string[]; rosterVersion: number }> = [];
  const departures: Departure[] = [];
  let selfLeft: RefreshOwnRosterResult["selfLeft"] = null;
  let beforeEntries = new Map((held?.roster.devices ?? []).map(d => [d.deviceId, d]));
  let before = new Set((held?.roster.devices ?? []).map(d => d.deviceId));
  let primaryBefore = held?.roster.primaryDeviceId ?? null;
  for (const link of accepted) {
    const auth = link.authorization;
    const by: RosterAuthorizer =
      auth.kind === "device"
        ? { kind: "device", deviceId: auth.deviceId, keysHash: deviceKeysHash(auth.credential) }
        : { kind: auth.kind };
    const after = new Set(link.devices.map(d => d.deviceId));
    for (const id of after) if (!before.has(id)) addedBy[id] = by;
    for (const id of before) {
      if (after.has(id)) continue;
      removedBy[id] = by;
      const revoked = link.revoked.find(r => r.deviceId === id);
      const listed = beforeEntries.get(id);
      if (revoked && listed) {
        departures.push({
          deviceId: id,
          keysHash: listed.keysHash,
          kind:
            auth.kind === "device" && auth.deviceId === id
              ? "left"
              : parseStrictTime(revoked.revokedAt) >= parseStrictTime(listed.credExpiresAt)
                ? "lapsed"
                : "removed",
        });
      }
    }
    // MUTATION: dropping `held !== null` alerts at a first read (every move in
    // the account's history); dropping `before.has(deviceId)` alerts a
    // recovering or pending phone for the link that admits it.
    if (
      held !== null &&
      before.has(deviceId) &&
      primaryBefore !== null &&
      link.primaryDeviceId !== primaryBefore &&
      link.primaryDeviceId
    ) {
      primaryMoves.push({ to: link.primaryDeviceId, by });
    }
    const mine = beforeEntries.get(deviceId);
    const revokedMine = link.revoked.find(r => r.deviceId === deviceId);
    if (mine && !after.has(deviceId) && revokedMine) {
      selfLeft = { revokedAt: revokedMine.revokedAt, listedUntil: mine.credExpiresAt };
    }
    beforeEntries = new Map(link.devices.map(d => [d.deviceId, d]));
    if (auth.kind === "device" && !after.has(auth.deviceId)) {
      const others = [...before].filter(id => !after.has(id) && id !== auth.deviceId);
      if (others.length > 0) {
        prunedByLeaver.push({ deviceIds: others, rosterVersion: link.rosterVersion });
      }
    }
    primaryBefore = link.primaryDeviceId;
    before = after;
  }
  return { addedBy, removedBy, primaryMoves, prunedByLeaver, selfLeft, departures };
}

/**
 * The version of this account's roster the server serves now — its own link
 * verified — or null when it serves none.
 *
 * Asked by a re-key that must not run ahead of the revocation it answers
 * (migration 0063): the question is only whether the server has taken roster
 * N. A link whose own signatures do not hold answers nothing, so it throws.
 */
export async function servedOwnRosterVersion(
  input: { userId: string; accountPublicKey: Uint8Array },
  deps: { rpc: Pick<RpcClient, "invoke"> },
): Promise<number | null> {
  let res: { roster_blob?: string; account_sig?: string; cosig?: string };
  try {
    res = await deps.rpc.invoke<{ user_id: string }, typeof res>("roster.fetch", {
      user_id: input.userId,
    });
  } catch (err) {
    if (err instanceof RpcError && err.code === "NOT_FOUND") return null;
    throw err;
  }
  if (!res.roster_blob || !res.account_sig) {
    throw new Error("servedOwnRosterVersion: roster.fetch returned an incomplete response");
  }
  const roster = parseRosterBlob(res.roster_blob, res.account_sig, res.cosig ?? null);
  if (roster.userId !== input.userId || !verifyStandaloneLink(roster, input.accountPublicKey)) {
    throw new Error("servedOwnRosterVersion: served roster is not this account's");
  }
  return roster.rosterVersion;
}
