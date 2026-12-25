/**
 * Wire-protocol & sync-engine types.
 *
 */

import { DEVICE_PENDING_APPROVAL } from "@/auth/devicePendingApproval";

/** Outbox row status state machine. */
export type OutboxStatus = "PENDING" | "INFLIGHT" | "SYNCED" | "FAILED";

/** Persisted outbox row. */
export interface OutboxRow {
  outbox_id: string;
  op: string;
  idempotency_key: string;
  payload: string; // JSON.stringified
  status: OutboxStatus;
  attempts: number;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  failed_reason: string | null;
  conversation_id: string | null;
  parent_outbox_id: string | null;
  enqueued_at: string;
  synced_at: string | null;
  // The account that enqueued the row (migration 0008). A failure handled after
  // an account switch reads it to tell whether the op is the current account's
  // to compensate. NULL only on legacy rows 0008 deleted.
  user_id: string | null;
  // What this write sets (`orderKeyOf`): a row is not sent while an
  // older row of the same account and key is unsettled. NULL: sets no state.
  order_key: string | null;
  // 1 = this row will NEVER succeed (non-retryable business rejection
  // or dead-parent cascade). rehydrateInflightOnBoot revives FAILED rows only
  // when terminal=0 (transient retry-exhaustion a fresh boot might resolve).
  terminal: number;
}

/**
 * Whether a row is PARKED: it was TRIED the whole of `maxAttempts`
 * times without an answer, and nothing sends it again until the next boot
 * (`rehydrateInflightOnBoot`). FAILED with `terminal = 0`.
 *
 * It is neither of its neighbours: not SENDING (a PENDING or INFLIGHT row will
 * be sent without anyone doing anything) and not REFUSED (`terminal = 1`: the
 * server answered no, for good, and boot leaves it). The one place that says
 * so, because the same two columns were read apart in five places and a sixth
 * reader had only to forget one of them.
 */
export function isParkedRow(row: Pick<OutboxRow, "status" | "terminal">): boolean {
  return row.status === "FAILED" && row.terminal !== 1;
}

/** Op enqueue contract — what the use case hands the outbox. */
export interface OutboxOpInput {
  op: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  conversation_id?: string;
  parent_outbox_id?: string;
  /**
   * Rows this one waits for: it goes when every one has
   * settled — landed, or refused for good: a refused parent does not hold it —
   * or when `parent_deadline_at` passes, whichever first. It does not take their
   * fate (that is `parent_outbox_id`'s). `account.vanish` after the
   * `account.vanishing` deposits, 120 s at most.
   */
  parent_ids?: string[];
  parent_deadline_at?: string;
}

