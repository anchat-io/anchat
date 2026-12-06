/**
 * What a SUSPENDED account may still send, as this device
 * holds it.
 *
 * The server decides it: the router refuses every op whose function is not on
 * `oh.OpOpenToSuspended` (serverless/oramahost/suspension.go) with
 * `ACCOUNT_SUSPENDED`. This file is the client's mirror of that list, held equal
 * to it by tests/specs/account-suspension.test.ts, so the outbox can HOLD a
 * gated write while the local suspension row holds (`HELD_BY_SUSPENSION`)
 * instead of sending it to be refused. Ops are compared by the FUNCTION they
 * reach (the router's mapping: dots become hyphens), as the server compares
 * them, so `receipt.cursor.update` and `receipt-cursor.update` are one op.
 *
 * Three kinds of outbox row:
 *   - open: its function is on the list; never held;
 *   - judged by its payload: `participant.remove` is open when it removes this
 *     account itself (leaving), gated when it removes someone else;
 *   - not the router's: the delivery plane (`dm.*`, `grp.*`, a private group's
 *     log) and the upload jobs carry no account, so no suspension reaches them
 *     (`NOT_ROUTER_OPS`, each with its reason). Never held;
 *   - a first contact (`HELD_FIRST_CONTACT_OPS`): the delivery plane's too, so the
 *     server cannot refuse it, but it reaches someone new, which a suspension
 *     stops. The server refuses to ISSUE intro tokens to a suspended account
 *     (intro-issue), and the tokens a device already holds are blind: nothing can
 *     revoke them. So the device holds the request itself (a
 *     suspended phone sent new requests until its stock ran dry).
 * Everything else is gated: held while the suspension holds.
 *
 * The stock of blind tokens is KEPT at a suspension, not dropped: holding the
 * requests already stops this device spending it, dropping it would stop
 * nothing a modified client could not keep, and the account would lose tokens
 * it holds (a suspension takes nothing away) and draw its day's budget again
 * after the lift. The tokens lapse with their month's key in any case.
 */

/** The functions open to a suspended account: the mirror of `oh.OpOpenToSuspended`. */
export const SUSPENSION_OPEN_FUNCTIONS: readonly string[] = [
  // Session, devices, recovery.
  "device-bind",
  "device-register",
  "device-rename",
  "device-approve",
  "device-deny",
  "device-revoke",
  "device-session-ended",
  "device-sessions-owed",
  "device-join-challenge",
  "device-join-list",
  "device-join-request",
  "device-join-reveal",
  "device-join-status",
  "roster-publish",
  "roster-fetch",
  "roster-chain",
  "recovery-start",
  "recovery-status",
  "recovery-cancel",
  "recovery-complete",
  "recovery-unlock",
  "recovery-unlock-ack",
  "recovery-vault-put",
  "recovery-vault-confirm",
  "recovery-vault-status",
  "keyring-publish",
  "keyring-fetch",
  "profile-escrow-fetch",
  "prekeys-publish",
  "prekeys-count",
  "prekeys-fetch",
  "mailbox-register",
  "mailbox-push-topic",
  "tier-cert-issue",
  "log-issue",
  "group-index-put",
  // Receiving.
  "mailbox-pull",
  "mailbox-ack",
  "device-mail-fetch",
  "device-mail-ack",
  "device-mail-send",
  "archivekey-ack-shares",
  "archivekey-fetch-shares",
  "archivekey-want",
  "archivekey-links",
  "archivekey-wants",
  "archivekey-wants-pending",
  "attachment-reserve",
  "attachment-claim",
  "attachment-release",
  "attachment-fetch-caps",
  // Reads.
  "sync-deltas",
  "messages-history",
  "conversation-membership-snapshot",
  "conversation-participants-snapshot",
  "conversation-sync-summary",
  "group-state-fetch",
  "profile-fetch",
  "user-tiers",
  "storage-usage",
  "fx-rate",
  "discovery-find-by-slug",
  "discovery-search-groups",
  "account-records-list",
  "blocks-reconcile",
  // Its own state and defence.
  "user-settings-update",
  "account-record-put",
  "account-record-delete",
  "block-group",
  "block-group-remove",
  "door-presence-flags",
  "door-ring-flags",
  "door-revoke",
  "mailbox-rings-off",
  "receipt-cursor-update",
  "participant-seen-cursor",
  "conversation-privacy-exception-set",
  "storage-clear-attachments",
  "nft-reconcile",
  // Wallet and money already paid.
  "rpc-solana",
  "rpc-evm",
  "store-claim",
  "store-refresh",
  "subscription-crypto-confirm",
  // Leaving, removing what it owns.
  "conversation-delete",
  "message-delete",
  "message-delete-bulk",
  "join-request-reject",
  "space-leave",
  "space-end",
  "account-vanish",
  "account-vanish-status",
  // Calls to existing contacts, presence, reporting.
  "call-cap-mint",
  "presence-set",
  "report-create",
];

