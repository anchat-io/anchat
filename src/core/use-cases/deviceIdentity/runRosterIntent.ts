/**
 * Carry out a change to our own roster — decided against the head it will be
 * built on.
 *
 * ONE PLACE DECIDES, FOR THE FIRST TRY AND FOR EVERY REBUILD
 *
 * Two of our devices can build version N+1 on the same head; the server takes
 * one and refuses the other as a CONFLICT. The loser must not be retried as it
 * was — it names a previous link that is no longer the head — nor dropped: it
 * is REBUILT on the new head, after re-deciding whether it still applies. That
 * re-decision is exactly the decision the first attempt made, so both go
 * through here:
 *
 *   revoke             still active? Then revoke it — and anything it added,
 *                      or made primary, in the links we lost the race to (a
 *                      revoked device must not leave behind a device it let in).
 *   revoke-all-others  every active device but this one, as of the new head.
 *   clear              still in the revoked set?
 *   approve            not listed? Then add it. Listed under the key the owner
 *                      confirmed? Nothing to build; the confirmation answers
 *                      for it. Listed under another key? Refused
 *                      (`approvalStanding`).
 *   maintain           still anything to do? This device's
 *                      credential due for renewal, the roster close to expiry,
 *                      a companion lapsed, the primary lapsed. Built only in a
 *                      present session — so a LOST maintain link is not rebuilt
 *                      (`rebuildLostRosterChange`): the next present session
 *                      decides afresh, from the head as it then is.
 *   transfer-primary   still the valid primary, the target still listed and
 *                      valid? A transfer that lost to a revocation of its
 *                      target is moot, and says so.
 *   genesis            nothing: another device's genesis won, and this one
 *                      joins that account instead (`ensureDeviceIdentity`).
 *   supersede-recovery the head still at the cancelled recovery's base? Then
 *                      one link (the roster as it stands, its expiry renewed),
 *                      so the recovery's link no longer extends the head.
 *
 * Every link built here also prunes lapsed companions and moves the primary
 * role where the chain rule requires (`buildNextLink`).
 */

