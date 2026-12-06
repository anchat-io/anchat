/**
 * Fetch this account's roster and record what changed since this device last
 * looked.
 *
 * WHY THIS IS NOT PART OF THE BOOT PATH ANY MORE
 *
 * The comparison lived inside `ensureDeviceIdentity`, which runs once at
 * launch. That was enough when a roster change was only ever discovered by
 * launching. It is not enough now that the account topic announces one live: a
 * device added while the owner's other phone was sitting unlocked in their hand
 * appeared in the device list — the list re-reads on the announcement — with no
 * warning attached to it, because nothing recomputed the comparison. The
 * warning arrived at the next launch, which is precisely when it is least
 * useful.
 *
 * So the comparison is a use case of its own, called from both: once at boot,
 * and again whenever the roster moves.
 *
 * IT WRITES ONLY WHEN SOMETHING CHANGED, and that is load-bearing rather than
 * tidy. The write emits, the emit is what the live caller subscribes to, and an
 * unconditional write would therefore call itself forever.
 *
 * A REVOKED DEVICE RECORDS NOTHING ELSE. It marks its own removal and stops:
 * accumulating "was this you?" warnings about an account it has been thrown out
 * of would be asking a question it can no longer answer.
 */

import { forgetWalletAnswersSent } from "@/core/use-cases/wallets/contactWallets";
import type { Tx } from "@/infrastructure/db";
import type {
  OwnRosterRepository,
  OwnRosterSeenRow,
} from "@/data/repositories/OwnRosterRepository";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import {
  devicesThatCameAndWent,
  diffOwnRoster,
  OWN_ROSTER_LOST_DEVICE,
  OWN_ROSTER_RECORDED,
  ownRosterTopic,
  parseDeviceIds,
  serializeDeviceIds,
} from "@/data/crypto/v2/ownRosterDiff";
import { parseRosterBlob, serializeRosterBlob } from "@/data/crypto/v2/rosterWire";
import {
  isOwnKeys,
  standingIn,
  type OwnDeviceKeys,
  type OwnRosterVerdict,
} from "@/data/crypto/v2/ownRoster";
import { decodeCredential, encodeCredential } from "@/data/crypto/v2/credentialWire";
import type { DeviceCredentialFields } from "@/data/crypto/v2/canonical";
import type { SignedDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { OwnDeviceCredentialRepository } from "@/data/repositories/OwnDeviceCredentialRepository";
import type { RosterRevokedIdRepository } from "@/data/repositories/RosterRevokedIdRepository";
import { refreshOwnRoster, type RosterAuthorizer } from "./refreshOwnRoster";
import type { ClockObserver } from "./fetchRosterChain";
import type { RatchetSessionRepository } from "@/data/repositories/RatchetSessionRepository";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";

export interface ReviewOwnRosterInput {
  userId: string;
  deviceId: string;
  accountPublicKey: Uint8Array;
  nowIso: string;
}

export interface ReviewOwnRosterDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  ownRoster: OwnRosterRepository;
  rpc: Pick<RpcClient, "invoke">;
  /**
   * Sessions with our own devices the roster no longer lists are dropped with
   * the record: a removed phone must not keep receiving
   * what this one says, nor be believed when it writes.
   */
  sessions: Pick<RatchetSessionRepository, "deleteForPeerExcept">;
  /** The cumulative revoked-id set the chain rule enforces. */
  revokedIds: Pick<RosterRevokedIdRepository, "list" | "addAll" | "recordDepartures">;
  /**
   * This device's own credential, as it recorded it with its keys: what "this
   * device co-signed that link" is judged against — a key, never an id — and
   * where a renewal of it that landed is adopted.
   */
  ownCredential: Pick<OwnDeviceCredentialRepository, "find" | "adoptRenewal">;
  /** Where the answer's server clock goes, and what links are dated against. */
  clock: ClockObserver;
  /**
   * Sign a renewal of this device's credential with `I_acct` — only when the
   * head lists one this device does not hold yet. The link carries
   * the renewal's fields, not its account signature; Ed25519 is deterministic,
   * so this is the very credential the renewing pass signed. Loaded cold and
   * dropped.
   */
  signRenewal: (fields: DeviceCredentialFields) => Promise<SignedDeviceCredential>;
  /**
   * Where a re-key owed by this device is recorded, and the groups it
   * covers: a device of ours that removed itself and pruned lapsed companions
   * in the same link cannot pay their re-key — a device that stays does.
   */
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
  activeGroupIds: () => Promise<string[]>;
}