/** Standard error envelope. */
export interface RpcErrorInfo {
  code: RpcErrorCode;
  message: string;
  /**
   * Whether a retry may succeed. OPTIONAL on purpose: the gateway omits it for
   * gateway-level failures (e.g. INVOKE_FAILED), so `RpcError` derives it from
   * `code` via {@link isTransientRpcCode} when absent.
   */
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export type RpcErrorCode =
  | "AUTH_REQUIRED"
  | "AUTH_FORBIDDEN"
  | "VALIDATION_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TIER_GATE"
  // The account's tier could not be read (oh.AckTierReadFailed): a tier gate
  // that does not know the tier. Retryable; never TIER_GATE, never FREE.
  | "TIER_READ_FAILED"
  // A wallet read the provider answered 200 to with a network FAILED inside it
  // (rpc-evm tokensByOwner, Alchemy `error.partialErrors`).
  // Retryable; never an empty result.
  | "UPSTREAM_PARTIAL"
  | "CALL_DECLINED_BY_RECIPIENT"
  // The caller blocks the callee (call-start): theirs to know and
  // to undo, so named — unlike the callee's opaque decline above.
  | "CALL_BLOCKED_BY_CALLER"
  // An invitee can't be added (participant-add — a new group's first
  // admission included): final, and names nobody.
  | "USER_BLOCKED"
  // A send or an edit into a read-only room of a public group by an account
  // that is no owner or admin of its group (message-create, message-edit;
  // reason `posting_admins_only`). Final, and never a membership refusal: the
  // member stays in the room.
  | "ROOM_READ_ONLY"
  | "RATE_LIMITED"
  // The account is suspended (the router's gate): never retryable, and
  // a WAIT in the outbox (outboxWait.ts), released by the lift.
  | "ACCOUNT_SUSPENDED"
  // The namespace has no report key pinned for this build: the report
  // screen refuses by name; nothing is ever sent in the clear.
  | "REPORT_KEY_NOT_PINNED"
  | "SERVER_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "STORAGE_ERROR"
  | "TIMEOUT"
  // The call's deadline passed while the app was suspended (`suspension.ts`):
  // the device's time, not the server's. Retryable; never a TIMEOUT.
  | "INTERRUPTED"
  | "NOT_CONNECTED"
  // Gateway-level failure to fetch/instantiate the function WASM (e.g. the node
  // it routed to couldn't `cat` the WASM blob from its local IPFS within the
  // deadline). Transient infra — a retry may land on a warm node and succeed.
  // The gateway sends this WITHOUT a `retryable` flag, so we classify it below.
  | "INVOKE_FAILED"
  // fx-rate: why the ECB daily rate could not be had. Four faults,
  // four codes: no HTTP answer, a 429, any other non-2xx, and a 2xx whose body is
  // not the reference document. Only the last is final (retryable: false).
  | "UPSTREAM_NO_ANSWER"
  | "UPSTREAM_RATE_LIMITED"
  | "UPSTREAM_STATUS"
  | "UPSTREAM_BAD_SHAPE"
  // The account already holds the most active devices it may (wireSizes.json,
  // `maxDevicesPerAccount`): a join request, an approval or a recovery that
  // would add one more. Final — `details.limit` names it, and the way out is
  // removing a device. Never in `isTransientRpcCode`: nothing is retried.
  | "DEVICE_LIMIT"
  // directory-publish: the server already holds a record at least as
  // new for the form — another tag is current, or the held record names a door no earlier.
  // Final, and expected: another device published as new, or this device's view lagged.
  | "DIRECTORY_RECORD_STALE"
  // The sending device was removed from its account: final. The
  // server says so explicitly (retryable: false).
  | "DEVICE_REVOKED"
  // The sending device's registration has not landed yet — a new phone's first
  // writes racing its own admission. Sent with retryable: true.
  | "DEVICE_NOT_REGISTERED"
  // The sending device asked to join and no device of the account has answered
  // yet. Everything but the admission calls is refused until then.
  | "DEVICE_PENDING"
  // A device of the account denied this one's request. Final for its key set.
  | "DEVICE_DENIED"
  // The GATEWAY's refusal (device policy `function`): the call
  // came in on the restricted session of a device the namespace has yet to
  // admit. Not DEVICE_PENDING, which is AnChat's own router saying no roster
  // lists the device — see src/auth/devicePendingApproval.ts. For a device
  // AnChat has admitted it lasts until the next refresh.
  | "DEVICE_PENDING_APPROVAL"
  // The ACCOUNT's signup never finished (`users.is_active` = 0): the
  // server takes no write past signup until `user.finalize` lands. Nothing
  // about the write is wrong — it waits, and finalize is run again.
  | "ACCOUNT_UNFINISHED"
  // The CALLING device went unused past its credential's window: it
  // has no authority left, on the server's database clock. Final for this
  // device id, unless it is a primary that may still revive.
  | "DEVICE_EXPIRED"
  // The device a bundle was asked for has lapsed (prekeys.fetch). A
  // fact about the PEER, never about this device — two facts, two codes.
  | "PEER_DEVICE_EXPIRED"
  // The recovery words did not open the vault. Counted and alerted.
  | "RECOVERY_WORDS_WRONG"
  // This build is older than the namespace admits: said by the
  // router for a build below its minimum. Final for this build — the user
  // updates; a queued write waits for the updated build (OutboxFlusher).
  | "APP_UPDATE_REQUIRED"
  // The namespace's own configuration is wrong (`app_min_builds` without a
  // minimum per platform): not this call's fault, not the server failing. Waits.
  | "NAMESPACE_MISCONFIGURED"
  // The session's wallet maps to no account — not an expired
  // session. Said by the router before any function runs; the account may have
  // been vanished from another device (`account.vanish-status` says whether).
  | "ACCOUNT_NOT_FOUND"
  // Spaces: the group already has a live Space (details.space_id
  // names it); no seat left; this user was removed from that Space; it ended;
  // this account already has as many devices in it as it may; the stage holds
  // as many as it may besides the host.
  | "SPACE_LIVE"
  | "SPACE_FULL"
  | "KICKED"
  | "SPACE_ENDED"
  | "TOO_MANY_DEVICES"
  | "STAGE_FULL"
  // Raised on THIS device, never by the server: an admission whose link the
  // group's chain can never take here — a chain this device cannot verify, a
  // member whose identity does not exist (admissionSigning). Final: the
  // admission is not sent unsigned.
  | "CHAIN_UNSIGNABLE"
  // Said by the gateway: a group state link no member would accept — it does
  // not verify, does not extend the head, or lists a member under a key not
  // theirs. `details.reason` names which. Final: the same link is
  // refused again, and an honest client never builds one.
  | "CHAIN_LINK_REFUSED"
  // A private group is not a server fact (migration 0212): the
  // creator of a group, a room and every writer of a membership refuse it by
  // this name, and the schema's own trigger raises it under any statement that
  // would make one. Final: the same request is refused again. The group is the
  // members' own, signed on their phones and delivered as sealed deposits; a
  // client that still asks the server for one is a build this namespace no
  // longer speaks with.
  | "PRIVATE_GROUP_NOT_ON_SERVER"
  // `message.retry-request`: this device has as many requests
  // waiting as it may. Not a failure of the request: its items are kept, and
  // asked again once an answer has closed some of what is waiting.
  | "BACKLOG_FULL"
  // `subscription.trial-claim`: the trial goes to a session whose
  // attestation the gateway admits now, and this one owes one — the app
  // attests and asks again. Not the gateway's policy refusing the session
  // (GatewayPolicyRefusal): the session is admitted, the trial is not given.
  | "TRIAL_NEEDS_ATTESTATION"
  // This device has not bound this session yet (serverless/device-bind): it
  // binds, and sends again. Nothing else it sends is taken until it has.
  | "DEVICE_UNBOUND"
  // The device named is bound to another session: the device itself binds
  // this one again with its key (a new hardware key); a session that is not
  // the device cannot.
  | "DEVICE_SESSION_MISMATCH"
  // This session is bound to no device: it can be no device's. Final.
  | "DEVICE_SESSION_REQUIRED"
  // device.bind: the signature is not the named device's over this session.
  | "DEVICE_SIGNATURE_INVALID"
  // device.session-ended: the gateway did not revoke the removed
  // device's session (`revoke_device` answered 0; why is in the gateway's log).
  // Nothing was recorded; asked again, and a repeated revoke changes nothing.
  | "DEVICE_REVOKE_FAILED"
  // device.bind: signed over another session than the call came through (the
  // token moved to a new hardware key before the socket took it). Asked again.
  | "DEVICE_SESSION_CHANGED"
  // The policy does not admit this device's attestation (another signing
  // key, a build below the minimum; details name the verdict and its reason):
  // attesting again on this build answers the same.
  | "TRIAL_NOT_ADMITTED"
  // No trial is offered now (the namespace switched it off).
  | "TRIAL_OFF"
  // A trial is offered only to an account that never had a subscription.
  | "TRIAL_NOT_OFFERED"
  // The namespace gives one trial per device and this phone was given one
  // already (0154). The account is not refused for good: another phone may claim.
  | "TRIAL_DEVICE_USED"
  // `subscription.gift-redeem`: the code is refused, each
  // fact by its own name. All final: the same code is refused again, except
  // GIFT_LIFETIME_TIER and GIFT_WOULD_DOWNGRADE, which wait on the account's
  // own plan (nothing is recorded for them).
  | "GIFT_CODE_UNKNOWN"
  | "GIFT_CODE_EXPIRED"
  | "GIFT_CODE_REVOKED"
  | "GIFT_CODE_EXHAUSTED"
  // This account redeemed the code already.
  | "GIFT_CODE_ALREADY_REDEEMED"
  // The account holds a lifetime tier: a gift adds nothing to it.
  | "GIFT_LIFETIME_TIER"
  // The account holds VIP and the code is Premium.
  | "GIFT_WOULD_DOWNGRADE"
  // Said by the gateway (403, retryable: false) to a client that named a
  // handler directly: a function that says `invocable_by: [rpc-router]` runs
  // only when the router calls it. It means this build sends
  // an op over the gateway's own route that belongs on the router's socket —
  // a bug in the app, never a state that passes. NOT transient: asking again
  // is refused again.
  | "FUNCTION_NOT_DIRECTLY_INVOCABLE"
  // Store billing. Beginning a purchase: a
  // renewing line from the OTHER store covers the tier already (details: store, tier).
  | "ALREADY_ENTITLED"
  // Claiming a purchase, each one fact: the store does not know the id; Ask to Buy or a
  // Play payment not made yet; another bundle's purchase; a product not ours;
  // a purchase bound to another AnChat account (never moved between accounts);
  // Apple or Google did not answer (retryable).
  | "STORE_PURCHASE_NOT_FOUND"
  | "STORE_PURCHASE_PENDING"
  | "STORE_WRONG_APP"
  | "STORE_UNKNOWN_PRODUCT"
  | "STORE_PURCHASE_OTHER_ACCOUNT"
  | "STORE_UNAVAILABLE"
  // The delivery plane, each one fact. A deposit:
  // its framing is not one this server accepts (details.reason: size,
  // version); it was sent on a credential socket, or with no door's grant;
  // another deposit holds its id in that mailbox; the door is unknown,
  // expired, closed or another capability's — ONE name for all four, so a
  // sender cannot tell a block from an expiry; the mailbox is not the door's
  // account's. An intro door's token: none sent, not genuine (or of an epoch
  // no longer redeemable), spent (on another door, all its uses, or past its
  // window); a contact door given one.
  | "DEPOSIT_MALFORMED"
  | "DEPOSIT_NEEDS_CAP_SOCKET"
  | "DEPOSIT_ID_TAKEN"
  | "DOOR_CLOSED"
  | "MAILBOX_NOT_BEHIND_DOOR"
  | "INTRO_TOKEN_REQUIRED"
  | "INTRO_TOKEN_INVALID"
  | "INTRO_TOKEN_SPENT"
  | "INTRO_TOKEN_UNEXPECTED"
  // A ring, its end, a stored answer or a relayed call frame through a
  // door that is not a contact's (an intro or a QR door). Final.
  | "RING_NEEDS_CONTACT"
  // This device has no mailbox yet: it registers one (`mailbox.register`).
  | "MAILBOX_NOT_REGISTERED"
  // `intro.issue`: the key epoch is not the server's current month
  // (details.current); the count is not what is left of the day
  // (details.expected; reason `issued_today` with retry_after when nothing
  // is, `issued_concurrently` when another batch landed first).
  | "INTRO_EPOCH_MISMATCH"
  | "INTRO_COUNT_MISMATCH"
  // A door socket (opened with a capability) sent a frame other than a ping
  // or a deposit (details: kind, op). Final for that frame.
  | "CAP_SOCKET_OP_REFUSED"
  // The gateway did not mint a door (retryable; its log has the cause).
  | "CAPABILITY_MINT_REFUSED"
  // Group calls on anonymous seats. A
  // seat op sent on a credential or door socket, or with no call cap's grant.
  | "SEAT_OP_NEEDS_CAP_SOCKET"
  // An unknown seat, a wrong seat secret, or a seat not bound to this call cap
  // (or not joined, for an add): ONE name. Final.
  | "SEAT_REFUSED"
  // The seat is joined on another call cap that still beats: answered on
  // another device (details.state). Final.
  | "SEAT_TAKEN"
  // The seats not gone would pass four (details.state where a seat was proven).
  | "GROUP_CALL_FULL"
  // A read of a door's account (`door.keys`, `door.profile`,
  // `door.presence`) sent on a credential socket, or with no door's grant.
  | "DOOR_OP_NEEDS_CAP_SOCKET"
  // The door's account vanished (details.proof: the signed statement and,
  // from door.keys, the roster links after the asker's head). A fact apart
  // from DOOR_CLOSED: the device verifies it and erases the conversation.
  | "ACCOUNT_VANISHED"
  // An account record's put or delete met another version (details: the
  // current `version` and `blob`; `{ version: 0 }` with no blob for a record
  // the server does not hold). The device merges and puts again.
  | "RECORD_VERSION_CONFLICT"
  // A create past the account's record limit (details.max).
  | "RECORD_LIMIT"
  // A 1:1 call without the callee's valid call grant for the caller (none, a
  // wrong one, a callee with no key) — and, apart, one of an epoch before the
  // callee's current key (it rotated, as a block does): wait for the next
  // door hand-over.
  | "CALL_NOT_A_CONTACT"
  | "CALL_GRANT_STALE"
  | "UNKNOWN";

/**
 * Transient infra/gateway error codes: a retry on a later flush may land on a
 * healthy/warm node and succeed. These are NEVER business rejections. Single
 * source of truth for retryability when the gateway omits the `retryable` flag.
 */
/**
 * How long a device the server refused as not current (DEVICE_EXPIRED, or an
 * admission refusal our own roster disagrees with) waits before it asks again: a refused write's next try (`OutboxFlusher`) and a refused
 * sync's resume (`refusedMemberResume`) — one number, so the two never drift.
 */
export const REFUSED_DEVICE_WAIT_MS = 5 * 60 * 1000;

/**
 * The gateway's attestation policy refusing this session:
 * never an rpc_error — the reason of a 4403 close, or the code of the 403 that
 * refused the socket's upgrade (WsRpcClient). REQUIRED: this token owes an
 * attestation, and the app makes it. INVALID: the attestation is of an app,
 * device or environment the namespace does not admit. APP_UPDATE_REQUIRED: the
 * attested build is below the policy's minimum. The last two are final for
 * this build on this phone.
 */
export type GatewayPolicyRefusal =
  "ATTESTATION_REQUIRED" | "ATTESTATION_INVALID" | "APP_UPDATE_REQUIRED";

/**
 * The ops the router takes from a build below the namespace's minimum
 * (rpc-router `sentOnAnyBuild`): removing a device — a stolen phone, from
 * whichever phone is at hand — and erasing the account, with the reads they
 * are made from: the account's roster chain, which a removal and a vanish
 * are signed on, and whether a vanish landed. None says the build is taken.
 */
export const SENT_ON_ANY_BUILD: ReadonlySet<string> = new Set([
  "device.revoke",
  "account.vanish",
  "roster.chain",
  "account.vanish-status",
]);

export function isGatewayPolicyRefusal(code: unknown): code is GatewayPolicyRefusal {
  return (
    code === "ATTESTATION_REQUIRED" ||
    code === "ATTESTATION_INVALID" ||
    code === "APP_UPDATE_REQUIRED"
  );
}

/**
 * The server refused this device's word because this session is not bound to
 * it (DeviceSessionBinder): answered for the device, not for what it asked, and
 * changed only by the device binding this session — never by asking again as is.
 */
export function isSessionBindingRefusal(code: string): boolean {
  return code === "DEVICE_UNBOUND" || code === "DEVICE_SESSION_MISMATCH";
}

/**
 * The `failed_reason` of an outbox row that waits for the connection because its
 * request never left the device. A reason of its own, not the code:
 * `NOT_CONNECTED` also says "sent, and the socket closed before the answer"
 * (`details.answerLost`), which spent an attempt and must keep doing so, and
 * `OutboxRepository.clearBackoffForCurrentUser` releases the first kind on a
 * reconnect whatever attempts the row already holds.
 */
export const REQUEST_NOT_SENT_REASON = "NOT_SENT";

/**
 * A refusal that ends when the device's standing changes (`SyncEngine`'s
 * admission wait): waiting for an approval, denied, or lapsed. NOT
 * `DEVICE_PENDING_APPROVAL`, which is the gateway holding a token and ends with
 * a session refresh (`restrictedSubscribeRetake`): two facts, two waits.
 */
export function isAdmissionWait(code: string): boolean {
  return code === "DEVICE_PENDING" || code === "DEVICE_DENIED" || code === "DEVICE_EXPIRED";
}

/**
 * A subscribe answered with this code is answered for the DEVICE'S STANDING,
 * not for its topics, and is held until the standing changes: a
 * session not bound to the device, or the gateway's restricted session of a
 * device it has yet to admit. `DEVICE_PENDING_APPROVAL` is transient for an
 * HTTP call or an outbox row (`isTransientRpcCode`: the same call goes through
 * after the refresh), but a subscribe asked again on a backoff meets the same
 * answer until then.
 */
export function isHeldSubscribeRefusal(code: string): boolean {
  return isSessionBindingRefusal(code) || code === DEVICE_PENDING_APPROVAL;
}

export function isTransientRpcCode(code: string): boolean {
  switch (code) {
    case "RATE_LIMITED":
    case "SERVER_ERROR":
    case "SERVICE_UNAVAILABLE":
    case "STORAGE_ERROR":
    case "UPSTREAM_PARTIAL": // a provider network failed inside a 200
    case "TIER_READ_FAILED": // the tier gate could not read the tier (oh.AckTierReadFailed)
    case "TIMEOUT":
    case "INTERRUPTED": // the app was suspended under the call (suspension.ts)
    case "NOT_CONNECTED":
    case "INVOKE_FAILED":
    case "FUNCTION_UNAVAILABLE": // Orama 0.3: a cold module
    case "AUTH_UNAVAILABLE": // Orama 0.3: the gateway could not check the session
    case "NAMESPACE_GATEWAY_UNAVAILABLE": // Orama 0.3: no namespace gateway took it
    case "NAMESPACE_MISCONFIGURED": // waits for an admin to set the minimums (OutboxFlusher defers it)
    case "DEVICE_PENDING_APPROVAL": // the gateway's restricted session of a device AnChat admitted a moment ago: a refresh ends it; an unadmitted device is refused DEVICE_PENDING by the router first
    case "UNKNOWN":
      return true;
    default:
      // Business rejections (VALIDATION_FAILED, AUTH_FORBIDDEN, NOT_FOUND,
      // CONFLICT, TIER_GATE, CALL_DECLINED_BY_RECIPIENT, CALL_BLOCKED_BY_CALLER,
      // FUNCTION_NOT_DIRECTLY_INVOCABLE) — never retry.
      return false;
  }
}

/**
 * A row that must wait for a fact: not a failure, so
 * no attempt is spent and nothing is logged as `outbox.failed`. The one type
 * every such wait derives from, so "waiting for X" and "this will never work"
 * are never the same bytes. The row carries `reason` in `failed_reason`, the
 * fact that releases it releases rows of exactly that reason
 * (`OutboxRepository.releaseWaiting`), and `recheckMs` is only the floor for a
 * release that landed before the row was parked (`waitOf` in outboxWait.ts is
 * the one place that classifies a failure as a wait).
 */
export class OutboxWait extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly recheckMs: number,
    /**
     * Rechecks of the same row grow along `GROWING_WAIT_STEPS_MS` instead of
     * staying at `recheckMs`: a fact that no event announces is looked at less
     * and less often, never for ever. Never sooner than `recheckMs`: a wait whose
     * fact an event announces names a long floor, which only bounds a release missed.
     */
    readonly growing = false,
  ) {
    super(message);
    this.name = "OutboxWait";
  }
}