import type { Tx } from "@/infrastructure/db";
import type { RpcClient } from "@/infrastructure/sync/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ArchiveKeyRepository } from "@/data/repositories/ArchiveKeyRepository";
import { queueDeviceAdmissionHandOver } from "@/core/use-cases/archive/handOverArchiveKey";
import type { OwnRosterRepository } from "@/data/repositories/OwnRosterRepository";
import type { GroupRekeyOwedRepository } from "@/data/repositories/GroupRekeyOwedRepository";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import {
  acceptGenesis,
  extendChain,
  type ChainStep,
  type RosterChainHead,
} from "@/data/crypto/v2/rosterChain";
import { entryValidAt, type SignedRoster } from "@/data/crypto/v2/roster";
import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { generateDeliveryKey } from "@/data/crypto/v2/deliveryKey";
import { reconcileDeliveryKeys, type DeliveryKeyStore } from "@/data/crypto/v2/secretStore";
import { renewalDue, rosterRefreshDue, type LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import { revokeDevice } from "./revokeDevice";
import { forgetRevokedDevice } from "./forgetRevokedDevice";
import { fetchRosterChain, type ClockObserver } from "./fetchRosterChain";
import {
  approvalStanding,
  buildNextLink,
  enqueueRosterOp,
  entryFromIntent,
  JoinDeviceListedUnderOtherKeyError,
  owePrunedRekeys,
  removalsOf,
  type RosterIntent,
  type ThisDeviceCosigner,
} from "./ownRosterChange";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import { recordContested } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import type { ProfileAtRemoval } from "@/data/crypto/v2/canonical";
import type { AccountJoinRequestRepository } from "@/data/repositories/AccountJoinRequestRepository";

/**
 * What this run's removals commit to (`runRosterIntent` fills it before any link): the profile as
 * this device verified it, or null when the link removes nobody (no profile read for it).
 */
function profileVersionOf(ctx: RosterIntentContext): ProfileAtRemoval | null {
  return ctx.profileAtRemoval ?? null;
}

interface RosterIntentContext {
  userId: string;
  head: RosterChainHead;
  cosigner: ThisDeviceCosigner;
  /** Local bookkeeping time (re-keys owed, `created_at` of ops). */
  nowIso: string;
  /** When the link is signed: server time (`ServerTime.issuedAtIso`). */
  issuedAt: string;
  /** The lifetimes this build mints with (`rosterPolicy.ts`). */
  policy: LifetimePolicy;
  /** The roster's new expiry: `issuedAt` plus the policy's roster lifetime. */
  rosterExpiresAt: string;
  /** The groups a revocation re-keys. */
  groupsToRekey: readonly string[];
  /**
   * The account's profile as this device verified it: what every removal of the link
   * commits to. Filled by `runRosterIntent`, never by a caller; null for a link that removes
   * nobody.
   */
  profileAtRemoval?: ProfileAtRemoval | null;
  /**
   * The version the lost attempt was built as, when this is a rebuild: links
   * from it to the head are the ones that beat it.
   */
  lostAtVersion?: number;
}

export interface RosterIntentDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  rpc: Pick<RpcClient, "invoke">;
  outbox: Pick<OutboxRepository, "enqueue" | "rosterOpInFlight">;
  accountIdentity: AccountIdentityKeyPair;
  /** Where the served chain's server clock goes, and what its links are dated against. */
  clock: ClockObserver;
  rekeyOwed: Pick<GroupRekeyOwedRepository, "owe">;
  ownRoster: Pick<OwnRosterRepository, "acknowledgeDevice" | "contestDevice">;
  /** The request an approval answered — marked contested when refused by key. */
  joinRequests: Pick<AccountJoinRequestRepository, "setStatus">;
  /**
   * This device's delivery keys: a renewal commits to a new one, staged
   * as pending before its link is queued.
   */
  deliveryKeys: DeliveryKeyStore;
  /**
   * The account's profile as this device verifies it now (`readVerifiedProfileCommitment`): what a link's removals commit to. Throws `ProfileCommitmentUnverifiableError`
   * when this device cannot open it — the removal waits.
   */
  profileCommitment: () => Promise<ProfileAtRemoval>;
  /** The archive keys this device holds: a rebuilt approval owes the new device each. */
  archiveKeys: Pick<ArchiveKeyRepository, "listHeld">;
}

export type RosterIntentOutcome =
  | { kind: "enqueued"; rosterVersion: number }
  /** The head already says what the intent asked for. */
  | { kind: "already-true" }
  /**
   * This device, a companion, has lapsed and has no authority left: it returns only as a new device. Final for this id.
   */
  | { kind: "lapsed" }
  /**
   * This device, the PRIMARY, has lapsed while another device is still valid. Not final: the primary does not lose the account by going
   * unused. It signs nothing now, and waits — for a valid device to take the
   * role (which removes this one), or for every other device to lapse, when it
   * revives.
   */
  | { kind: "awaiting-revive" }
  /**
   * A roster change of this account's is still on its way to the server: a
   * link built now would be built on a head that is about to move, and lose.
   * The next present pass decides afresh.
   */
  | { kind: "in-flight" }
  /** It can no longer be done: a transfer whose target is gone, or asked of a non-primary. */
  | { kind: "moot"; reason: "not-primary" | "target-gone" };

