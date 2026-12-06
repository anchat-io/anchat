/**
 * A CONTACT VANISHED.
 *
 * The server no longer fans a vanish out to DM peers: it does not know them.
 * The vanishing device tells each contact itself, with a `dm.control
 * account.vanishing` deposit carrying the vanish request it signed for the
 * server; a contact that missed it learns on its next op through one of the
 * vanished account's doors, answered `ACCOUNT_VANISHED { proof }`. Either way
 * the erase follows one judgement and one erase, here.
 *
 * WHAT MAKES IT TRUE (as for the account's own devices,
 * `confirmAccountVanished`). The statement is
 *   Sign_{I_dev}("anchat-vanish-v4" ∥ suite ∥ user_id ∥ roster_version ∥ nonce ∥ timestamp)
 * and holds only if the account's roster at `roster_version` — reached from the
 * roster this device verified for the contact — lists the signing device under
 * exactly the keys the statement names, valid when it signed, and the signature
 * verifies under that key. A server, or another contact, that could erase our
 * chat by saying "they vanished" would need a device key of theirs.
 *
 * THE BODY departs from the earlier pinned shape `{ vanish_at, nonce, device_id,
 * device_sig }` by two fields, because those four cannot be checked: the signed
 * bytes bind `roster_version` and the suite, and the roster lists a device's
 * key by its credential's keys, not by the key itself. So the deposit carries
 * `roster_version` and `credential { suite, ed25519_pub, x25519_pub, mlkem_pub }`
 * — the same fields `ACCOUNT_VANISHED`'s proof serves (S1's `AckAccountVanished`).
 *
 * THE ERASE: the contact record `closed`, the DM erased (reason
 * `peer_vanished`), the doors we handed them revoked, the verification of them
 * ended, and every other trace of the account (`purgeUserLocally`, the
 * tombstone first). The DM erase used to live in `account.purged`'s handler;
 * it lives here now, the server having no DM to name.
 *
 * THE RECORD OF IT. The erase deletes the roster it judged the statement under,
 * so it records on the tombstone that THIS device verified the vanish
 * (`vanish_verified_at`, migration 0296; never written on the server's word).
 * A later claim of the same vanish — a door's `ACCOUNT_VANISHED`, a second copy
 * of the notice — is answered by that record, not judged again against a
 * roster that is gone (logged unverifiable, and the
 * copies still queued to them retried for ever). And the copies still queued to
 * them are refused by name in the erase's own transaction.
 *
 * A CO-MEMBER WHO IS NOT A CONTACT. This device
 * holds no roster for them, but each private group head that lists them
 * ACCEPTED pins their account key and the roster head the log verified: a door's
 * proof is judged there (`VanishedMembersPort.judgeViaGroups`), its links walked
 * forward from that head. Such a verdict holds in those groups only
 * (`eraseVanishedMember`): no tombstone, no DM erased on a group's word. Either
 * verdict has an admin device queue the account's removal from the groups that
 * list it (`queueVanishedRemovals`), as only a signed link changes a head.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { requireKnownSuite } from "@/data/crypto/v2/cipherSuite";
import { vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import { entryHoldsKeys, entryValidAt } from "@/data/crypto/v2/roster";
import { parseRosterBlob } from "@/data/crypto/v2/rosterWire";
import { isStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type {
  OpenedControlFields,
  SenderCredentialKeys,
} from "@/infrastructure/delivery/interfaces";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { isVanishVerified, recordVanishVerified } from "@/data/repositories/purgedUsers";
import { refuseJobsToVanished } from "@/data/repositories/DepositJobRepository";
import {
  groupsWhereVanished,
  recordGroupMemberVanished,
} from "@/data/repositories/groupMemberVanished";
import { readContact } from "@/infrastructure/delivery/doorKeeper";
import { endVerificationOf, eraseDm, nowOf, type RelationDeps } from "./dmRelation";

/** The vanish request a device signed, as a deposit or a door's proof carries it. */
export interface VanishStatement {
  device_id: string;
  roster_version: number;
  /** base64, 16 bytes. */
  nonce: string;
  /** The signed time (strict ISO). */
  timestamp: string;
  /** base64 Ed25519 signature over `vanishBytes`. */
  device_sig: string;
  credential: { suite: number; ed25519_pub: string; x25519_pub: string; mlkem_pub: string };
}