/** The reason a row held for `DeviceIdentityPendingError` carries. */
export const DEVICE_IDENTITY_PENDING = "DEVICE_IDENTITY_PENDING";

/** The floor of a wait for this device's identity: its registration releases the row. */
export const DEVICE_IDENTITY_RECHECK_MS = 30_000;

/**
 * This device has no v2 identity YET: provisioning, during signup or an
 * admission, has not written it. Not a failure of the write that needed it — the outbox holds
 * the row without spending an attempt, exactly as it holds one the server answered
 * DEVICE_NOT_REGISTERED, and sends it once the identity exists.
 */
export class DeviceIdentityPendingError extends OutboxWait {
  constructor(readonly purpose: string) {
    super(
      `this device has no v2 identity yet (${purpose})`,
      DEVICE_IDENTITY_PENDING,
      DEVICE_IDENTITY_RECHECK_MS,
    );
    this.name = "DeviceIdentityPendingError";
  }
}

/**
 * The `failed_reason` of a profile mail the server refused because this account shares no
 * conversation with its recipient (`no_shared_conversation`). Only a fact changes that answer —
 * a shared conversation, a join request taken (`releaseWaiting`) — never a reconnect, a session
 * binding or a revival, which leave such a row at its floor (`clearBackoffForCurrentUser`).
 */
