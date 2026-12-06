/**
 * Fetch a peer's identity anchor and roster CHAIN, judge them, and store what
 * survives.
 *
 * A READ FROM AN UNTRUSTED PLACE, TREATED AS ONE
 *
 * `roster.chain` is served by the gateway, which is the adversary this whole
 * subsystem is built against. Nothing served here is believed on arrival:
 * the anchor is checked against the pin, and every link is checked by the one
 * chain rule (`walkChain`) — its co-signature by a device of the previous link
 * or the recovery key, its predecessor hash, its version, and the root pinned
 * for this account. Anything that fails is REPORTED — never quietly replaced
 * with the cached value. A silent fallback at this point is indistinguishable,
 * from the outside, from the attack working.
 *
 * WHY A CHAIN
 *
 * `I_acct` comes from the seed. A roster merely signed by it is what a phisher
 * can produce, so a device appears for this peer only when a device the peer
 * already had — or the peer's recovery key — co-signed its arrival.
 *
 * TWO INDEPENDENT ANSWERS
 *
 * The anchor and the roster fail in different ways and mean different things,
 * so the result carries a verdict for each rather than collapsing them into one
 * "ok". A substituted anchor with a perfectly valid roster is the textbook
 * substitution attack — the roster verifies BECAUSE the attacker signed it —
 * and a single boolean would have to call that success.
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { isRosterStale, rosterLinkHash } from "@/data/crypto/v2/roster";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  PEER_ROSTER_ADVANCED,
  peerTrustTopic,
  type PeerRosterAdvanced,
  type PeerRosterOutcome,
} from "@/data/crypto/v2/peerTrust";
import { hexOf } from "@/data/crypto/v2/glogWire";
import {
  headFromStored,
  walkChain,
  type ChainStep,
  type LinkRefusal,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import { isUserPurged } from "@/data/repositories/purgedUsers";
import { oweRecoveryAnnounce } from "@/data/repositories/recoveryAnnounces";
import {
  fetchRosterChain,
  type ClockObserver,
  type ServedRosterChain,
} from "@/core/use-cases/deviceIdentity/fetchRosterChain";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import { ISSUED_AT_FUTURE_SKEW_MS } from "@/data/crypto/v2/rosterPolicy";

export interface RefreshPeerTrustInput {
  peerUserId: string;
  nowIso: string;
}

export interface RefreshPeerTrustDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  rpc: Pick<RpcClient, "invoke">;
  peerTrust: PeerTrustRepository;
  /**
   * Sessions with devices a newly accepted roster no longer lists are dropped
   * in the same transaction. Required: a refresh that
   * accepted a removal and kept talking to the removed device would make the
   * removal decorative.
   */
  sessions: Pick<RatchetSessionRepository, "deleteForPeerExcept">;
  /** The cumulative revoked-id set the chain rule enforces. */
  revokedIds: Pick<RosterRevokedIdRepository, "list" | "addAll">;
  /**
   * The server clock: every answer is measured, and a link dated past it is
   * judged again later rather than accepted.
   */
  clock: ClockObserver;
}

export type AnchorVerdict =
  /** The peer has published nothing yet. */
  | "absent"
  /** First sight — pinned now (trust on first use, verified later by the safety number). */
  | "pinned"
  /**
   * First sight, and no link the server served could be accepted — so nothing
   * was pinned. Not "pinned": that reads as "we trust this key, the roster was
   * odd", when the truth is that this device trusts nothing about the account.
   */
  | "unpinned"
  /**
   * An account this device recorded as vanished. Nothing is pinned, ever: a
   * vanish is terminal and a user id is one seed, so nothing legitimate is
   * served for it again. The purge removed the old pin with the account
   * (`forgetPeer`), and a purge is the gateway's word — so a first-sight pin
   * here was a faked vanish turned into a substituted key with no warning.
   */
  | "purged"
  /** Same key we already hold. */
  | "matched"
  /**
   * A DIFFERENT key from the one pinned, at ANY succession version. Nothing is
   * stored.
   *
   * There is no "succeeded". A succession is a new key signed by the OLD
   * one, and until that proof exists nothing here can tell a succession from a
   * substitution: a served `succession_version` is a number the gateway
   * writes. Accepting it moved the pin to whatever key was served beside a
   * bigger number and deleted the user's verification on the way, so the one
   * attack this check exists for passed as a routine identity change. The flow
   * that accepts a new key arrives with its proof.
   */
  | "substituted";

export interface RefreshPeerTrustResult {
  anchor: AnchorVerdict;
  roster: PeerRosterOutcome["kind"] | "absent" | "skipped";
  /** Which part of the chain rule refused a link, when `roster` is "refused". */
  refusal?: LinkRefusal;
  rosterVersion: number | null;
  /** Set for the outcomes a human needs to read. */
  detail?: string;
  /** Sessions dropped because their device left the roster this refresh accepted. */
  droppedSessions?: number;
  /**
   * The newest roster this device holds for the peer is past its expiry. A stall is what a gateway withholding a revocation looks like from
   * the outside, so it is a warning, never a silent accept.
   */
  stalled?: boolean;
}