/** The `account.vanishing` body: the statement, its time named `vanish_at`. */
/**
 * The `account.vanishing` deposit's body. The device's credential keys do NOT travel:
 * with ML-KEM's 1184 bytes they made a control no control size holds. The
 * body names them by the hash the roster pins (`keys_hash`, `deviceKeysHash`, base64), and
 * the reader takes the keys from the credential the deposit's certificate was verified
 * under (`OpenedDmEvent.senderCredential`), refusing `credential-unknown` when that is not
 * the credential the hash names. A door's `ACCOUNT_VANISHED` proof carries its keys still:
 * no certificate stands beside it.
 */
export interface AccountVanishingBody {
  vanish_at: string;
  nonce: string;
  device_id: string;
  device_sig: string;
  roster_version: number;
  /** base64 of `deviceKeysHash` of the signing device's credential. */
  keys_hash: string;
}

export type VanishVerdict =
  | { kind: "vanished"; signedAt: string }
  | { kind: "unverifiable"; reason: string };

/** A verdict through the groups' own pins: the groups whose anchor verified it. */
export type GroupVanishVerdict =
  | { kind: "vanished"; signedAt: string; conversationIds: string[] }
  | { kind: "unverifiable"; reason: string };

/**
 * The private groups' half of a vanish, from the composition root (the DM flow imports nothing
 * of the groups' runtime): `groups/vanishedMember.ts`.
 */
export interface VanishedMembersPort {
  /**
   * The statement judged through every live group head that lists the account ACCEPTED: its
   * recorded account key and roster head, the proof's links walked forward from it. Read
   * through `tx`; no network, no write.
   */
  judgeViaGroups(
    tx: Tx,
    userId: string,
    st: VanishStatement,
    links: unknown,
  ): Promise<GroupVanishVerdict>;
  /**
   * In each live group of `groups` ("all": every one) that lists the account, where this
   * account is OWNER or ADMIN, its removal queued in `tx` (what the rules refuse is not).
   */
  queueVanishedRemovals(tx: Tx, userId: string, groups: readonly string[] | "all"): Promise<number>;
}

const str = (v: unknown): v is string => typeof v === "string" && v !== "";

function parseCredential(raw: unknown): VanishStatement["credential"] | null {
  const c = raw as Partial<VanishStatement["credential"]> | null;
  if (
    !c ||
    typeof c.suite !== "number" ||
    !str(c.ed25519_pub) ||
    !str(c.x25519_pub) ||
    !str(c.mlkem_pub)
  ) {
    return null;
  }
  return {
    suite: c.suite,
    ed25519_pub: c.ed25519_pub,
    x25519_pub: c.x25519_pub,
    mlkem_pub: c.mlkem_pub,
  };
}

/**
 * A statement out of an `account.vanishing` body, with the keys of the credential the
 * deposit's certificate proved (`sender`): `malformed` when the body is not one,
 * `credential-unknown` when the keys it names by hash are not those (or none was proved).
 */
export function statementOfDeposit(
  raw: unknown,
  sender: SenderCredentialKeys | undefined,
): VanishStatement | "malformed" | "credential-unknown" {
  const b = raw as Partial<AccountVanishingBody> & { credential?: unknown };
  if (
    !b ||
    // The keys travel no more: a body that carries them is an older shape, refused.
    // MUTATION: the keys read from the body again — a control no control size holds.
    b.credential !== undefined ||
    !str(b.keys_hash) ||
    !str(b.vanish_at) ||
    !str(b.nonce) ||
    !str(b.device_id) ||
    !str(b.device_sig) ||
    !Number.isInteger(b.roster_version)
  ) {
    return "malformed";
  }
  if (!sender || sender.deviceId !== b.device_id || !sameKeysHash(sender, b.keys_hash)) {
    return "credential-unknown";
  }
  return {
    device_id: b.device_id,
    roster_version: b.roster_version as number,
    nonce: b.nonce,
    timestamp: b.vanish_at,
    device_sig: b.device_sig,
    credential: {
      suite: sender.suite,
      ed25519_pub: toBase64(sender.ed25519Pub),
      x25519_pub: toBase64(sender.x25519Pub),
      mlkem_pub: toBase64(sender.mlkemPub),
    },
  };
}

/** Does `keysHash` (base64) name exactly these credential keys? */
export function sameKeysHash(keys: SenderCredentialKeys, keysHash: string): boolean {
  let named: Uint8Array;
  try {
    named = fromBase64(keysHash);
  } catch {
    return false;
  }
  const held = deviceKeysHash(keys);
  if (named.length !== held.length) return false;
  let diff = 0;
  for (let i = 0; i < held.length; i++) diff |= held[i] ^ named[i];
  return diff === 0;
}