export const PROFILE_MAIL_NO_SHARED_CONVERSATION = "no-shared-conversation";

/**
 * The reason a device mail waits when the recipient device's mailbox is full: the server's
 * bound on mail waiting from one device for one (`device-mail-send`, `recipient_mailbox_full`).
 * Not a failure of the mail: the recipient takes its mail on its next fetch and makes room. A
 * reconnect says nothing of that mailbox, so it does not release the wait
 * (`clearBackoffForCurrentUser`).
 */
export const RECIPIENT_MAILBOX_FULL = "recipient_mailbox_full";

/**
 * The recheck floor of a growing wait, by how many times the same row has
 * waited already: 10 s, 30 s, 60 s, then 300 s at most.
 */
export const GROWING_WAIT_STEPS_MS: readonly number[] = [10_000, 30_000, 60_000, 300_000];

export function growingWaitMs(waitsSoFar: number): number {
  return GROWING_WAIT_STEPS_MS[Math.min(waitsSoFar, GROWING_WAIT_STEPS_MS.length - 1)];
}

/** Thrown by RpcClient when a server-side handler returns an error envelope. */
export class RpcError extends Error {
  readonly code: RpcErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(info: RpcErrorInfo) {
    super(info.message);
    this.name = "RpcError";
    this.code = info.code;
    // Trust the gateway's explicit flag when present; otherwise derive from the
    // code so transient gateway failures (INVOKE_FAILED with no flag) are
    // retried by the outbox instead of being lost as permanent failures.
    this.retryable = info.retryable ?? isTransientRpcCode(info.code);
    this.details = info.details;
  }
}

