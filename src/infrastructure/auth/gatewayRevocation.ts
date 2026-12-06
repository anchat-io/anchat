/**
 * Is the gateway's "this device was revoked" true? Asked before this phone
 * erases itself on that word.
 *
 * It used to erase on the gateway's word alone:
 * a refresh, a logout or a sign-in answered 403 `DEVICE_REVOKED` and the
 * account went from the phone. A gateway that is wrong, or hostile, could make
 * a healthy phone erase itself that way. Orama now attaches the revocation to
 * every such refusal — who revoked the device, the revoker's signature when it
 * was a device, and what the revoker attached for the application — and says
 * how to check it (`verifyDeviceRevocation`):
 *
 *   proven     this install itself revoked its own gateway device (a Forget),
 *              signed with its own key: act — unless it revoked it RETIRING a
 *              key no identity of its own may take (`retired_here`), which is
 *              the end of a discarded key, not a removal.
 *   unproven   nothing this install trusts signed it. The installs of one
 *              account do not know each other's Orama device ids, so a removal
 *              by another AnChat device is always this, and it is what the
 *              ACCOUNT's own statement is for (`revocationEvidence.ts`): signed
 *              by the account key the seed derives, naming this install's
 *              gateway device id. It needs the seed and the hardware key and no
 *              database, which is how a phone reinstalled or signed out when it
 *              was removed can read it. Act when it holds.
 *   invalid    the refusal claims a proof that does not hold. The gateway is
 *              misbehaving: never erase, and say so loudly.
 *
 * Three facts, three answers, never one: a statement that holds (erase); a
 * statement that was attached and does NOT hold, which is the gateway's fault
 * and is said as such (`gatewayMisbehaving`); and no statement at all, which is
 * an operator's or a function's revoke, or an older one, and claims nothing.
 *
 * And two facts that need no signature, because this phone's own record already
 * has them: a standing it recorded from a verified roster that says it was
 * removed (`removed`, `vanished`, `displaced`, `lapsed`), and a device that was
 * never a device — still on the way in by a join (one waiting, one DENIED) or a
 * recovery — which holds only the seed it was signed in with, so a refusal
 * costs it nothing the person cannot redo with their words. Anything else is
 * NOT erased: withheld, said by its reason, and left to the roster review that
 * is the fact (`DeviceRevocationWatch`).
 *
 * WHAT THE STATEMENT CAN PROVE. It is signed by `I_acct`, which the
 * seed derives: every device of the account, and anyone who ever held the seed,
 * can sign one naming any of the account's installs. So it is never weighed
 * against this phone's own roster — a phone its verified roster lists as
 * standing (`member`, `inactive`) withholds (`contradicts_roster`, error
 * level) — and it never erases the phone that MADE the seed (the genesis path,
 * `seed_made_here`). What is left is the one case it exists for: a phone with
 * no roster recorded for the account (removed while signed out with its data
 * gone, reinstalled), which has nothing else to know it by.
 *
 * Pure but for its dependencies, which are the phone's own records.
 */

import {
  deviceRevocationOf,
  verifyDeviceRevocation,
  type DeviceRevocation,
  type RevocationSignatureVerifier,
} from "@orama-network/orama";