export async function refreshPeerTrust(
  input: RefreshPeerTrustInput,
  deps: RefreshPeerTrustDeps,
): Promise<RefreshPeerTrustResult> {
  const held = await heldChainOf(input.peerUserId, deps);
  const served = await fetchRosterChain(input.peerUserId, held.afterVersion, deps);
  if (!served) {
    // NOT_FOUND is an ordinary state, not a failure: the peer simply has not
    // finished device setup.
    return { anchor: "absent", roster: "absent", rosterVersion: null };
  }
  return (await judgeServedChain(input, served, held, deps)).result;
}

/** What this device holds of a peer's chain: the walk starts after it. */
export interface HeldChain {
  pinned: Awaited<ReturnType<PeerTrustRepository["findAccountIdentity"]>>;
  holding: Awaited<ReturnType<PeerTrustRepository["findRoster"]>> | null;
  /** The version a served chain must continue from (0: from genesis). */
  afterVersion: number;
}

export async function heldChainOf(
  peerUserId: string,
  deps: Pick<RefreshPeerTrustDeps, "peerTrust">,
  /**
   * The judge of a vanish statement (`ServedRosterVerifier.rosterAt`) reads what a purge on the
   * server's word kept for it; every other reader holds nothing for a purged account.
   */
  forVanish = false,
): Promise<HeldChain> {
  const pinned = forVanish
    ? await deps.peerTrust.findAccountIdentityForVanish(peerUserId)
    : await deps.peerTrust.findAccountIdentity(peerUserId);
  const storedRow = forVanish
    ? await deps.peerTrust.findRosterForVanish(peerUserId)
    : await deps.peerTrust.findRoster(peerUserId);
  // Walk from what we hold; with nothing held (or a pin without its root),
  // from genesis.
  const holding = storedRow && pinned?.root_hash ? storedRow : null;
  return { pinned, holding, afterVersion: holding?.roster_version ?? 0 };
}

/**
 * The judgement of a served chain, wherever it was served from (`roster.chain`
 * on the account plane, the roster section of `door.keys` through a door): the
 * account key against the pin (first contact pins it), the links walked from
 * what this device holds, and the head they reach stored with its pin and its
 * dropped sessions — one rule for both roads. `head` is the roster this device
 * holds for the peer afterwards, with the account key it is held under, or null
 * when it holds none.
 */