/**
 * A request this device refused or dropped BEFORE writing it to a socket: no connection within the queue bound, a full queue, a client that
 * stopped with it still queued. The fact is LOCAL and structural: only the
 * transport constructs this class, and a frame the server sent is deserialised
 * into a plain `RpcError`, so no answer — whatever `code` and `details` it
 * carries — can be one. `NOT_CONNECTED` alone is not the proof: a call lost
 * with its socket carries the same code and the server may have run it.
 */
export class RequestNeverSentError extends RpcError {
  constructor(
    message: string,
    retryable: boolean,
    /** Why it never left, as a fact to read: never parse the message. */
    readonly why: NeverSentWhy,
  ) {
    super({ code: "NOT_CONNECTED", message, retryable });
    this.name = "RequestNeverSentError";
  }
}

/**
 * Why a request never left the device. `offline`: no connection came within the
 * queue's wait; `queue_full`: nowhere to hold it while disconnected; `stopped`:
 * the client stopped with it still queued; `circuit_open` (`CircuitOpenError`):
 * an open circuit refused it. `failureLog` says each as a state, not a failure.
 */
export type NeverSentWhy = "offline" | "queue_full" | "stopped" | "circuit_open";

/**
 * The call a client refuses, or ends, because ITS DEVICE WAS REMOVED from the
 * account (`WsRpcClient.markDeviceRemoved`). Local for the
 * reason `RequestNeverSentError` is: only the transport constructs it, so a
 * frame the server sent can never pass for one. The server's own
 * `DEVICE_REVOKED` is a SUSPICION the roster review settles; this is the
 * settled fact — the signed roster said so and the connection was ended — and
 * the code keeps the first so existing readers of `code` are unchanged. Work
 * that meets it ends (`deviceStopOfError` names it "removed"); it is not a
 * failure to report and not something to retry.
 */
