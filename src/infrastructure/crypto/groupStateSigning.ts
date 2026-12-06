/**
 * Extend a group's state chain as this device's account: load the
 * signer (account key, seed) for one action, extend, drop it.
 *
 * FAILING TO SIGN IS NOT FAILING TO ACT. A membership change lands on its own;
 * signing it needs the account identity and a network read that may not be
 * available. So every way this cannot sign comes back as null — and is LOGGED,
 * never silent — except ONE: a device that is LOCKED. The account identity's
 * secret is sealed under the history key (`accountIdentityStore.ts`), so a locked device cannot sign now and will once
 * unlocked: that throws `AccountIdentityLockedError` (a `HistoryLockedError`),
 * which the outbox holds as a wait (`HISTORY_LOCKED`), never "unsigned".
 * an unsigned change is the difference between a member the group attested and
 * one only the server claims, and that gap has to be findable in a log rather
 * than inferred from a screen. The one thing that must never happen is the
 * reverse: attesting a membership this device did not verify.
 */

import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import {
  AccountIdentityLockedError,
  loadAccountIdentity,
} from "@/data/crypto/v2/accountIdentityStore";
import { RpcError } from "@/infrastructure/sync/types";
import { changeOfLink, stillAgreed } from "@/core/use-cases/groupState/lostLinkChange";
import { parseGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { isPresent, refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { REBASE_GENERATION_KEY } from "@/core/use-cases/groupState/appendGroupStateLink";
import {
  extendGroupState,
  type ExtendGroupStateDeps,
  type ExtendGroupStateInput,
  type ExtendResult,
  type ExtendTiming,
} from "@/core/use-cases/groupState/extendGroupState";
import type { RoleChange } from "@/core/use-cases/groupState/roleChangeSigning";
import {
  recordOwnAdmissionLink,
  type OwnAdmissionLinkRecord,
  type RecordOwnAdmissionLinkDeps,
} from "@/core/use-cases/groupState/recordOwnAdmissionLink";

/** What extending needs, apart from the signer this module loads. */
type GroupStateSigningDeps = Omit<ExtendGroupStateDeps, "accountIdentity">;

/** The signed link of a departure, as `participant.remove` / `conversation.transfer-owner` carry it. */
type DepartureLink = Extract<ExtendResult, { kind: "built" }>["link"];

/**
 * Extend the chain as this account, or null — logged — when this device cannot
 * sign (no account, no identity, a chain it cannot verify). Throws what extending
 * throws (a failed read of the chain); the callers report it. Throws
 * `AccountIdentityLockedError` while the device is locked: reached from a removal an
 * admin taps (unlocked by definition; a removal this could not sign is paid by the
 * members who stay, drainGroupDepartures) and from the outbox's departure and rebase
 * signing, which hold the row until the unlock.
 */
export async function extendAsThisAccount(
  conversationId: string,
  change: { add?: readonly string[]; remove?: readonly string[] },
  deliver: "publish" | "return",
  deps: GroupStateSigningDeps,
  options: Pick<ExtendGroupStateInput, "publish" | "removeOnlyGone"> = {},
): Promise<ExtendResult | null> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) {
    // Everything below this point IS a failure, and it used to return in total
    // silence — no recorded, no unattested, no failed. A removal that produced
    // no line at all was indistinguishable from a removal whose line was lost,
    // and it cost a session of guessing at a chain that had silently stopped
    // being extended.
    logger.warn("groupState.membership_unattested", {
      conversationId,
      reason: "no-signed-in-account",
    });
    return null;
  }
  const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
  // Opened under the history key for this one extension and zeroed after it; locked, `AccountIdentityLockedError` goes up by name.
  const accountIdentity = selfAccountPublicKey ? await loadAccountIdentity(rootId) : null;
  if (!selfAccountPublicKey || !accountIdentity) {
    // This device cannot sign: no account identity kept, or a teardown mid-action.
    logger.warn("groupState.membership_unattested", {
      conversationId,
      reason: selfAccountPublicKey ? "identity-unavailable" : "no-account-identity",
    });
    return null;
  }

  let result: ExtendResult;
  try {
    result = await extendGroupState(
      {
        conversationId,
        selfUserId: userId,
        selfAccountPublicKey,
        add: change.add,
        remove: change.remove,
        deliver,
        ...options,
        nowIso: new Date().toISOString(),
      },
      { ...deps, accountIdentity },
    );
  } finally {
    accountIdentity.secretKey.fill(0);
  }
  if (result.kind === "unverifiable") {
    // Louder than the others on purpose: the change happened and nothing
    // attested it, so this member now differs from what the group's record says.
    logger.warn("groupState.membership_unattested", {
      conversationId,
      reason: result.reason,
    });
    return null;
  }
  return result;
}