export async function runRosterIntent(
  intent: RosterIntent,
  given: RosterIntentContext,
  deps: RosterIntentDeps,
): Promise<RosterIntentOutcome> {
  if (intent.kind === "genesis") return { kind: "already-true" };
  // What every removal of the link commits to: the profile as THIS
  // device verifies it now, read only when the link will remove someone — a revocation, or a
  // companion that has lapsed by `issuedAt` (a renewal with nobody to prune reads nothing).
  const removes =
    intent.kind === "revoke" ||
    intent.kind === "revoke-all-others" ||
    removalsOf(given.head, { issuedAt: given.issuedAt }, given.cosigner).size > 0;
  const ctx: RosterIntentContext = {
    ...given,
    profileAtRemoval: removes ? await deps.profileCommitment() : null,
  };
  const roster = ctx.head.roster;
  const active = new Set(roster.devices.map(d => d.deviceId));

  switch (intent.kind) {
    case "revoke":
    case "revoke-all-others": {
      const asked =
        intent.kind === "revoke"
          ? [intent.deviceId]
          : roster.devices.map(d => d.deviceId).filter(id => id !== ctx.cosigner.deviceId);
      const targets = new Set(asked.filter(id => active.has(id)));
      if (intent.kind === "revoke" && ctx.lostAtVersion !== undefined) {
        for (const id of await addedByDuringRace(ctx, new Set(asked), deps)) {
          if (active.has(id) && id !== ctx.cosigner.deviceId) targets.add(id);
        }
      }
      if (targets.size === 0) {
        if (ctx.lostAtVersion !== undefined && ctx.groupsToRekey.length > 0) {
          // Another link already removed them — ours lost the race to it. The
          // re-keys our lost attempt owed are still owed (keys the removed
          // device holds must retire), but no longer at the lost version,
          // whose own row stays FAILED and would read as a refused revocation
          // forever. Re-anchored at the head, which is already served.
          await deps.db.runInTransaction(tx =>
            deps.rekeyOwed.owe(
              ctx.groupsToRekey,
              `revocation already made by link ${ctx.head.roster.rosterVersion}`,
              ctx.head.roster.rosterVersion,
              ctx.nowIso,
              tx,
            ),
          );
        }
        return { kind: "already-true" };
      }
      const r = await revokeDevice(
        {
          userId: ctx.userId,
          deviceIds: [...targets],
          head: ctx.head,
          cosigner: ctx.cosigner,
          nowIso: ctx.nowIso,
          issuedAt: ctx.issuedAt,
          rosterExpiresAt: ctx.rosterExpiresAt,
          groupsToRekey: ctx.groupsToRekey,
          profileAtRemoval: profileVersionOf(ctx),
          intent,
        },
        deps,
      );
      return { kind: "enqueued", rosterVersion: r.rosterVersion };
    }

    case "clear": {
      if (!roster.revoked.some(r => r.deviceId === intent.deviceId)) {
        return { kind: "already-true" };
      }
      const r = await forgetRevokedDevice(
        {
          userId: ctx.userId,
          deviceId: intent.deviceId,
          head: ctx.head,
          cosigner: ctx.cosigner,
          nowIso: ctx.nowIso,
          issuedAt: ctx.issuedAt,
          rosterExpiresAt: ctx.rosterExpiresAt,
          groupsToRekey: ctx.groupsToRekey,
          profileAtRemoval: profileVersionOf(ctx),
        },
        deps,
      );
      return { kind: "enqueued", rosterVersion: r.rosterVersion };
    }

    case "approve": {
      // The same decision the first attempt made (`approvalStanding`), by key.
      const standing = approvalStanding(roster, intent.deviceId, fromBase64(intent.credHash));
      if (standing === "listed-other-key") {
        // The link that beat ours listed the id under a key the owner did not
        // confirm. Recorded before refusing — a refusal only in the log left
        // the request "approved" and "That was me" one tap away.
        await recordContested(ctx.userId, intent.deviceId, ctx.nowIso, deps);
        throw new JoinDeviceListedUnderOtherKeyError(intent.deviceId);
      }
      if (standing === "listed-same-key") {
        // Another of our devices' links added exactly the confirmed key and won
        // the race; the owner's confirmation answers the review's question.
        await deps.db.runInTransaction(async tx => {
          await deps.ownRoster.acknowledgeDevice(ctx.userId, intent.deviceId, tx);
          tx.emit(ownRosterTopic(ctx.userId));
        });
        return { kind: "already-true" };
      }
      const link = buildNextLink(
        ctx.head,
        {
          add: [entryFromIntent(intent.deviceId, intent)],
          issuedAt: ctx.issuedAt,
          expiresAt: ctx.rosterExpiresAt,
          profileAtRemoval: profileVersionOf(ctx),
        },
        ctx.cosigner,
        deps.accountIdentity,
      );
      await deps.db.runInTransaction(async tx => {
        await owePrunedRekeys(tx, deps.rekeyOwed, ctx.groupsToRekey, roster, link, ctx.nowIso);
        const linkOutboxId = await enqueueRosterOp(
          tx,
          deps.outbox,
          "device.approve",
          link,
          intent,
          {
            device_id: intent.deviceId,
          },
        );
        // The rebuilt link is a new row; the lost one's hand-over closed with it
        // (PARENT_FAILED). The approval's hand-over is owed again, behind this one
        // (`approveJoinRequest`).
        await queueDeviceAdmissionHandOver(
          tx,
          {
            userId: ctx.userId,
            deviceId: intent.deviceId,
            rosterVersion: link.rosterVersion,
            parentOutboxId: linkOutboxId,
          },
          { outbox: deps.outbox, heldArchiveKeys: t => deps.archiveKeys.listHeld(t) },
        );
      });
      return { kind: "enqueued", rosterVersion: link.rosterVersion };
    }

    case "maintain":
      return maintain(ctx, deps);

    case "supersede-recovery": {
      // Any link after the recovery's base takes the version its link would
      // need — ours, another device's, a completed revocation. Decided again
      // on every rebuild, so a supersede that lost to another link is moot.
      if (roster.rosterVersion > intent.baseVersion) return { kind: "already-true" };
      if (roster.rosterVersion < intent.baseVersion) {
        throw new Error(
          `runRosterIntent: the recorded head v${roster.rosterVersion} is behind the cancelled recovery's base v${intent.baseVersion}`,
        );
      }
      const issued = parseStrictTime(ctx.issuedAt, "issued_at");
      if (parseStrictTime(ctx.cosigner.credential.expiresAt) <= issued) {
        return roster.primaryDeviceId === ctx.cosigner.deviceId
          ? { kind: "awaiting-revive" }
          : { kind: "lapsed" };
      }
      const link = buildNextLink(
        ctx.head,
        {
          issuedAt: ctx.issuedAt,
          expiresAt: ctx.rosterExpiresAt,
          profileAtRemoval: profileVersionOf(ctx),
        },
        ctx.cosigner,
        deps.accountIdentity,
      );
      await deps.db.runInTransaction(async tx => {
        await owePrunedRekeys(tx, deps.rekeyOwed, ctx.groupsToRekey, roster, link, ctx.nowIso);
        await enqueueRosterOp(tx, deps.outbox, "roster.publish", link, intent, {
          account_public_key: toBase64(deps.accountIdentity.publicKey),
        });
      });
      return { kind: "enqueued", rosterVersion: link.rosterVersion };
    }

    case "transfer-primary": {
      const issued = parseStrictTime(ctx.issuedAt, "issued_at");
      if (roster.primaryDeviceId !== ctx.cosigner.deviceId) {
        return { kind: "moot", reason: "not-primary" };
      }
      if (parseStrictTime(ctx.cosigner.credential.expiresAt) <= issued) return { kind: "lapsed" };
      const target = roster.devices.find(d => d.deviceId === intent.deviceId);
      if (!target || !entryValidAt(target, issued)) {
        // Revoked, or lapsed, before the transfer landed: there is nobody to
        // hand the role to. Said, never silently dropped.
        return { kind: "moot", reason: "target-gone" };
      }
      const link = buildNextLink(
        ctx.head,
        {
          primary: intent.deviceId,
          issuedAt: ctx.issuedAt,
          expiresAt: ctx.rosterExpiresAt,
          profileAtRemoval: profileVersionOf(ctx),
        },
        ctx.cosigner,
        deps.accountIdentity,
      );
      await deps.db.runInTransaction(async tx => {
        await owePrunedRekeys(tx, deps.rekeyOwed, ctx.groupsToRekey, roster, link, ctx.nowIso);
        await enqueueRosterOp(tx, deps.outbox, "roster.publish", link, intent, {
          account_public_key: toBase64(deps.accountIdentity.publicKey),
        });
      });
      return { kind: "enqueued", rosterVersion: link.rosterVersion };
    }
  }
}