export class ConnectionEndedForRemovalError extends RpcError {
  constructor() {
    super({
      code: "DEVICE_REVOKED",
      message: "this device was removed from the account; the connection is not reopened",
      retryable: false,
    });
    this.name = "ConnectionEndedForRemovalError";
  }
}

/**
 * An open circuit refused the call without sending it (`ResilientRpcClient`).
 * Local for the reason `RequestNeverSentError` is: a server frame is a plain
 * `RpcError`, so no answer can pass for one.
 */
export class CircuitOpenError extends RpcError {
  readonly why: NeverSentWhy = "circuit_open";

  constructor(message: string) {
    // `details.circuitOpen` stays for the readers that look at it (the breaker's
    // contract); the decision is the class (`spentNothing`).
    super({
      code: "SERVICE_UNAVAILABLE",
      message,
      retryable: true,
      details: { circuitOpen: true },
    });
    this.name = "CircuitOpenError";
  }
}

/**
 * ONE PLACE says whether a failed attempt spent nothing: the failing
 * request never reached the wire (never sent, or refused by an open circuit)
 * AND no other call of the same attempt did (`sentCalls`:
 * `ResilientRpcClient.sentCallCount`, differenced by the flusher around the
 * whole row). The flusher then defers the row without spending an attempt,
 * because MAX_ATTEMPTS bounds an op that was TRIED — an offline phone used to
 * burn all eight in ~6 minutes and park its message until the next app start.
 * An attempt whose earlier calls reached the server was tried (a one-time
 * prekey claimed by a fetch stays claimed when a later call fails), so it
 * spends one and stays bounded. A `TIMEOUT`, or a `NOT_CONNECTED` that is not
 * `RequestNeverSentError`, is "sent, answer unknown".
 */