export interface ReviewOwnRosterResult {
  verdict: OwnRosterVerdict;
  roster: SignedRoster | null;
  /** Devices that appeared without this device adding them, newly seen this pass. */
  added: string[];
  /** What each device calls itself, keyed by device id. Owner-only. */
  names: Record<string, string>;
}

export async function reviewOwnRoster(
  input: ReviewOwnRosterInput,
  deps: ReviewOwnRosterDeps,
): Promise<ReviewOwnRosterResult> {
  // Walked from the head recorded here, by the chain rule: a link a
  // seed holder signed alone does not extend our own view either, and an
  // older roster (rollback) or a different one at a recorded version
  // (equivocation) records nothing.
  const {
    verdict,
    head,
    advanced,
    names,
    addedBy,
    removedBy,
    primaryMoves,
    prunedByLeaver,
    selfLeft,
    departures,
    recorded: seenBefore,
    ownKeys,
    presentedCredential,
    renewal,
  } = await refreshOwnRoster(
    {
      userId: input.userId,
      deviceId: input.deviceId,
      accountPublicKey: input.accountPublicKey,
    },
    {
      rpc: deps.rpc,
      ownRoster: deps.ownRoster,
      revokedIds: deps.revokedIds,
      ownCredential: deps.ownCredential,
      clock: deps.clock,
    },
  );
  const roster = head?.roster ?? null;

  // Links before a refused one are genuine and recorded below; the verdict
  // still reports the refusal. Nothing else is learnt from a walk that
  // accepted nothing new.
  if (
    !head ||
    !roster ||
    (!advanced && seenBefore?.roster_version === roster.rosterVersion && seenBefore.cosig)
  ) {
    // Judged once (see below): a stop already recorded is carried as it is.
    if (verdict.kind === "revoked" && !seenBefore?.self_revoked_at && !seenBefore?.self_lapsed_at) {
      const revokedAt = verdict.revokedAt;
      const lapse = prunedAsLapsed(revokedAt, seenBefore, input.deviceId);
      await deps.db.runInTransaction(async tx => {
        if (lapse) await deps.ownRoster.markSelfLapsed(input.userId, revokedAt, tx);
        else await deps.ownRoster.markSelfRevoked(input.userId, revokedAt, tx);
        tx.emit(ownRosterTopic(input.userId));
      });
    }
    if (verdict.kind === "displaced" && !seenBefore?.self_displaced_at) {
      await deps.db.runInTransaction(async tx => {
        await deps.ownRoster.markSelfDisplaced(input.userId, input.nowIso, tx);
        tx.emit(ownRosterTopic(input.userId));
      });
    }
    return { verdict, roster, added: [], names };
  }

  const standing = standingIn(roster, input.deviceId, ownKeys);
  const seen = seenBefore;
  const listedBefore = !!seen && parseDeviceIds(seen.device_ids).includes(input.deviceId);
  const currentIds = roster.devices.map(d => d.deviceId);

  // REVOKED: recorded with the head it arrived in.
  //
  // LISTED BEFORE, GONE NOW, AND NOT IN THE REVOKED SET: removed, and the
  // entry saying so dropped since ("clear from Removed"). The chain rule
  // guarantees this roster is newer and authorized; one that no longer names a
  // device it named is the account taking it off, and every peer reads it that
  // way. Recorded like a revocation, so this device stops sealing
  // (`refuseIfThisDeviceStopped`). A device waiting for approval was never
  // listed, so it is not caught by this.
  // Missing, but this device WAS listed: by the record it reviewed before, or —
  // approved, removed and cleared before it ever looked — its id is in the
  // cumulative revoked set, which keeps every id ever revoked. Removed, not
  // waiting for approval.
  const wasListed =
    (!!seen && parseDeviceIds(seen.device_ids).includes(input.deviceId)) ||
    head.revokedEver.has(input.deviceId);
  const takenOff = standing.kind === "revoked" || (standing.kind === "missing" && wasListed);
  // The SIGNED date it was taken off, when one is known — the revocation, or,
  // revoked and then cleared before this device looked, the date the walk
  // that took it off carries. Kept apart from the fallback below: only a
  // signed date is ever judged a prune.
  const removedSignedAt =
    standing.kind === "revoked"
      ? standing.revokedAt
      : takenOff
        ? (selfLeft?.revokedAt ?? seen?.self_revoked_at ?? null)
        : null;
  // When to record it: the signed date, else this device's clock — a removal
  // all the same, dated when this device learnt of it.
  const removedNow = takenOff ? (removedSignedAt ?? input.nowIso) : null;

  // A device THIS phone approved is not a stranger: the link that added it is
  // co-signed by this device, and the chain says so — asking the owner "was
  // this you?" about the phone they just approved here would teach them to
  // dismiss the question. Anything added by another device or by a recovery
  // is still asked about.
  //
  // "Co-signed by this device" means under THIS device's key, compared with
  // the credential it recorded with its keys — not a link naming its id,
  // which only says whose slot the co-signer used.
  const approvedHere = (id: string) => coSignedBy(addedBy[id], ownKeys);
  const added = diffOwnRoster(
    seen ? { deviceIds: parseDeviceIds(seen.device_ids) } : null,
    currentIds,
    input.deviceId,
  ).added.filter(id => !approvedHere(id));

  // Devices that came and went between two reviews — never listed in either,
  // so the diff above cannot see them. Only against a roster this device
  // recorded: a first sighting is a baseline.
  const cameAndWent =
    seen?.roster_blob && seen.account_sig
      ? devicesThatCameAndWent(
          {
            deviceIds: parseDeviceIds(seen.device_ids),
            revokedIds: parseRosterBlob(seen.roster_blob, seen.account_sig, seen.cosig).revoked.map(
              r => r.deviceId,
            ),
          },
          roster.revoked.map(r => r.deviceId),
          input.deviceId,
        ).filter(id => !approvedHere(id))
      : [];

  // DISPLACED: this device's id is listed under a key that is not its own. As final as a removal and it stops the device the same way
  // (`thisDeviceStop`), but it is its own fact. Once recorded it stays: a later
  // link restoring this device's hash was co-signed from a slot someone else
  // held in between.
  const displacedAt =
    seen?.self_displaced_at ?? (standing.kind === "displaced" ? input.nowIso : null);
  // PRUNED, NOT REMOVED. Every link revokes the lapsed devices it
  // finds, so a device revoked at or after its own window ran out was pruned
  // for disuse — "signed out after a long time without use", never "removed",
  // whose screen tells the owner the account is compromised. Two facts, two
  // records.
  // From what the walk carried when it can — the signed `revoked_at` against
  // the window the link before listed — and only otherwise from the
  // credential this device presents.
  //
  // JUDGED ONCE. A stop already recorded is carried, never judged again: a
  // later walk no longer holds the link that took this device off, and the
  // credential it presents may be older than the window that link pruned
  // against — judged again, a removal recorded from the walk would turn into
  // "signed out after a long time" and hide the compromise.
  const recordedStop = seen?.self_revoked_at ? "removed" : seen?.self_lapsed_at ? "lapsed" : null;
  const lapsedNow =
    removedNow !== null &&
    (recordedStop
      ? recordedStop === "lapsed"
      : selfLeft
        ? parseStrictTime(selfLeft.revokedAt) >= parseStrictTime(selfLeft.listedUntil)
        : // Only a SIGNED date is judged; none known is a removal.
          removedSignedAt !== null && prunedAsLapsed(removedSignedAt, seen, input.deviceId));
  // A stop already recorded stops this review too: a cleared entry leaves
  // `removedNow` null on a later walk, and a removed device must not gather
  // "was this you?" or primary-move alerts over its removed screen.
  const stopped = removedNow !== null || displacedAt !== null || recordedStop !== null;

  // A removal this device already knows about stands until a roster lists it
  // again. With the chain rule a removed id can never be listed again, so once
  // set it stays.
  const selfRevokedAt =
    lapsedNow || standing.kind === "current" ? null : (seen?.self_revoked_at ?? removedNow);

  // Read before the transaction, and only when owed.
  const groupsToRekey =
    prunedByLeaver.length > 0 && standing.kind === "current" ? await deps.activeGroupIds() : [];

  // Signed before the transaction: the seed is a Keychain read.
  // Only a renewal THIS walk carried is adopted: listed under another window
  // and not carried is our own slot seen from a head the adoption is past
  // (`renewalListedFor`).
  const renewalSigned =
    standing.kind === "current" && standing.listedAs === "another-window" && renewal
      ? await deps.signRenewal(renewal)
      : null;

  let newlyAdded: string[] = [];
  await deps.db.runInTransaction(async tx => {
    // WHAT IS OUTSTANDING IS READ HERE, IN THE WRITE, NEVER FROM `seen`.
    // `seen` was read before the fetch; in between, another review may have
    // recorded a newer head, the owner may have answered "That was me", and an
    // approval may have recorded a contest. Writing from `seen` undid all three
    // — a lost contest put "That was me" back in front of a key the owner never
    // confirmed.
    const now = await deps.ownRoster.find(input.userId, tx);
    // A review that recorded the same head, or a newer one, since `seen` was
    // read has already judged every link ours walked: its questions stand and
    // ours adds none. One that recorded an older head judged the devices it
    // lists; ours adds only the rest.
    const coveredByAnother =
      !!now && now.roster_version >= roster.rosterVersion && !sameRecord(now, seen);
    const judged = new Set(parseDeviceIds(now?.device_ids ?? ""));
    newlyAdded =
      stopped || coveredByAnother
        ? []
        : added.filter(id => !judged.has(id) || sameRecord(now, seen));
    const cameAndWentNew = stopped || coveredByAnother ? [] : cameAndWent;
    // Carried forward: an addition stays outstanding until the user says it
    // was them. Not even a device that is gone again drops out — only THIS
    // device removing it answers for it, and only
    // once that removal LANDED: a link this walk accepted, co-signed under
    // this device's key. Settling it when the removal was merely queued left
    // no warning behind if the removal then failed.
    const removedHere = (id: string) => coSignedBy(removedBy[id], ownKeys);
    const pending = stopped
      ? []
      : Array.from(
          new Set([
            ...parseDeviceIds(now?.pending_device_ids ?? ""),
            ...newlyAdded,
            ...cameAndWentNew,
          ]),
        ).filter(id => !removedHere(id));
    const landed = await deps.ownRoster.record(
      {
        user_id: input.userId,
        roster_version: roster.rosterVersion,
        device_ids: serializeDeviceIds(currentIds),
        seen_at: input.nowIso,
        pending_device_ids: serializeDeviceIds(pending),
        self_revoked_at: selfRevokedAt,
        roster_blob: serializeRosterBlob(roster),
        account_sig: toBase64(roster.accountSig),
        cosig: toBase64(roster.cosig),
        root_hash: toBase64(head.rootHash),
        self_displaced_at: displacedAt,
        account_vanished_at: now?.account_vanished_at ?? null,
        // A contested device settles only by leaving the roster.
        contested_device_ids: serializeDeviceIds(
          parseDeviceIds(now?.contested_device_ids ?? "").filter(id => currentIds.includes(id)),
        ),
      },
      tx,
    );
    if (lapsedNow && removedNow) await deps.ownRoster.markSelfLapsed(input.userId, removedNow, tx);
    // Only after a write that landed: a concurrent review holding a newer
    // roster owns the decision about which of our devices still stand.
    if (landed && renewalSigned && presentedCredential) {
      // OUR OWN RENEWAL LANDED: the head lists this device's keys
      // under a new window. From now on that credential is the one presented —
      // and the one the next link is co-signed under, which the chain rule
      // requires. Taken from the verified link that carried it, so it is the
      // one the head lists even when a newer one of ours lost a race.
      const adopted = await deps.ownCredential.adoptRenewal(
        input.deviceId,
        presentedCredential,
        toBase64(encodeCredential(renewalSigned)),
        input.nowIso,
        tx,
      );
      // No payload: inside a sync's coalescing batch the emitter keeps the
      // topic and drops the payload (changeEmitter.ts). The listener reads
      // the adopted credential itself — the one fact, from the one place.
      if (adopted) tx.emit(OWN_CREDENTIAL_RENEWED);
    }
    if (landed && !stopped && groupsToRekey.length > 0) {
      // A DEVICE OF OURS LEFT AND PRUNED OTHERS ON ITS WAY OUT: the
      // lapsed companions' group keys retire, and the device that pruned
      // them cannot pay. Every device that stays owes it; the first re-key of
      // ours to land settles it for all (`group_rekey_owed`).
      for (const p of prunedByLeaver) {
        await deps.rekeyOwed.owe(
          groupsToRekey,
          `lapsed device ${p.deviceIds.join(",")} pruned by a device that left`,
          p.rosterVersion,
          input.nowIso,
          tx,
        );
      }
    }
    if (landed) {
      // The head this device verified is recorded. Not `ownRosterTopic`: that
      // one also says a removal was QUEUED (`revokeDevice`), for the screens,
      // and what proves a removed device's session must wait for the head
      // that records it.
      tx.emit(OWN_ROSTER_RECORDED);
      // A DEVICE OF THIS ACCOUNT LEFT: the head recorded before this one listed
      // a device this one does not. Said by EVERY device that records it, so the rotation of
      // the profile key no longer depends on the device that made the removal — which, for a
      // Forget, is the device being erased. A stopped device (removed itself) says nothing.
      const before = parseDeviceIds(now?.device_ids ?? "");
      if (!stopped && before.some(id => !currentIds.includes(id))) tx.emit(OWN_ROSTER_LOST_DEVICE);
      await deps.revokedIds.addAll(input.userId, head.revokedEver, tx, input.nowIso);
      // Why each one left, judged from the link that took it off: My devices
      // says "signed out" for a phone pruned for disuse, never "removed".
      await deps.revokedIds.recordDepartures(input.userId, departures, tx);
      await deps.sessions.deleteForPeerExcept(input.userId, currentIds, tx);
      // THIS DEVICE IS A DEVICE OF ITS ACCOUNT FROM NOW ON — its genesis
      // landed, or an approval or a recovery listed it. The server
      // keys every device-scoped request on the registration that came with
      // it, and the sync engine, the outbox and push have been waiting.
      if (standing.kind === "current" && !listedBefore) tx.emit("own_device_registered");
      // The primary role moved, and not by this phone: the owner
      // is told, as for a device added elsewhere. A move this phone signed —
      // a transfer, or taking the role from a lapsed primary — says nothing.
      // Only moves this device watched as a member are here (`primaryMoves`): never at a first read, nor for the link that admits it — a
      // recovering phone is not yet a device of the account.
      const movedElsewhere = primaryMoves.filter(m => !coSignedBy(m.by, ownKeys));
      const last = movedElsewhere.at(-1);
      // No payload, for the same reason: the listener reads where the role
      // went from the head this transaction records.
      if (!stopped && last) tx.emit(OWN_PRIMARY_MOVED);
      // THIS DEVICE TOOK THE PRIMARY ROLE (back): the wallet answers it remembers
      // having sent describe its own earlier term, and another primary may have answered
      // differently since. Forgotten with the head that hands it the role, so its first
      // announce pass sends what the state is now. Every move to it counts, its own signing too.
      // MUTATION: not cleared — A→B→A leaves a contact on B's answer, judged "unchanged".
      if (!stopped && primaryMoves.some(m => m.to === input.deviceId)) {
        await forgetWalletAnswersSent(tx);
      }
    }
    tx.emit(ownRosterTopic(input.userId));
  });

  return { verdict, roster, added: newlyAdded, names };
}