export async function judgeServedChain(
  input: RefreshPeerTrustInput,
  served: Omit<ServedRosterChain, "joinedAt" | "names">,
  held: HeldChain,
  deps: Omit<RefreshPeerTrustDeps, "rpc">,
): Promise<{
  result: RefreshPeerTrustResult;
  head: { roster: SignedRoster; accountPublicKey: Uint8Array } | null;
}> {
  const { pinned, holding } = held;
  const servedKeyB64 = served.accountPublicKeyB64;

  let anchor: AnchorVerdict;
  if (!pinned) anchor = "pinned";
  else if (pinned.account_public_key === servedKeyB64) anchor = "matched";
  else anchor = "substituted";

  if (anchor === "substituted") {
    // Store NOTHING. Overwriting the pin is the one action that would make this
    // undetectable on the next fetch, and accepting the roster would install a
    // device set signed by a key the user never verified.
    return {
      head: null,
      result: {
        anchor,
        roster: "skipped",
        rosterVersion: null,
        detail: `anchor changed (served succession ${served.successionVersion}, pinned ${pinned?.succession_version}) with no proof from the pinned key`,
      },
    };
  }

  const accountKey = fromBase64(servedKeyB64);
  const head: RosterChainHead | null = holding
    ? headFromStored(
        parseRosterBlob(holding.roster_blob, holding.account_sig, holding.cosig),
        fromBase64(pinned?.root_hash as string),
        await deps.revokedIds.list(input.peerUserId),
        accountKey,
      )
    : null;
  const pinnedRoot = pinned?.root_hash ? fromBase64(pinned.root_hash) : null;

  const walk = walkChain(
    head,
    served.links,
    input.peerUserId,
    accountKey,
    pinnedRoot,
    deps.clock.nowMs() + ISSUED_AT_FUTURE_SKEW_MS,
  );
  const reached = walk.head;
  const advanced = reached !== null && reached !== head;

  let outcome: PeerRosterOutcome;
  if (walk.kind === "accepted") outcome = { kind: "accepted" };
  else if (walk.kind === "unchanged") outcome = { kind: "unchanged" };
  else outcome = outcomeOf(walk.at);

  const stalled = reached !== null && isRosterStale(reached.roster, input.nowIso);
  if (!advanced) {
    return {
      head: head ? { roster: head.roster, accountPublicKey: accountKey } : null,
      result: {
        // Nothing was accepted, so a first sight pinned nothing.
        anchor: anchor === "pinned" && !head ? "unpinned" : anchor,
        roster: outcome.kind,
        ...(outcome.kind === "refused" ? { refusal: outcome.reason } : {}),
        rosterVersion: head?.roster.rosterVersion ?? null,
        ...(stalled ? { stalled } : {}),
      },
    };
  }

  const droppedSessions = await deps.db.runInTransaction(async tx => {
    // Where the pin is written, in the same transaction: a purge landing
    // between a check and the write would otherwise still be pinned past.
    if (anchor === "pinned" && (await isUserPurged(tx, input.peerUserId))) return null;
    const rootB64 = toBase64(reached.rootHash);
    const recoveryB64 = toBase64(reached.roster.recoveryPub);
    if (anchor === "pinned") {
      await deps.peerTrust.pinAccountIdentity(
        {
          peer_user_id: input.peerUserId,
          account_public_key: servedKeyB64,
          succession_version: served.successionVersion,
          first_seen_at: input.nowIso,
          updated_at: input.nowIso,
          root_hash: rootB64,
          recovery_pub: recoveryB64,
        },
        tx,
      );
    } else {
      await deps.peerTrust.pinChainRoot(input.peerUserId, rootB64, recoveryB64, tx);
    }

    const landed = await deps.peerTrust.acceptRoster(
      {
        peer_user_id: input.peerUserId,
        roster_version: reached.roster.rosterVersion,
        roster_blob: serializeRosterBlob(reached.roster),
        account_sig: toBase64(reached.roster.accountSig),
        cosig: toBase64(reached.roster.cosig),
        expires_at: reached.roster.expiresAt,
        fetched_at: input.nowIso,
      },
      tx,
    );
    let dropped = 0;
    // Only if the roster really moved: a concurrent refresh that stored a
    // newer one first owns the decision about which sessions stand.
    if (landed) {
      await deps.revokedIds.addAll(input.peerUserId, reached.revokedEver, tx, input.nowIso);
      dropped = await deps.sessions.deleteForPeerExcept(
        input.peerUserId,
        reached.roster.devices.map(d => d.deviceId),
        tx,
      );
    }
    tx.emit(peerTrustTopic(input.peerUserId));
    if (landed) {
      // A link of this advance authorized by the RECOVERY key is a full recovery,
      // judged by the chain rule under the pinned key above (`walkChain`): named, so a
      // co-member re-announces the groups it shares with the recovered account.
      // MUTATION: left out — a member back from a full loss whose index entry never landed is
      // never told of its group again.
      // Only a recovery ABOVE the head this device held: a first sight walks the whole chain
      // from genesis, and a years-old recovery there is no news. The debt is
      // recorded here, in the commit that accepted the roster (`group_log_recovery_owed`).
      // MUTATION: the whole walk — a first sight of an account recovered long ago spends a pool
      // door per shared group on a re-announce nobody needs.
      const recovery =
        walk.kind === "accepted" && head !== null
          ? newestRecoveryLink(
              walk.accepted.filter(l => l.rosterVersion > head.roster.rosterVersion),
            )
          : null;
      if (recovery) {
        await oweRecoveryAnnounce(tx, input.peerUserId, recovery, deps.clock.nowMs());
      }
      const advanced: PeerRosterAdvanced = {
        userId: input.peerUserId,
        ...(recovery ? { recoveryLink: recovery } : {}),
      };
      tx.emit(PEER_ROSTER_ADVANCED, { ...advanced });
    }
    return dropped;
  });

  if (droppedSessions === null) {
    return {
      head: null,
      result: {
        anchor: "purged",
        roster: "skipped",
        rosterVersion: null,
        detail: "account recorded as vanished; nothing served for it is pinned",
      },
    };
  }
  return {
    head: { roster: reached.roster, accountPublicKey: accountKey },
    result: {
      anchor,
      // Links before a refused one are genuine and kept; the refusal is still
      // reported, because it is what a human needs to read.
      roster: outcome.kind,
      ...(outcome.kind === "refused" ? { refusal: outcome.reason } : {}),
      rosterVersion: reached.roster.rosterVersion,
      ...(droppedSessions > 0 ? { droppedSessions } : {}),
      ...(stalled ? { stalled } : {}),
    },
  };
}

function outcomeOf(step: ChainStep): PeerRosterOutcome {
  switch (step.kind) {
    case "rolled-back":
      return {
        kind: "rolled-back",
        heldVersion: step.headVersion,
        servedVersion: step.servedVersion,
      };
    case "equivocation":
      return { kind: "equivocation", version: step.version };
    case "refused":
      return { kind: "refused", reason: step.reason, version: step.version };
    case "unchanged":
      return { kind: "unchanged" };
    case "extended":
      return { kind: "accepted" };
    case "not-yet":
      return { kind: "not-yet", version: step.version, issuedAt: step.issuedAt };
  }
}

/** The newest accepted link authorized by the account's recovery key, as hex of its hash. */
export function newestRecoveryLink(accepted: readonly SignedRoster[]): string | null {
  for (let i = accepted.length - 1; i >= 0; i--) {
    if (accepted[i].authorization.kind === "recovery") return hexOf(rosterLinkHash(accepted[i]));
  }
  return null;
}