/** A statement out of `ACCOUNT_VANISHED`'s `proof.statement`, for `userId`, or null. */
export function statementOfProof(userId: string, raw: unknown): VanishStatement | null {
  const s = raw as (Partial<VanishStatement> & { user_id?: unknown }) | null;
  const credential = parseCredential(s?.credential);
  if (
    !s ||
    s.user_id !== userId ||
    !credential ||
    !str(s.device_id) ||
    !str(s.nonce) ||
    !str(s.timestamp) ||
    !str(s.device_sig) ||
    !Number.isInteger(s.roster_version)
  ) {
    return null;
  }
  return {
    device_id: s.device_id,
    roster_version: s.roster_version as number,
    nonce: s.nonce,
    timestamp: s.timestamp,
    device_sig: s.device_sig,
    credential,
  };
}

/**
 * The one judgement: `head` is the contact's roster this device holds verified
 * (reached through the proof's links when they were needed). Pure.
 */
export function judgeVanishStatement(
  userId: string,
  st: VanishStatement,
  head: SignedRoster | null,
): VanishVerdict {
  if (!head) return { kind: "unverifiable", reason: "no verified roster is held for them" };
  if (head.rosterVersion !== st.roster_version) {
    return {
      kind: "unverifiable",
      reason: `signed over v${st.roster_version}, held v${head.rosterVersion}`,
    };
  }
  const listed = head.devices.find(d => d.deviceId === st.device_id);
  if (!listed) return { kind: "unverifiable", reason: "the signer is not listed" };
  let suite: number;
  try {
    suite = requireKnownSuite(st.credential.suite, "the vanishing device's credential");
  } catch (err) {
    return { kind: "unverifiable", reason: err instanceof Error ? err.message : String(err) };
  }
  const keys = {
    suite,
    deviceId: st.device_id,
    ed25519Pub: fromBase64(st.credential.ed25519_pub),
    x25519Pub: fromBase64(st.credential.x25519_pub),
    mlkemPub: fromBase64(st.credential.mlkem_pub),
  };
  if (!entryHoldsKeys(listed, keys))
    return { kind: "unverifiable", reason: "the keys are not the roster's" };
  if (!isStrictTime(st.timestamp))
    return { kind: "unverifiable", reason: "the signed time is not a time" };
  const signed = vanishBytes({
    suite,
    userId,
    rosterVersion: st.roster_version,
    nonce: fromBase64(st.nonce),
    timestamp: st.timestamp,
  });
  if (!verifyEd25519Strict(fromBase64(st.device_sig), signed, keys.ed25519Pub)) {
    return { kind: "unverifiable", reason: "the signature does not verify" };
  }
  // A device that had lapsed when it signed speaks for nobody.
  if (!entryValidAt(listed, parseStrictTime(st.timestamp))) {
    return { kind: "unverifiable", reason: "the signer had lapsed when it signed" };
  }
  return { kind: "vanished", signedAt: st.timestamp };
}

/** The contact's roster this device holds verified, read through `tx` (no network, no write). */
export interface HeldRosters {
  heldRoster(
    userId: string,
    tx: Tx,
  ): Promise<{ roster_blob: string; account_sig: string; cosig: string | null } | null>;
}

export async function heldRosterOf(
  rosters: HeldRosters,
  userId: string,
  tx: Tx,
): Promise<SignedRoster | null> {
  const row = await rosters.heldRoster(userId, tx);
  return row ? parseRosterBlob(row.roster_blob, row.account_sig, row.cosig) : null;
}

/**
 * What a succession link carries as `proof`: the vanish statement as a
 * door's `ACCOUNT_VANISHED` proof states it, and the roster links that make it checkable on its
 * own. The proof's format is THIS flow's; the group chain only asks that the check holds.
 */
export function vanishProofBytes(statement: unknown, links: unknown[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ statement, links }));
}

export interface PeerVanishDeps extends RelationDeps {
  rosters: HeldRosters;
  vanishedMembers: VanishedMembersPort;
  /**
   * The contact's roster at `version`, reached from the held one through
   * `links` (`ACCOUNT_VANISHED`'s proof) and judged by C3's served-roster judge
   * — outside any transaction, as it stores what it accepts.
   */
  rosterAt(userId: string, links: unknown, version: number): Promise<SignedRoster | null>;
}