/** The functions judged by what they carry: the mirror of `oh.OpJudgedByPayloadWhenSuspended`. */
export const SUSPENSION_PAYLOAD_FUNCTIONS: readonly string[] = [
  "door-mint",
  "participant-remove",
  "intro-issue",
];

/**
 * The outbox ops that never reach the account's router, and why: no suspension
 * can be read on them, so the outbox never holds them for one.
 */
export const NOT_ROUTER_OPS: Readonly<Record<string, string>> = {
  "dm.send": "the delivery plane: a deposit through a contact's door, which carries no account",
  "dm.edit": "the delivery plane",
  "dm.delete": "the delivery plane",
  "dm.pin": "the delivery plane",
  "dm.react": "the delivery plane",
  "dm.receipt": "the delivery plane",
  "dm.accept": "the delivery plane",
  "dm.close": "the delivery plane",
  "dm.control": "the delivery plane",
  "grp.send": "a private group: deposits to its members, no account (review item 2)",
  "grp.edit": "a private group",
  "grp.delete": "a private group",
  "grp.pin": "a private group",
  "grp.react": "a private group",
  "grp.receipt": "a private group",
  "grp.control": "a private group",
  "grp.log-append": "a private group's log, paid with blind tokens, no account",
  "attachment.upload":
    "the upload job: its steps are reserve, claim and fetch caps, each open; a public group's registration is its own gated row",
  "avatar.upload":
    "the upload job of the own avatar; the profile publish that names it is its own gated row",
};

/**
 * The delivery-plane ops held while the suspension holds, and why: each reaches
 * someone new, which no server check can stop (blind tokens already held).
 */
export const HELD_FIRST_CONTACT_OPS: Readonly<Record<string, string>> = {
  "dm.request":
    "a first contact through a stranger's intro door (paid with a blind intro token issued before the suspension) or a friend QR's door: someone new, whom a suspended account does not reach",
};

/**
 * Why a write of ours waits on this device, when that is something to draw (a
 * named state, never a flag): its account is suspended and the write is one the
 * suspension holds. Released, and sent, by the lift.
 */
export type SendHold = "SUSPENDED";

/** The function an op reaches: the router's own mapping (rpc-router `opToHandlerName`). */
export function functionOf(op: string): string {
  return op.replace(/\./g, "-");
}

/**
 * Whether the server refuses `op` to a suspended account: held by the outbox
 * while the local suspension holds. `userId` is the row's account (a leave is
 * the account removing itself).
 */
export function isGatedWhileSuspended(op: string, payload: unknown, userId: string): boolean {
  if (op in HELD_FIRST_CONTACT_OPS) return true;
  if (op in NOT_ROUTER_OPS) return false;
  const fn = functionOf(op);
  if (SUSPENSION_OPEN_FUNCTIONS.includes(fn)) return false;
  if (fn === "participant-remove") {
    const target = (payload as { target_user_id?: unknown } | null)?.target_user_id;
    return !(typeof target === "string" && target !== "" && target === userId);
  }
  if (fn === "door-mint" || fn === "intro-issue") return false;
  return true;
}

const sqlList = (values: readonly string[]): string => values.map(v => `'${v}'`).join(", ");

/**
 * The local predicate: the suspension row of account `u` holds now, on this
 * device's clock (`oh.SuspensionHoldsSQL` over the local row: `lifted` for
 * `lifted_at`). No argument, so every statement that already binds its own
 * arguments can take it.
 */
export const SUSPENSION_HOLDS_LOCAL = (u: string): string =>
  `EXISTS (SELECT 1 FROM account_suspension s WHERE s.user_id = ${u}
     AND s.lifted = 0
     AND (s.until IS NULL OR s.until > CAST(strftime('%s', 'now') AS INTEGER) * 1000))`;

/** Outbox row `o` is a write a suspended account is refused (`isGatedWhileSuspended`, in SQL). */
export const GATED_WHILE_SUSPENDED = (o: string): string =>
  `(${o}.op IN (${sqlList(Object.keys(HELD_FIRST_CONTACT_OPS))})
    OR (${o}.op NOT IN (${sqlList(Object.keys(NOT_ROUTER_OPS))})
    AND replace(${o}.op, '.', '-') NOT IN (${sqlList(SUSPENSION_OPEN_FUNCTIONS)})
    AND replace(${o}.op, '.', '-') NOT IN ('door-mint', 'intro-issue')
    AND NOT (replace(${o}.op, '.', '-') = 'participant-remove'
             AND CASE WHEN json_valid(${o}.payload)
                      THEN json_extract(${o}.payload, '$.target_user_id') END = ${o}.user_id)))`;

/** Outbox row `o` is held: it is gated and its account's suspension holds. */
export const HELD_BY_SUSPENSION = (o: string): string =>
  `(${GATED_WHILE_SUSPENDED(o)} AND ${SUSPENSION_HOLDS_LOCAL(`${o}.user_id`)})`;