/** The topic the review emits when the primary role moved without this phone. */
export const OWN_PRIMARY_MOVED = "own_primary_moved";

/**
 * The topic the review emits when a renewal of this device's credential was
 * adopted: the lapse warnings move to the new window.
 */
export const OWN_CREDENTIAL_RENEWED = "own_credential_renewed";

/**
 * Did the link that added a device carry this device's own co-signature —
 * under its own KEYS, whichever window its credential carried then?
 */
function coSignedBy(by: RosterAuthorizer | undefined, own: OwnDeviceKeys | null): boolean {
  return by?.kind === "device" && isOwnKeys(by.keysHash, own);
}

/** Is `now` still the very record `seen` was — no review wrote in between? */
function sameRecord(now: OwnRosterSeenRow | null, seen: OwnRosterSeenRow | null): boolean {
  if (!now || !seen) return now === seen;
  return now.roster_version === seen.roster_version && now.seen_at === seen.seen_at;
}

/**
 * Was this device's revocation at `revokedAt` the prune of a device that had
 * lapsed? Judged against the window the recorded head listed for
 * it, and only that — never the device clock, nor the credential it presents,
 * which can be older than a renewal not yet adopted and so lean toward
 * "lapsed". No window known: a removal, which fails toward the warning.
 */
function prunedAsLapsed(
  revokedAt: string,
  recorded: OwnRosterSeenRow | null,
  deviceId: string,
): boolean {
  const listed =
    recorded?.roster_blob && recorded.account_sig
      ? parseRosterBlob(recorded.roster_blob, recorded.account_sig, recorded.cosig).devices.find(
          d => d.deviceId === deviceId,
        )
      : undefined;
  return !!listed && parseStrictTime(revokedAt) >= parseStrictTime(listed.credExpiresAt);
}