export function spentNothing(err: unknown, sentCalls: number): boolean {
  return (
    (err instanceof RequestNeverSentError || err instanceof CircuitOpenError) && sentCalls === 0
  );
}

/** Server → client wake-up event frame. */
export interface WireEvent<TData = Record<string, unknown>> {
  kind: "event";
  topic: string;
  seq: number;
  type: string;
  data: TData;
  server_timestamp: number;
}

/**
 * How long a request may wait for a socket before the client rejects it
 * `NOT_CONNECTED` (`WsRpcClient` `queueTimeoutMs`), and how long it may then wait
 * for the answer (`defaultTimeoutMs`). Named here, once, so that a caller holding
 * something while it awaits a request can bound the wait by what the client
 * itself allows: a request alive past BOTH has lost its timer.
 */
export const RPC_QUEUE_WAIT_MS = 20_000;
export const RPC_ROUND_TRIP_MS = 30_000;

/** RpcClient interface — the only shape use cases / outbox depend on. */
export interface RpcClient {
  /**
   * Invoke a server-side op. Returns the typed result or throws RpcError.
   * Honors `idempotencyKey` so retries are safe at the gateway level too.
   */
  invoke<TIn = Record<string, unknown>, TOut = Record<string, unknown>>(
    op: string,
    payload: TIn,
    opts?: InvokeOptions,
  ): Promise<TOut>;

  /** Subscribe to a wake-up topic. Returns an unsubscribe function. */
  subscribe(topic: string, handler: (event: WireEvent) => void): () => void;

  /**
   * Topics a subscription was REFUSED — the caller may not read them yet. A
   * refused subscription receives nothing published on its topic until it is
   * taken again. A subscribe that failed is not a refusal and is
   * not reported: the transport asks again itself. Optional: an HTTP transport
   * holds no subscriptions.
   */
  onSubscriptionRefused?(handler: (topics: string[]) => void): () => void;

  /**
   * A subscribe was answered for this DEVICE or its account, not for its topics
   * (`DEVICE_PENDING`, `DEVICE_EXPIRED`, …): the topics are held, bridged to
   * nothing, until `retakeHeldSubscriptions`. Called with the code.
   * Optional, like `onSubscriptionRefused`.
   */
  onSubscriptionHeld?(handler: (code: string) => void): () => void;

  /** Ask again for the held topics — the account serves this device again. */
  retakeHeldSubscriptions?(): void;

  /** Connection state observation (for UI banners / diagnostics). */
  getConnectionState(): ConnectionState;
  onStateChange(handler: (state: ConnectionState) => void): () => void;

  /** Lifecycle hooks. */
  start(): Promise<void>;
  stop(): Promise<void>;