/**
 * What signing a departure came to. Three facts, never one `null`:
 *
 *   - `signed`: the link, for the departure to carry.
 *   - `unsigned`: this device CANNOT sign it — no seed, no chain, a chain it
 *     cannot verify, or this account is no longer in the head. Final for this
 *     attempt: the departure goes unsigned, and a later re-add (or a remaining
 *     member, drainGroupDepartures) still moves the head.
 *   - `unreachable`: the head could not be read THIS time (a timeout, a cold
 *     function, an open circuit). Not a reason to give the signature up: the
 *     send is retried, as the departure itself would be.
 */
export type DepartureSignature =
  | { kind: "signed"; link: DepartureLink }
  | { kind: "unsigned"; reason: string }
  | { kind: "unreachable"; error: RpcError };

/**
 * Sign this account's departure from a group, on the head the server holds NOW,
 * for the departure op to carry. The outbox calls this as it sends the op — not
 * the leave action, which writes locally and returns at once — so the signature
 * is made online, on the current head, and made again if another link took the
 * position first (OutboxFlusher).
 */
export async function signDepartureAsThisAccount(
  conversationId: string,
  deps: GroupStateSigningDeps,
): Promise<DepartureSignature> {
  const { userId } = authStore.getState();
  if (!userId) {
    logger.warn("groupState.membership_unattested", {
      conversationId,
      reason: "no-signed-in-account",
    });
    return { kind: "unsigned", reason: "no-signed-in-account" };
  }
  let result: ExtendResult | null;
  try {
    result = await extendAsThisAccount(conversationId, { remove: [userId] }, "return", deps);
  } catch (err) {
    // Locked: not "unsigned". The departure waits for the unlock and is signed then.
    if (err instanceof AccountIdentityLockedError) throw err;
    if (err instanceof RpcError && err.retryable) {
      logger.info("groupState.departure_sign_deferred", { conversationId, code: err.code });
      return { kind: "unreachable", error: err };
    }
    logger.warn("groupState.membership_record_failed", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      kind: "unsigned",
      reason: err instanceof RpcError ? `refused: ${err.code}` : "sign-failed",
    };
  }
  // extendAsThisAccount logged why it could not sign.
  if (!result) return { kind: "unsigned", reason: "cannot-sign" };
  logger.info("groupState.departure_signed", { conversationId, result: result.kind });
  return result.kind === "built"
    ? { kind: "signed", link: result.link }
    : { kind: "unsigned", reason: result.kind };
}

/**
 * What signing an admission came to (admissionSigning). Five facts, never one
 * `null`:
 *
 *   - `signed`: the link, for the admission to carry.
 *   - `unlinked`: the group has no chain at all — nothing to extend, and the
 *     admission goes as it is. Not a failure: a group that never started
 *     recording has nothing to attest against.
 *   - `already-recorded`: everyone the admission admits is a current member
 *     already, on the head's own read (another admin's approval landed first,
 *     or this one did). Nothing to sign and nothing to send: the admission is
 *     done, and nobody is told it failed.
 *   - `retry`: not possible YET — the head could not be read this time, the
 *     seed is not readable at this moment, the chain the group just created has
 *     not reached the server. Retried with the op's backoff.
 *   - `cannot`: never will be on this device — a chain it cannot verify, a
 *     member whose identity does not exist, a refusal. The admission fails,
 *     visibly, rather than admitting someone the chain does not name.
 */
export type AdmissionSignature =
  /** `timing`: where the signing's time went; absent where unmeasured. */
  | { kind: "signed"; link: DepartureLink; timing?: ExtendTiming }
  | { kind: "unlinked"; reason: "no-chain" }
  | { kind: "already-recorded" }
  | { kind: "retry"; reason: string; error?: RpcError }
  | { kind: "cannot"; reason: string };

/**
 * Sign this account's admission of `add` to a group, on the head the server
 * holds NOW, for the admission op to carry. The outbox calls this as it sends
 * the op (OutboxFlusher), so the link is built online, on the current head, and
 * built again if another link took the position first.
 */
export async function signAdmissionAsThisAccount(
  conversationId: string,
  add: readonly string[],
  deps: GroupStateSigningDeps,
): Promise<AdmissionSignature> {
  // An admission of nobody admits nothing: never read as one already recorded.
  if (add.length === 0) return { kind: "cannot", reason: "empty-admission" };
  // Only whom the admission's commit admits: never a current member, read on
  // the head's own fetch.
  return signCarriedAsThisAccount(
    conversationId,
    { add, addOnlyAdmitted: true },
    "admission",
    deps,
  );
}