/** What a maintenance pass would do, decided against the head and the time. */
interface MaintenancePlan {
  renew: boolean;
  refresh: boolean;
  /** Devices (companions, or a primary) that have lapsed and must leave the roster. */
  prune: string[];
  /** This device has lapsed. */
  selfLapsed: boolean;
  /** This device has lapsed, is the primary, and every other device has too. */
  revive: boolean;
}

function maintenancePlan(
  roster: SignedRoster,
  cosigner: ThisDeviceCosigner,
  policy: LifetimePolicy,
  nowMs: number,
): MaintenancePlan {
  const selfLapsed = parseStrictTime(cosigner.credential.expiresAt) <= nowMs;
  const others = roster.devices.filter(d => d.deviceId !== cosigner.deviceId);
  const prune = others.filter(d => !entryValidAt(d, nowMs)).map(d => d.deviceId);
  const revive =
    selfLapsed && roster.primaryDeviceId === cosigner.deviceId && prune.length === others.length;
  return {
    renew: revive || renewalDue(policy, parseStrictTime(cosigner.credential.createdAt), nowMs),
    refresh: rosterRefreshDue(policy, parseStrictTime(roster.expiresAt), nowMs),
    prune,
    selfLapsed,
    revive,
  };
}

/**
 * Keep this device and its account current. ONE link carries
 * whatever is due — a renewal, the roster's new expiry, the lapsed devices
 * pruned, the primary role taken from a lapsed primary — so the chain grows by
 * at most one link per pass, and a device used once a month renews with two
 * thirds of its lifetime to spare.
 *
 * THE CALLER GUARANTEES A PRESENT SESSION: the app in the foreground, after
 * App Lock. A renewal made from a background launch would let a phone in a
 * drawer keep itself alive, which is exactly what lapsing exists to stop.
 */