import type { ThisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import {
  verifyRemovalEvidence,
  type EvidenceVerdict,
} from "@/infrastructure/auth/revocationEvidence";

/** Why a revocation is acted on. */
type EraseBasis =
  /** This install revoked its own gateway device, with its own key. */
  | "device_proof"
  /** The account's key signed a statement naming this install's gateway device. */
  | "account_statement"
  /** This phone's own verified roster already says it was removed. */
  | "roster"
  /** This phone never became a device (a join, a recovery): it holds nothing to protect. */
  | "not_a_member";

/** Why a revocation is not acted on. Three facts, never one. */
type WithholdKind =
  /** The refusal, or the statement attached to it, claims what does not hold. */
  | "claim_does_not_hold"
  /** Nothing from the account backs the revocation (an operator's or a function's revoke, or an older one). */
  | "no_statement"
  /** The phone could not tell: no device key, no seed, or a check that failed. */
  | "cannot_check"
  /**
   * This install revoked the device itself, retiring a key no identity of its
   * own may take (`sessionKeyGate.ts`): the end of a key it
   * was discarding, never a removal of the install.
   */
  | "retired_here"
  /**
   * The account's statement holds, and this phone's own verified roster lists
   * it as a device that stands. Every device and every seed holder
   * can sign the statement; the roster is this phone's own knowledge, so the
   * statement is withheld and said at error level, and the roster review is
   * what settles it.
   */
  | "contradicts_roster"
  /**
   * The phone is on the genesis path: it made the account's seed and may hold
   * the only copy of it. Nothing short of its own roster erases it.
   */
  | "seed_made_here";

export type RevocationJudgment =
  | {
      act: "erase";
      basis: Exclude<EraseBasis, "not_a_member">;
      /** For `account_statement`: what the phone compared the statement with (a null is not compared). */
      checked?: { userId: boolean; deviceId: boolean };
    }
  | {
      act: "erase";
      basis: "not_a_member";
      /**
       * Which way in the phone was on: a recovery the account stopped (`recovery.cancel`
       * denies its session) is said on the recovery's own screen; a denied join is erased. Neither
       * was ever a device, so neither is told "someone else has your recovery phrase".
       */
      path: "join" | "recovery";
    }
  | {
      act: "withhold";
      kind: WithholdKind;
      reason: string;
      /** The refusal claims a proof that does not hold: the gateway is not to be believed. */
      gatewayMisbehaving: boolean;
    };

export interface RevocationJudgeDeps {
  /** The namespace this install signs in to: the revoker's proof must be for it. */
  namespace: string;
  /** The gateway's id of this install's device (the thumbprint of its hardware key), or null without a key. */
  sessionDeviceId: () => Promise<string | null>;
  /**
   * `I_acct` derived from the seed this phone is signing in with, or null when
   * it holds no seed for the account. It needs no database.
   */
  accountPublicKey: () => Promise<Uint8Array | null>;
  /**
   * The account's user id when the phone knows it without a database (the
   * signed-in store, the device registry), else null. Not compared when null.
   */
  userId: () => Promise<string | null>;
  /**
   * This install's AnChat device id — the one its key record says took the
   * session's key, else the account's database's (open, or read closed) — or
   * null when the phone holds neither. Not compared when null: it is how a
   * phone with a record also catches a statement that names another of the
   * account's devices.
   */
  deviceId: () => Promise<string | null>;
  /**
   * This phone's recorded standing in the account, from its database whether
   * open or not; null ONLY when the phone holds no database for the account.
   * A read that fails throws: it is never "no roster".
   */
  standing: () => Promise<ThisDeviceStanding | null>;
  /**
   * Whether this install itself is retiring, or retired, the gateway key `did`
   * (its retirement record names it): a revoke it signed with that key is then
   * its own retirement, not a Forget.
   */
  retiredHere: (did: string) => Promise<boolean>;
  /** The platform has no `crypto.subtle` (React Native): the verifier it brings. */
  verifySignature: RevocationSignatureVerifier;
}

const REMOVED_BY_ROSTER = new Set(["removed", "vanished", "displaced", "lapsed"]);
/** Listed by this phone's own verified roster: a member, or one lapsed in time and not yet pruned. */
const STANDING_ON_ROSTER = new Set(["member", "inactive"]);

export async function judgeGatewayRevocation(
  err: unknown,
  deps: RevocationJudgeDeps,
): Promise<RevocationJudgment> {
  const revocation: DeviceRevocation | undefined = deviceRevocationOf(err);
  const did = await deps.sessionDeviceId();
  if (!did) {
    return {
      act: "withhold",
      kind: "cannot_check",
      reason: "this install holds no device key to check the revocation names it",
      gatewayMisbehaving: false,
    };
  }
  const verdict = await verifyDeviceRevocation(revocation, {
    deviceId: did,
    namespace: deps.namespace,
    // The installs of one account do not know each other's Orama ids; the
    // account's own statement stands in for that (below).
    trustedDeviceIds: [],
    verifySignature: deps.verifySignature,
  });
  if (verdict.status === "invalid") {
    return {
      act: "withhold",
      kind: "claim_does_not_hold",
      reason: verdict.reason,
      gatewayMisbehaving: true,
    };
  }
  if (verdict.status === "proven") {
    // Revoked by this install's own key. A key the session-key gate retired is
    // revoked exactly so, before it is deleted — and a refusal can reach the
    // phone in between (a socket the revoke cut, a refresh already under way).
    // That is the end of a key no identity of this install holds, not a
    // removal: nothing is erased. A device the account
    // removed is revoked by ANOTHER device, so it is never `proven` here.
    if (verdict.selfRevoked && (await deps.retiredHere(did))) {
      return {
        act: "withhold",
        kind: "retired_here",
        reason: "this install revoked the key itself, retiring it",
        gatewayMisbehaving: false,
      };
    }
    return { act: "erase", basis: "device_proof" };
  }

  // Unproven by a signature this install trusts. What the phone's own verified
  // roster says comes first: it is its own knowledge, and nothing the gateway
  // serves can contradict it.
  const standing = await deps.standing();
  if (standing && REMOVED_BY_ROSTER.has(standing.kind)) return { act: "erase", basis: "roster" };

  // Then the account's statement. One that was attached and does not hold is
  // the gateway's fault however the phone stands: never erased, said at error
  // level.
  const accountPublicKey = await deps.accountPublicKey();
  let statement: EvidenceVerdict | null = null;
  if (accountPublicKey) {
    statement = verifyRemovalEvidence(verdict.evidence, {
      namespace: deps.namespace,
      gatewayDeviceId: did,
      accountPublicKey,
      userId: await deps.userId(),
      deviceId: await deps.deviceId(),
    });
    if (!statement.ok && statement.kind === "invalid") {
      return {
        act: "withhold",
        kind: "claim_does_not_hold",
        reason: statement.reason,
        gatewayMisbehaving: true,
      };
    }
  }
  const unproven = (why: string) =>
    `unproven (${verdict.reason}, revoked by ${verdict.revokedBy}): ${why}`;
  const noStatement = (): RevocationJudgment => ({
    act: "withhold",
    kind: accountPublicKey ? "no_statement" : "cannot_check",
    reason: unproven(
      statement && !statement.ok
        ? statement.reason
        : "no seed on this phone to derive the account's key from",
    ),
    gatewayMisbehaving: false,
  });

  // A PHONE ITS OWN ROSTER LISTS AS STANDING NEVER ERASES ON A STATEMENT.
  // The statement is signed by I_acct, which every device of the
  // account and anyone holding the seed derives: a device the account removed,
  // or a phisher it approved and then removed, can sign one for any phone of
  // the account, and needs only a gateway that revokes the phone's `did` to
  // deliver it. Against this phone's own record — a roster it verified, link by
  // link, from genesis — the statement is a seed holder's word. A real removal
  // reaches this phone's roster too, and the review that walks to it (the
  // chain, which a statement cannot replace) is what erases it then.
  if (standing && STANDING_ON_ROSTER.has(standing.kind)) {
    if (statement?.ok) {
      return {
        act: "withhold",
        kind: "contradicts_roster",
        reason:
          `the account's statement names this device (${statement.statement.deviceId}, ` +
          `v${statement.statement.rosterVersion}), and its own verified roster lists it as one ` +
          `that stands (${standing.kind})`,
        gatewayMisbehaving: false,
      };
    }
    return noStatement();
  }

  // A phone that never became a device holds only the seed it was signed in
  // with — a join waiting, a denied request, a recovery: the person typed the
  // seed in, so it is written down. NOT the genesis path: that phone MADE the
  // account's seed, and until its first roster lands it may be the only copy
  // there is. A revocation on the gateway's word, or on a
  // statement any seed holder could sign, never destroys it.
  if (standing?.kind === "admission") {
    if (standing.admission.path === "genesis") {
      return {
        act: "withhold",
        kind: "seed_made_here",
        reason: unproven(
          "this phone is creating the account and may hold the only copy of its seed",
        ),
        gatewayMisbehaving: false,
      };
    }
    return { act: "erase", basis: "not_a_member", path: standing.admission.path };
  }

  // No roster recorded here at all (no database for the account on this
  // phone, or nothing recorded in it yet): the account's statement is the one
  // proof left, and the only use it has.
  if (statement?.ok) {
    return { act: "erase", basis: "account_statement", checked: statement.checked };
  }
  return noStatement();
}