/**
 * Sign this account's role change on the head the server holds NOW, for
 * `participant.promote`, `participant.demote` or `conversation.transfer-owner`
 * to carry — the same five facts as an admission's, and like one never sent
 * unsigned: the role in the chain and the role in the rows move together.
 */
export async function signRoleChangeAsThisAccount(
  conversationId: string,
  change: RoleChange,
  deps: GroupStateSigningDeps,
): Promise<AdmissionSignature> {
  return signCarriedAsThisAccount(
    conversationId,
    change.kind === "set-role"
      ? { setRole: { userId: change.userId, role: change.role } }
      : { handOverTo: change.to },
    "role",
    deps,
  );
}

/**
 * The signing every carried link shares: the account's identity opened for one
 * extension on the head the server holds now, and what came of it as one of the
 * five facts. `what` decides the two that differ: a group with no chain lets an
 * admission go as it is, and never a role change (the server requires its link);
 * nothing to sign means an admission's members are in already, and a role
 * change's role is the chain's already.
 */
async function signCarriedAsThisAccount(
  conversationId: string,
  change: Pick<ExtendGroupStateInput, "add" | "addOnlyAdmitted" | "setRole" | "handOverTo">,
  what: "admission" | "role",
  deps: GroupStateSigningDeps,
): Promise<AdmissionSignature> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) return { kind: "retry", reason: "no-signed-in-account" };
  const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
  if (!selfAccountPublicKey) return { kind: "retry", reason: "no-account-identity" };
  // Locked: `AccountIdentityLockedError` goes up as it is, and the outbox holds the
  // row `HISTORY_LOCKED` until the unlock (never an attempt, never "retry").
  const accountIdentity = await loadAccountIdentity(rootId);
  if (!accountIdentity) return { kind: "retry", reason: "identity-unavailable" };

  let result: ExtendResult;
  const timing: ExtendTiming = { head_fetch_ms: 0, peer_trust_ms: null, peer_trust_fetches: 0 };
  try {
    result = await extendGroupState(
      {
        conversationId,
        selfUserId: userId,
        selfAccountPublicKey,
        timing,
        ...change,
        deliver: "return",
        nowIso: new Date().toISOString(),
      },
      { ...deps, accountIdentity },
    );
  } catch (err) {
    if (err instanceof RpcError && err.retryable) {
      return { kind: "retry", reason: `unreachable: ${err.code}`, error: err };
    }
    return {
      kind: "cannot",
      reason:
        err instanceof RpcError
          ? `refused: ${err.code}`
          : err instanceof Error
            ? err.message
            : String(err),
    };
  } finally {
    accountIdentity.secretKey.fill(0);
  }
  switch (result.kind) {
    case "built":
      return { kind: "signed", link: result.link, timing };
    case "no-chain":
      return what === "admission"
        ? { kind: "unlinked", reason: "no-chain" }
        : { kind: "cannot", reason: "no-chain" };
    case "unverifiable":
      // The group's genesis rides in its creation, which may not have reached
      // the server yet: a chain this device holds that the server does not.
      // A role the chain holds already, judged against a membership the server
      // did not serve this time, is asked again rather than given up.
      return result.reason === "served-chain-empty" ||
        (what === "role" && result.reason === "membership-unknown")
        ? { kind: "retry", reason: result.reason }
        : { kind: "cannot", reason: result.reason };
    case "unchanged":
      // An admission with someone to admit and nothing to add: every one of them
      // is a current member already. A role change with nothing to move: the
      // chain holds that role already.
      return { kind: "already-recorded" };
    case "not-allowed":
      // This account's role in the head does not allow the change: never will
      // on this head, and the server's row says otherwise — said, not retried.
      return { kind: "cannot", reason: result.reason };
    case "extended":
      // The publish mode, not asked for: a caller's mistake, and says so.
      return { kind: "cannot", reason: `unexpected: ${result.kind}` };
  }
}

/**
 * Keep the link an acknowledged admission of this account carried as the head of
 * the local chain (`recordOwnAdmissionLink`), so the key hand-over
 * that follows finds the newcomer in it without reading the chain again.
 */
export async function recordOwnAdmissionLinkAsThisAccount(
  conversationId: string,
  link: unknown,
  ack: unknown,
  deps: RecordOwnAdmissionLinkDeps,
): Promise<OwnAdmissionLinkRecord> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) return { kind: "skipped", reason: "no-account" };
  const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
  if (!selfAccountPublicKey) return { kind: "skipped", reason: "no-account" };
  return recordOwnAdmissionLink(
    { conversationId, link, ack, selfUserId: userId, selfAccountPublicKey },
    deps,
  );
}