async function maintain(
  ctx: RosterIntentContext,
  deps: RosterIntentDeps,
): Promise<RosterIntentOutcome> {
  const issued = parseStrictTime(ctx.issuedAt, "issued_at");
  const plan = maintenancePlan(ctx.head.roster, ctx.cosigner, ctx.policy, issued);
  if (plan.selfLapsed && !plan.revive) {
    return ctx.head.roster.primaryDeviceId === ctx.cosigner.deviceId
      ? { kind: "awaiting-revive" }
      : { kind: "lapsed" };
  }
  if (!plan.renew && !plan.refresh && plan.prune.length === 0) return { kind: "already-true" };

  // A RENEWAL ROTATES THE DELIVERY KEY (rule 4 as amended). The keys are
  // first brought in line with the credential this device presents — a renewal
  // adopted since the last pass moves pending to current — so the new key is
  // drawn distinct from the one it replaces and staged over no key a queued
  // link still commits to (only one roster op is ever in flight, below).
  const delivery = plan.renew
    ? generateDeliveryKey(
        ctx.cosigner.credential.suite,
        (
          await reconcileDeliveryKeys(
            deps.deliveryKeys,
            ctx.cosigner.credential.deliveryKeysHash,
            issued,
          )
        ).current,
      )
    : null;
  const renewed = delivery
    ? signDeviceCredential(
        {
          ...ctx.cosigner.credential,
          deliveryKeysHash: delivery.hash,
          createdAt: ctx.issuedAt,
          expiresAt: formatStrictTime(issued + ctx.policy.credentialLifetimeMs),
        },
        deps.accountIdentity,
      )
    : null;
  const link = buildNextLink(
    ctx.head,
    {
      renew: renewed
        ? {
            suite: renewed.suite,
            userId: renewed.userId,
            deviceId: renewed.deviceId,
            ed25519Pub: renewed.ed25519Pub,
            x25519Pub: renewed.x25519Pub,
            mlkemPub: renewed.mlkemPub,
            deliveryKeysHash: renewed.deliveryKeysHash,
            createdAt: renewed.createdAt,
            expiresAt: renewed.expiresAt,
          }
        : undefined,
      issuedAt: ctx.issuedAt,
      expiresAt: ctx.rosterExpiresAt,
      profileAtRemoval: profileVersionOf(ctx),
    },
    ctx.cosigner,
    deps.accountIdentity,
  );
  const credential = renewed ? toBase64(encodeCredential(renewed)) : null;
  const queued = await deps.db.runInTransaction(async tx => {
    // ONE CHANGE OF OURS IN FLIGHT AT A TIME. A maintenance link built while
    // another roster op of this account is still on its way is built on a head
    // that is about to move: it would lose the race, and a second renewal
    // queued beside the first is how this device once judged its own landed
    // renewal "displaced". Read in the transaction that
    // would enqueue, so two passes cannot both see none.
    if (await deps.outbox.rosterOpInFlight(ctx.userId, tx)) return false;
    // Staged BEFORE the link that commits to it is queued, and only once no
    // other op is in flight: a pending key a queued renewal names is never
    // overwritten. A transaction that rolls back after this leaves a pending
    // key nothing names, replaced by the next renewal.
    if (delivery) {
      await deps.deliveryKeys.write("delivery_key_pending", { pair: delivery, atMs: issued });
    }
    await owePrunedRekeys(tx, deps.rekeyOwed, ctx.groupsToRekey, ctx.head.roster, link, ctx.nowIso);
    await enqueueRosterOp(
      tx,
      deps.outbox,
      "roster.publish",
      link,
      { kind: "maintain" },
      {
        account_public_key: toBase64(deps.accountIdentity.publicKey),
        // The server registers the renewed credential in the link's own commit,
        // with the delivery key it commits to beside it: the server checks
        // the keys against the credential and serves them with it.
        ...(credential && delivery
          ? {
              credential,
              delivery_x25519_pub: toBase64(delivery.x25519Pub),
              delivery_mlkem_pub: toBase64(delivery.mlkemPub),
            }
          : {}),
      },
    );
    return true;
  });
  if (!queued) return { kind: "in-flight" };
  return { kind: "enqueued", rosterVersion: link.rosterVersion };
}