/** Erase everything of a vanished contact, inside `tx`. */
export async function erasePeerVanished(
  tx: Tx,
  deps: RelationDeps & Pick<PeerVanishDeps, "vanishedMembers">,
  peerUserId: string,
  signedAt: string,
  proof: Uint8Array,
): Promise<"erased" | "no-relation"> {
  // A private group it owned has no succession: the vanishing device
  // deleted it before it went, or the group runs on under its admins, and nobody deletes it
  // (only the owner deletes a group).
  void proof;
  const contact = await readContact(tx, peerUserId);
  if (contact && contact.state !== "closed") {
    await deps.records.put(
      "contact",
      peerUserId,
      { ...contact, state: "closed", state_at: nowOf(deps) },
      tx,
    );
    await eraseDm(tx, {
      selfUserId: deps.selfUserId,
      conversationId: contact.conversation_id,
      reason: "peer_vanished",
    });
    await endVerificationOf(tx, deps, peerUserId);
    await deps.doors.queueRevokeHandedTo(tx, contact);
  }
  // A rotation's revoke waiting behind a hand-over to them goes now: that
  // hand-over can never land, and the revoke names doors no longer on the record.
  await deps.doors.releaseDeferredRevoke(tx, peerUserId);
  // The rest of the account's traces (groups shared, sessions, rosters,
  // blocks), the tombstone first: the server tells a DM-only contact nothing
  // else (`vanishPeers` lost the DM peers).
  await purgeUserLocally(peerUserId, signedAt, tx, deps.selfUserId);
  // MUTATION: not recorded — the next door's ACCOUNT_VANISHED is unverifiable, retried for ever.
  await recordVanishVerified(tx, peerUserId, new Date(nowOf(deps)).toISOString());
  // Nothing queued to them can land: refused now, by name, with the erase.
  // MUTATION: not refused — each copy meets the door's ACCOUNT_VANISHED again on its backoff.
  const refused = await refuseJobsToVanished(tx, peerUserId);
  if (refused > 0) logger.info("peer_vanish.copies_refused", { count: refused });
  // The groups' heads still list them, and only a signed link changes a head: an admin device
  // queues the removal in each, in this transaction.
  // MUTATION: not queued — every device keeps a head that lists a dead account.
  await deps.vanishedMembers.queueVanishedRemovals(tx, peerUserId, "all");
  return contact && contact.state !== "closed" ? "erased" : "no-relation";
}

/**
 * A vanish verified through the groups' own pins alone (`judgeViaGroups`), inside `tx`: it holds
 * in those groups and nowhere else. No tombstone and no `vanish_verified_at`: the account
 * may still be a contact this device could not judge, and its DM is not erased on a group's word.
 * Recorded per group (`group_member_vanished`), the copies queued to it for those groups refused,
 * and its removal queued where this account is an admin.
 */
export async function eraseVanishedMember(
  tx: Tx,
  deps: Pick<PeerVanishDeps, "vanishedMembers" | "now">,
  userId: string,
  conversationIds: readonly string[],
): Promise<void> {
  // MUTATION: not recorded — the key hand-over keeps owing them in a head that still lists them.
  await recordGroupMemberVanished(tx, conversationIds, userId, new Date(nowOf(deps)).toISOString());
  const refused = await refuseJobsToVanished(tx, userId, { conversationIds });
  if (refused > 0) logger.info("peer_vanish.copies_refused", { count: refused, scope: "group" });
  // MUTATION: not queued — the groups that verified it keep it in their heads.
  await deps.vanishedMembers.queueVanishedRemovals(tx, userId, conversationIds);
}

/** The `account.vanishing` applier: verified under the roster held, then erased. */
export async function applyAccountVanishing(
  e: OpenedControlFields,
  tx: Tx,
  deps: RelationDeps & Pick<PeerVanishDeps, "rosters" | "vanishedMembers">,
  fields: unknown,
): Promise<
  | "erased"
  | "no-relation"
  | "already-applied"
  | "not-permitted"
  | "malformed"
  | "unverifiable"
  | "credential-unknown"
> {
  if (e.sender.userId === deps.selfUserId) return "not-permitted";
  // A second copy of a vanish this device already verified and erased: the roster it was judged
  // under went with the erase, and the record answers in its place.
  // MUTATION: judged again — "no verified roster is held for them", a warning for a settled fact.
  if (await isVanishVerified(tx, e.sender.userId)) return "already-applied";
  const st = statementOfDeposit(fields, e.senderCredential);
  if (st === "malformed" || st === "credential-unknown") return st;
  // The deposit's certificate proved which device sent it: only that device's
  // own statement is taken from it.
  if (st.device_id !== e.sender.deviceId) return "not-permitted";
  const held = await deps.rosters.heldRoster(e.sender.userId, tx);
  const verdict = judgeVanishStatement(
    e.sender.userId,
    st,
    held ? parseRosterBlob(held.roster_blob, held.account_sig, held.cosig) : null,
  );
  if (verdict.kind !== "vanished") {
    logger.warn("peer_vanish.unverifiable", { via: "deposit", reason: verdict.reason });
    return "unverifiable";
  }
  // The proof a succession carries is the statement just judged and the roster it was judged
  // under: a member who never heard of the vanish checks the link on its own.
  const proof = vanishProofBytes({ ...st, user_id: e.sender.userId }, [held]);
  return erasePeerVanished(tx, deps, e.sender.userId, verdict.signedAt, proof);
}