/** How many times one change is signed again before it is given up (logged). */
export const MAX_REBASE_GENERATIONS = 3;

/** What re-signing a chain link that lost its position came to. */
export type RebaseOutcome =
  | { kind: "rebased"; seq: number }
  /** Nothing to carry: a same-membership link, or the change is already in the head. */
  | { kind: "nothing"; reason: string }
  | { kind: "unreachable"; error: RpcError }
  /**
   * The device is locked: the account identity opens only unlocked.
   * Not "cannot": the change is signable at the unlock, and its row should wait for it.
   */
  | { kind: "locked" }
  | { kind: "cannot"; reason: string };

/**
 * A membership change this device signed lost its position to another member's
 * link (two authors at once: two admins, or an admin and a member closing a
 * departure — drainGroupDepartures). The server refuses it for good, and the
 * change is lost: a member admitted but not in the chain, handed no key. So the
 * change is signed again on the head that won.
 *
 * WHAT THE LOST LINK MEANT is its members against the state it extended — found
 * by hash in this device's chain — not a record kept beside it. And it is
 * carried only as far as the server still agrees: an add for someone who is no
 * longer a participant, or a removal of someone who is one again, is dropped,
 * so a stale change never undoes a later one.
 *
 * A same-membership link (a re-key after a device revocation) carries nothing
 * here: its own drain proposes it again (drainGroupRekeys).
 */
export async function rebaseLostLinkAsThisAccount(
  wire: Record<string, unknown>,
  deps: GroupStateSigningDeps,
): Promise<RebaseOutcome> {
  const conversationId = typeof wire.conversation_id === "string" ? wire.conversation_id : "";
  if (
    !conversationId ||
    typeof wire.link_blob !== "string" ||
    typeof wire.author_sig !== "string"
  ) {
    return { kind: "cannot", reason: "malformed" };
  }
  // Each loss means another member's link landed — the chain moved — so this
  // ends on its own; the limit keeps a member who keeps taking the position
  // from making this device sign without end.
  const generation =
    typeof wire[REBASE_GENERATION_KEY] === "number" ? (wire[REBASE_GENERATION_KEY] as number) : 0;
  if (generation >= MAX_REBASE_GENERATIONS) return { kind: "nothing", reason: "rebase-limit" };
  try {
    const lost = parseGroupStateLinkBlob(wire.link_blob, wire.author_sig);
    const chain = (await deps.groupState.findChain(conversationId)).map(r =>
      parseGroupStateLinkBlob(r.link_blob, r.author_sig),
    );
    const change = changeOfLink(lost, chain);
    if (!change) return { kind: "cannot", reason: "base-unknown" };
    if (change.add.length === 0 && change.remove.length === 0) {
      return { kind: "nothing", reason: "same-membership" };
    }

    const { userId, rootId } = authStore.getState();
    const selfAccountPublicKey = rootId ? await getSelfAccountPublicKey(rootId) : null;
    if (!userId || !selfAccountPublicKey) return { kind: "cannot", reason: "no-account-identity" };
    const { verdict, servedMembers } = await refreshGroupState(
      { conversationId, selfUserId: userId, selfAccountPublicKey },
      deps,
    );
    if (!servedMembers) return { kind: "cannot", reason: "membership-unknown" };
    const agreed = stillAgreed(change, new Set(servedMembers.filter(isPresent).map(m => m.userId)));
    // An add the winning link already made is done: re-adding a listed member
    // would move the head for nothing.
    const head = new Set(verdict.kind === "verified" ? verdict.members.map(m => m.userId) : []);
    const add = agreed.add.filter(id => !head.has(id));
    const remove = agreed.remove;
    if (add.length === 0 && remove.length === 0) {
      return { kind: "nothing", reason: "superseded" };
    }
    // A link makes one change; a lost link that read as both was not one this
    // build signs, and is not carried.
    if (add.length > 0 && remove.length > 0) return { kind: "cannot", reason: "mixed-change" };

    const result = await extendAsThisAccount(conversationId, { add, remove }, "publish", deps, {
      publish: { rebaseGeneration: generation + 1 },
    });
    if (!result) return { kind: "cannot", reason: "cannot-sign" };
    if (result.kind === "extended") return { kind: "rebased", seq: result.seq };
    return { kind: "nothing", reason: result.kind };
  } catch (err) {
    if (err instanceof AccountIdentityLockedError) return { kind: "locked" };
    if (err instanceof RpcError && err.retryable) return { kind: "unreachable", error: err };
    return {
      kind: "cannot",
      reason: err instanceof RpcError ? `refused: ${err.code}` : "rebase-failed",
    };
  }
}