/**
 * Devices added, in the links that beat a lost revocation, by a device that
 * revocation was removing — and, transitively, by any device THOSE added. A
 * revoked device must not leave behind a device it let in, directly or through
 * one it let in. A device it handed the PRIMARY role to is tainted the same
 * way: the role is the one thing that survives disuse, and a device
 * being removed must not leave it with a device of its choosing.
 *
 * Read only from links this device VERIFIES here: the chain is walked from
 * genesis by the chain rule, pinned to our own root, and must arrive at exactly
 * the head the review just recorded. Links taken on the server's word would let
 * it name any of our devices as "added by the revoked one" and widen the
 * revocation to them.
 */
async function addedByDuringRace(
  ctx: RosterIntentContext,
  revoking: ReadonlySet<string>,
  deps: Pick<RosterIntentDeps, "rpc" | "accountIdentity" | "clock">,
): Promise<string[]> {
  const builtOn = (ctx.lostAtVersion ?? ctx.head.roster.rosterVersion) - 1;
  const served = await fetchRosterChain(ctx.userId, 0, deps);
  if (!served) throw new Error("runRosterIntent: the server serves no chain for our own account");
  const accountPublicKey = deps.accountIdentity.publicKey;
  const ordered = [...served.links]
    .filter(l => l.rosterVersion <= ctx.head.roster.rosterVersion)
    .sort((a, b) => a.rosterVersion - b.rosterVersion);
  let head: RosterChainHead | null = null;
  const verified: SignedRoster[] = [];
  for (const link of ordered) {
    const step: ChainStep = head
      ? extendChain(head, link, accountPublicKey)
      : acceptGenesis(link, ctx.userId, accountPublicKey, ctx.head.rootHash);
    if (step.kind !== "extended") {
      throw new Error(
        `runRosterIntent: the served chain does not verify at v${link.rosterVersion}`,
      );
    }
    head = step.head;
    verified.push(link);
  }
  if (!head || !constantTimeEqual(head.hash, ctx.head.hash)) {
    throw new Error(
      "runRosterIntent: the served chain does not reach the head this device recorded",
    );
  }

  const links = verified.filter(l => l.rosterVersion >= builtOn);
  const tainted = new Set(revoking);
  const added: string[] = [];
  for (let i = 1; i < links.length; i++) {
    const auth = links[i].authorization;
    if (auth.kind !== "device" || !tainted.has(auth.deviceId)) continue;
    const before = new Set(links[i - 1].devices.map(d => d.deviceId));
    for (const d of links[i].devices) {
      if (before.has(d.deviceId)) continue;
      added.push(d.deviceId);
      tainted.add(d.deviceId);
    }
    const promoted = links[i].primaryDeviceId;
    if (
      promoted !== links[i - 1].primaryDeviceId &&
      promoted !== auth.deviceId &&
      promoted !== ""
    ) {
      added.push(promoted);
      tainted.add(promoted);
    }
  }
  return added;
}