  /**
   * Tear down the current connection and re-open it immediately. Used when the
   * OS network state changes silently (iOS airplane-mode toggle) and the socket
   * becomes a "zombie" — readyState=OPEN but no packets flow, onclose never
   * fires. Optional because HTTP transport doesn't have a persistent connection.
   */
  forceReconnect?(): void;

  /**
   * Prove the connection is alive now, rather than at the next keepalive:
   * reconnect if nothing comes back on it in time. For when something suggests
   * the network changed and a socket that reads "connected" may be a zombie.
   * How long "in time" is depends on how strong the hint is — see
   * `LivenessHint`. Optional for the same reason as `forceReconnect`.
   */
  checkLiveness?(hint: LivenessHint): void;

  /**
   * `checkLiveness` with a verdict, for a caller about to send something that
   * must not ride a dead socket (a lock-screen call answer). True when a frame
   * came back on this socket, or the socket was replaced and is connected again,
   * within `maxWaitMs`; false when neither happened. Concurrent callers share
   * one probe. Required: a transport with no persistent connection says so by
   * answering true, never by omitting it.
   */
  proveAlive(hint: LivenessHint, maxWaitMs: number): Promise<boolean>;

  /**
   * This device was removed from its account: the connection is
   * closed and never reopened, and the state becomes `revoked`. Final for this
   * client. Required of every client: a transport that cannot apply it must
   * say so by throwing, because an absent call is a device that went on
   * reconnecting while the account had refused it.
   */
  markDeviceRemoved(): void;
}

/**
 * Why a connection is being asked to prove it is alive.
 *
 * - `foreground`: the app came back. Weak — most sockets survive it — so the
 *   socket gets the keepalive's own window, which allows for a router busy
 *   with an RPC in flight.
 * - `call_answer`: a lock-screen answer after the phone slept; strong, like the
 *   two below, since the sleep is what kills sockets.
 * - `network_back` / `call_media_dropped`: the network changed under the
 *   socket. Strong — a socket that saw that change is usually dead — so the
 *   pong window, even with RPCs in flight: the cost of a wrong guess is one
 *   reconnect, and of a slow one a call that cannot recover.
 * - `deposit_wake`: a push woke the app behind (Android), where JS timers had
 *   stopped and with them the keepalive and the reconnect. Strong: the socket
 *   is usually closed already, and the pull must not wait on a dead one.
 * - `prekeys_low_wake`: the same, for the one-time prekey look.
 * - `archive_wants_wake`: the same, for a holder's wants-pending pass.
 * - `call_decline`: the same, for a Decline pressed on the incoming-call notification (Android),
 *   sent from the task that keeps the timers running.
 * - `background_send`: a write queued with the app behind is about to be sent
 *   in background time (OutboxLifecycleGuard). Strong, for the same reason.
 */
export type LivenessHint =
  | "foreground"
  | "network_back"
  | "call_media_dropped"
  | "call_answer"
  | "deposit_wake"
  | "prekeys_low_wake"
  | "archive_wants_wake"
  | "call_decline"
  | "background_send";

export interface InvokeOptions {
  idempotencyKey?: string;
  timeoutMs?: number;
  /**
   * Skip the client-side circuit breaker for this call. Set by an explicit,
   * user-driven retry (e.g. the "Retry" button on a failed discovery screen) so
   * the user can force a probe even while the breaker is cooling down.
   */
  bypassCircuit?: boolean;
}

/**
 * `revoked` is its own fact: this device was removed from its
 * account, so the connection is not retried and not reopened. It is neither
 * `disconnected` (a socket that is down and may come back) nor `reconnecting`
 * (one that is trying).
 */
export type ConnectionState =
  "disconnected" | "connecting" | "connected" | "reconnecting" | "revoked";

/**
 * How the gateway closes a socket opened with a JWT (Orama 0.3,
 * `pkg/gateway/wssession`). Five facts, five answers:
 */
export const WS_CLOSE = {
  /** The client's own orderly close (RFC 6455 "normal closure"). */
  NORMAL: 1000,
  /** The token passed its exp without a refresh: renew, reconnect at once. */
  EXPIRED: 4401,
  /** The token, session or account was revoked: the same token is refused
   *  again, so reconnect only on a different one. */
  REVOKED: 4403,
  /** The gateway cut a device its account removed: every request
   *  with the token answers DEVICE_REVOKED and every upgrade is refused 403.
   *  Not a drop to retry and not a session to renew: the erase of the device
   *  is decided by the answer to the forced refresh, not by this close. */
  DEVICE_REVOKED: 4410,
  /** The gateway could not check the session for a while: not known to be
   *  revoked, so reconnect after the usual backoff. */
  UNAVAILABLE: 4503,
} as const;