/** C1's `PeerVanished`: a door answered `ACCOUNT_VANISHED { proof }`. */
export function makePeerVanished(deps: PeerVanishDeps) {
  return {
    async vanished(input: {
      userId: string;
      proof: unknown;
    }): Promise<"vanished" | "unverifiable"> {
      // The account this device already erased under a vanish it verified: the door says what
      // the record holds, and nothing is judged again (the roster went with the erase).
      // MUTATION: judged again — unverifiable, and the copy that asked retried for ever.
      if (await deps.db.runInTransaction(tx => isVanishVerified(tx, input.userId))) {
        logger.info("peer_vanish.already_applied", { via: "door" });
        return "vanished";
      }
      const proof = input.proof as { statement?: unknown; links?: unknown } | null;
      const st = statementOfProof(input.userId, proof?.statement);
      if (!st) {
        logger.warn("peer_vanish.unverifiable", { via: "door", reason: "malformed proof" });
        return "unverifiable";
      }
      const head = await deps.rosterAt(input.userId, proof?.links ?? [], st.roster_version);
      if (!head) {
        // A contact's roster held, and the proof does not reach from it: that pin answers, and
        // no group's pin is asked in its place (a group head can name a key the contact's
        // roster never had).
        // MUTATION: the groups asked — a forged head's key judges a contact's vanish.
        if (await deps.db.runInTransaction(tx => deps.rosters.heldRoster(input.userId, tx))) {
          logger.warn("peer_vanish.unverifiable", {
            via: "door",
            anchor: "roster",
            reason: "the proof does not reach from the roster held",
          });
          return "unverifiable";
        }
        // No roster held for them (a co-member, not a contact): the groups' pins.
        // MUTATION: judged under the roster alone — a co-member's proof is unverifiable for ever.
        return groupVanished(deps, input.userId, st, proof?.links);
      }
      const verdict = judgeVanishStatement(input.userId, st, head);
      if (verdict.kind !== "vanished") {
        logger.warn("peer_vanish.unverifiable", {
          via: "door",
          anchor: "roster",
          reason: verdict.reason,
        });
        return "unverifiable";
      }
      logger.info("peer_vanish.verified", { via: "door", anchor: "roster" });
      const proofBytes = vanishProofBytes(proof?.statement, (proof?.links as unknown[]) ?? []);
      const outcome = await deps.db.runInTransaction(tx =>
        erasePeerVanished(tx, deps, input.userId, verdict.signedAt, proofBytes),
      );
      logger.info("peer_vanish.applied", { via: "door", outcome });
      return "vanished";
    },
  };
}

/**
 * The door's proof for an account this device holds no roster for, judged through the groups'
 * own pins; a verdict there acts in those groups alone. A claim the groups cannot judge
 * any more (the admins removed it) is answered by the record of the verdict, as a verified
 * vanish is by `vanish_verified_at`.
 */
async function groupVanished(
  deps: PeerVanishDeps,
  userId: string,
  st: VanishStatement,
  links: unknown,
): Promise<"vanished" | "unverifiable"> {
  const outcome = await deps.db.runInTransaction(async tx => {
    const verdict = await deps.vanishedMembers.judgeViaGroups(tx, userId, st, links ?? []);
    if (verdict.kind === "vanished") {
      await eraseVanishedMember(tx, deps, userId, verdict.conversationIds);
      return { kind: "verified" as const, groups: verdict.conversationIds.length };
    }
    // MUTATION: not asked — after the removal a later copy's door claim is unverifiable for ever.
    if ((await groupsWhereVanished(tx, userId)).length > 0) return { kind: "recorded" as const };
    return verdict;
  });
  if (outcome.kind === "verified") {
    logger.info("peer_vanish.verified", { via: "door", anchor: "group", groups: outcome.groups });
    return "vanished";
  }
  if (outcome.kind === "recorded") {
    logger.info("peer_vanish.already_applied", { via: "door", scope: "group" });
    return "vanished";
  }
  logger.warn("peer_vanish.unverifiable", { via: "door", anchor: "group", reason: outcome.reason });
  return "unverifiable";
}
