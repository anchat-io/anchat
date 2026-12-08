/**
 * Settings + profile use cases.
 */

import type { LocalDb, Tx } from "@/infrastructure/db";
import type { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { DepositJobRepository } from "@/data/repositories/DepositJobRepository";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { DomainError } from "@/core/use-cases/messages";
import { logger } from "@/infrastructure/logger";
import { BIO_MAX_LENGTH } from "@/shared/constants/profileLimits";
import { validateUsername } from "@/domain/user";
import { drawVanishNonce, vanishBytes } from "@/data/crypto/v2/deviceActionSignatures";
import { DM_CONTROL_OP, newEventId, type DoorKeeper } from "@/infrastructure/delivery/doorKeeper";
import type { AccountVanishingBody } from "@/core/use-cases/dm/peerVanished";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { deviceKeysHash } from "@/data/crypto/v2/canonical";
import { generateUUID } from "@/shared/uuid";
import { generateStealthCode } from "@/features/subscription/stealthCode";
import { PAIR_CODE_BUDGET_REASON } from "@/shared/errorMessages";
import type { ProfileField } from "@/core/use-cases/profile/profileContent";
import { USERNAME_SET_OP, queueProfilePublish } from "@/core/use-cases/profile/publishProfile";
import { ed25519SignDetached } from "@/data/crypto/core";
import { logStepFailure, neverSentWhy, notActingWhy } from "@/infrastructure/sync/failureLog";
import { isInterruption } from "@/infrastructure/sync/suspension";

const nowIso = (now?: () => Date) => (now?.() ?? new Date()).toISOString();

// Delegates to the canonical domain validator (case-preserving — mixed case
// allowed; uniqueness is case-insensitive server-side).
export function isValidUsername(s: string): boolean {
  return validateUsername(s);
}

// -----------------------------------------------------------------------------
// Update profile (display name / username / bio). The avatar is not one of its fields:
// every write of it goes through `replaceOwnAvatar`, which owns the
// pending upload a newer choice must take back.
// -----------------------------------------------------------------------------

interface UpdateProfileInput {
  userId: string;
  changes: Partial<{
    display_name: string;
    username: string;
    bio: string | null;
  }>;
}

interface UpdateProfileDeps {
  db: LocalDb;
  userRepo: UserRepository;
  outbox: OutboxRepository;
  /** Optional uniqueness check — if not provided, server is sole arbiter. */
  isUsernameAvailable?: (username: string) => Promise<boolean>;
  now?: () => Date;
}

export async function updateProfile(
  input: UpdateProfileInput,
  deps: UpdateProfileDeps,
): Promise<void> {
  const { changes } = input;
  if (changes.display_name !== undefined) {
    if (changes.display_name.length === 0 || changes.display_name.length > 32) {
      throw new DomainError("NAME_INVALID");
    }
  }
  if (changes.bio !== undefined && changes.bio !== null && changes.bio.length > BIO_MAX_LENGTH) {
    throw new DomainError("BIO_TOO_LONG");
  }
  if (changes.username !== undefined) {
    if (!isValidUsername(changes.username)) throw new DomainError("USERNAME_INVALID");
    if (deps.isUsernameAvailable) {
      const ok = await deps.isUsernameAvailable(changes.username);
      if (!ok) throw new DomainError("USERNAME_TAKEN");
    }
  }

  // What the person changed, as the fields a profile publish names. The
  // values are read from the local row when the row is sent.
  const fields: ProfileField[] = [];
  if (changes.username !== undefined) fields.push("username");
  if (changes.display_name !== undefined) fields.push("display_name");
  if (changes.bio !== undefined) fields.push("bio");

  await deps.db.runInTransaction(async tx => {
    let heldUsername: string | null = null;
    if (changes.username !== undefined) {
      const earlier = await deps.outbox.oldestUnsettledOfOp(USERNAME_SET_OP, input.userId, tx);
      heldUsername = earlier
        ? (JSON.parse(earlier.payload).held_username ?? null)
        : await deps.userRepo.usernameOf(input.userId, tx);
    }
    await deps.userRepo.updateLocal(input.userId, changes, tx);
    // A rename is two acts the server must see in order: it tags the name
    // (username.set, which can be refused: taken, reserved, a free account), and
    // the profile then carries it as the readable handle. The publish is the
    // rename's CHILD, so a name the server refused never reaches a profile.
    let parentOutboxId: string | undefined;
    if (changes.username !== undefined) {
      const rename = await deps.outbox.enqueue(tx, {
        op: USERNAME_SET_OP,
        idempotency_key: `${input.userId}:username:${generateUUID()}`,
        // `held_username`: the name the server holds before this rename — the one the
        // first rename still on its way recorded, else the one on the row now. A refusal
        // gives it back (`restoreRefusedUsername`); it is the record, never the truth when
        // the owner's own profile can be read.
        payload: {
          user_id: input.userId,
          username: changes.username,
          held_username: heldUsername ?? null,
        },
      });
      parentOutboxId = rename.outbox_id;
    }
    if (fields.length > 0) {
      await queueProfilePublish({ userId: input.userId, fields, parentOutboxId }, deps, tx);
    }
  });
}

// -----------------------------------------------------------------------------
// Toggle a user setting (premium toggles, notifications)
// -----------------------------------------------------------------------------

type ToggleableSetting =
  | "notifications_enabled"
  | "invite_only_enabled"
  // screenshot_block_enabled moved to the users profile flag (toggleScreenshotBlock).
  | "touch_reveal_enabled"
  | "voice_mask_enabled"
  // Private to the owner; enforced by user-wallets on the server.
  | "wallet_cloak_enabled"
  // Four boolean toggles the canonical schema has long had, exposed
  // here with their UI / use-case wiring.
  | "message_preview"
  | "typing_indicators_enabled"
  | "allow_group_invites";

interface ToggleUserSettingInput {
  userId: string;
  field: ToggleableSetting;
  value: boolean;
}

interface ToggleUserSettingDeps {
  db: LocalDb;
  userSettingsRepo: UserSettingsRepository;
  outbox: OutboxRepository;
  /** Tier gate: returns true if the user may toggle this field. */
  isAllowed?: (userId: string, field: ToggleableSetting) => Promise<boolean>;
  now?: () => Date;
}

export async function toggleUserSetting(
  input: ToggleUserSettingInput,
  deps: ToggleUserSettingDeps,
): Promise<void> {
  if (deps.isAllowed) {
    const ok = await deps.isAllowed(input.userId, input.field);
    if (!ok) throw new DomainError("TIER_GATE");
  }
  const ts = nowIso(deps.now);
  await deps.db.runInTransaction(async tx => {
    await deps.userSettingsRepo.updateFieldLocal(
      input.userId,
      input.field,
      input.value ? 1 : 0,
      tx,
    );
    await deps.outbox.enqueue(tx, {
      op: "user-settings.update",
      idempotency_key: `${input.userId}:settings:${input.field}:${generateUUID()}`,
      payload: {
        user_id: input.userId,
        changes: { [input.field]: input.value ? 1 : 0 },
        updated_at: ts,
      },
    });
  });
}

// -----------------------------------------------------------------------------
// Update presence status (ephemeral; collapsed upstream by PresenceCoalescer)
// -----------------------------------------------------------------------------
//
// The legacy UserRepository.updateStatus bucketed the idempotency key per
// minute so rapid foreground/background flips collapse to ONE outbox row.
// Presence has left the outbox since (it is ephemeral, below), so that key has
// nothing to attach to; the rule's intent — rapid flips collapse to one update —
// now lives in `PresenceCoalescer` (shared/presenceCoalescer.ts), which every
// automatic trigger goes through.

interface UpdatePresenceInput {
  userId: string;
  status: "ONLINE" | "OFFLINE" | "AWAY" | "BUSY";
}

/**
 * Whether the ephemeral ping reached the server. Two facts, kept apart: the
 * own-device row is always written first, and the ping can still fail — a
 * caller that remembers "what peers hold" must not take the first for the
 * second.
 */
type PresencePublishOutcome = "published" | "publish_failed";

export async function updatePresence(
  input: UpdatePresenceInput,
  deps: {
    db: LocalDb;
    userRepo: UserRepository;
    rpc: { invoke: (op: string, payload: Record<string, unknown>) => Promise<unknown> };
    now?: () => Date;
  },
): Promise<PresencePublishOutcome> {
  const ts = nowIso(deps.now);
  // Reflect own status locally for instant own-device UI — through the SAME
  // path a peer's presence takes (`applyPresenceUpdate`), not the profile-write
  // path.
  //
  // This used to call `updateLocal({ status } as any)`. The cast is the tell:
  // `status` is deliberately absent from that method's allowed columns, because
  // `updateLocal` emits `users_changed` — the topic that drives the message-list
  // full re-query (useMessages) and the sender row each bubble draws (`message.sender`, bundled by that re-query).
  // `applyPresenceUpdate` carries an explicit guard against exactly that for
  // INCOMING presence; the outgoing own-device write bypassed it, so our own
  // heartbeat re-read and re-enriched the whole 50-row window every ~25s (and
  // again on every WS reconnect) while the device sat idle — up to 1.4s of
  // `users_ms` per tick on a real group.
  //
  // Own presence and peer presence are the same fact about the same column;
  // they now take one path and emit one topic (`presence_changed:global`),
  // which is what the presence loaders actually listen to.
  await deps.db.runInTransaction(async tx => {
    const applied = await deps.userRepo.applyPresenceUpdate(input.userId, input.status, ts, tx);
    if (!applied) {
      // A missing row for OUR OWN user is an anomaly, not the ordinary
      // unknown-subject drop that guards the namespace-wide presence topic.
      // Surfaced rather than papered over with a stub insert: the row is
      // created at signup/bootstrap, so its absence here means that ran wrong.
      logger.warn("presence.self_row_missing", { userId: input.userId });
    }
  });
  // The account's own status on its own row (`presence.set`): the
  // server writes `users.status` and the minute it was seen, on its own clock,
  // and publishes nothing. A contact polls it through a door the account shows
  // presence on (`door.presence`). The old `presence.update` (a topic heard by
  // the DM peers) is gone with that relation; the client still sent it, and
  // every ping waited out its 30 s timeout. Fire-and-forget:
  // a dropped ping self-corrects on the next foreground / heartbeat, so it is
  // never queued or retried.
  try {
    await deps.rpc.invoke("presence.set", { status: input.status });
    return "published";
  } catch (err) {
    const fields = { userId: input.userId, status: input.status };
    if (neverSentWhy(err) !== null || notActingWhy(err) !== null || isInterruption(err)) {
      // No connection (or a device not acting, or a call the app's suspension cut off)
      // is a state, said at info by `step.not_sent` / `step.not_acting` /
      // `step.interrupted`: the coalescer reasserts the status on the reconnect.
      // Only an update the server refused or lost stays WARN.
      logStepFailure("presence.update.failed", err, fields);
    } else {
      logger.warn("presence.update.failed", {
        ...fields,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return "publish_failed";
  }
}

// -----------------------------------------------------------------------------
// The three privacy flags (decisions P4 and L4).
//
// Ghost Trail and Screenshot Block are written in TWO places by ONE act: the
// server's copy (`user-settings.update`, which enforces them: presence
// suppression, the secured screen) and the encrypted profile (`profile.publish`,
// which is how the people who must honour them on their own devices learn them).
// Both rows are queued in the transaction that writes the local row, and the
// profile row reads the flag from the local row when it flushes — a retry of
// either lands on the same value. If only one lands, the server enforces the new
// value and peers show the old one until the other does.
//
// "Don't accept calls" is the server's alone: peers must never learn it, so it
// is a `user_settings` row and no profile field.
// -----------------------------------------------------------------------------

/**
 * Emitted after the commit that CHANGED this account's Ghost Trail flag. While it
 * is on, the profile reconcile sends nothing unasked; turned off, the grants the presence rule
 * sends by themselves are owed now — and nothing else moved that the reconcile listens to, so
 * without this a contact whose grant was held back waited for the next unrelated relation
 * change. The composition root subscribes the reconcile to it.
 */
export const PROFILE_INCOGNITO_CHANGED = "profile_incognito_changed";

async function toggleProfileFlag(
  input: { userId: string; enabled: boolean },
  flag: "ghost_trail_enabled" | "screenshot_block_enabled",
  deps: { db: LocalDb; userRepo: UserRepository; outbox: OutboxRepository; now?: () => Date },
): Promise<void> {
  const ts = nowIso(deps.now);
  const v = input.enabled ? 1 : 0;
  await deps.db.runInTransaction(async tx => {
    if (flag === "ghost_trail_enabled") {
      const before = await tx.get<{ ghost_trail_enabled: number | null }>(
        `SELECT ghost_trail_enabled FROM users WHERE user_id = ?`,
        [input.userId],
      );
      if ((before?.ghost_trail_enabled ?? 0) !== v) tx.emit(PROFILE_INCOGNITO_CHANGED);
    }
    await deps.userRepo.updateLocal(input.userId, { [flag]: v }, tx);
    await deps.outbox.enqueue(tx, {
      op: "user-settings.update",
      idempotency_key: `${input.userId}:${flag}:${generateUUID()}`,
      payload: { user_id: input.userId, changes: { [flag]: v }, updated_at: ts },
    });
    await queueProfilePublish({ userId: input.userId, fields: [flag] }, deps, tx);
  });
}

export async function toggleIncognito(
  input: { userId: string; enabled: boolean },
  deps: { db: LocalDb; userRepo: UserRepository; outbox: OutboxRepository; now?: () => Date },
): Promise<void> {
  await toggleProfileFlag(input, "ghost_trail_enabled", deps);
}

export async function toggleScreenshotBlock(
  input: { userId: string; enabled: boolean },
  deps: { db: LocalDb; userRepo: UserRepository; outbox: OutboxRepository; now?: () => Date },
): Promise<void> {
  await toggleProfileFlag(input, "screenshot_block_enabled", deps);
}

/** The op that sets the account's "don't accept calls" on all its mailboxes. */
export const MAILBOX_RINGS_OFF_OP = "mailbox.rings-off";

interface CallsOffDeps {
  db: Pick<LocalDb, "runInTransaction">;
  records: Pick<AccountRecords, "put" | "read">;
  outbox: Pick<OutboxRepository, "enqueue">;
}

/**
 * "Don't accept calls": the account's own `calls-off` record (its projection is the
 * settings row the switch reads) and `mailbox.rings-off`, which sets the flag on every mailbox of
 * the account, in one transaction. The server learns the flag, never the settings row.
 */
export async function toggleCallsDisabledGlobal(
  input: { enabled: boolean },
  deps: CallsOffDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    await deps.records.put("calls-off", "self", { off: input.enabled }, tx);
    await deps.outbox.enqueue(tx, {
      op: MAILBOX_RINGS_OFF_OP,
      idempotency_key: generateUUID(),
      payload: { off: input.enabled },
    });
  });
}

/**
 * Every device says the account's calls-off again when it serves: a mailbox
 * registered before another device's toggle landed, or a toggle whose op was lost, ends as the
 * record says. No record: the account never turned it on, which every new mailbox already holds.
 */
export async function reassertCallsOff(deps: CallsOffDeps): Promise<"sent" | "none"> {
  return deps.db.runInTransaction(async tx => {
    const body = (await deps.records.read("calls-off", "self", tx)) as { off?: unknown } | null;
    if (!body || typeof body.off !== "boolean") return "none" as const;
    await deps.outbox.enqueue(tx, {
      op: MAILBOX_RINGS_OFF_OP,
      idempotency_key: generateUUID(),
      payload: { off: body.off },
    });
    return "sent" as const;
  });
}

// -----------------------------------------------------------------------------
// Stealth Mode master — flip all six privacy protections ATOMICALLY
// -----------------------------------------------------------------------------
//
// Batches the FOUR user_settings privacy flags into ONE transaction → ONE
// `user-settings.update` outbox op → ONE `user_settings_changed` emit. Every
// subscribed row re-reads ONCE, so the toggles flip together (no per-field
// stagger), and the server sees a single snapshot (no intermediate echoes → no
// flip-flop). The two PUBLIC PROFILE flags (Ghost Trail via toggleIncognito,
// Screenshot Block via toggleScreenshotBlock) are flipped by the caller so
// their users-table coupling stays in one place.
interface SetStealthModeDeps {
  db: LocalDb;
  userSettingsRepo: UserSettingsRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

export async function setStealthMode(
  input: {
    userId: string;
    enabled: boolean;
    /**
     * Whether Wallet Cloak flips too (default yes — the master switch covers all
     * six). The tier-lapse reset passes false: a FREE user's address is never
     * handed out anyway, and switching the cloak off would expose the address
     * the moment the subscription renews, without the user choosing it.
     */
    walletCloak?: boolean;
  },
  deps: SetStealthModeDeps,
): Promise<void> {
  const { userId, enabled } = input;
  const v = enabled ? 1 : 0;
  const ts = nowIso(deps.now);
  const settingsChanges: Record<string, number | null> = {
    touch_reveal_enabled: v,
    voice_mask_enabled: v,
    invite_only_enabled: v,
  };
  if (input.walletCloak !== false) settingsChanges.wallet_cloak_enabled = v;
  await deps.db.runInTransaction(async tx => {
    await deps.userSettingsRepo.updateFieldsLocal(userId, settingsChanges, tx);
    await deps.outbox.enqueue(tx, {
      op: "user-settings.update",
      idempotency_key: `${userId}:stealth:${generateUUID()}`,
      payload: { user_id: userId, changes: settingsChanges, updated_at: ts },
    });
    // Turning stealth OFF drops the code with it. It is inert while
    // invite-only is off and a future enable mints a fresh one below, so keeping
    // it bought nothing and left a lapsed user carrying a live-looking handle
    // they can no longer use. Only on disable: on enable the rotate op is what
    // sets it, and writing null here would race that. A row of its own, after the
    // switch: the code is ordered with the rotations (`pair-code`), so a
    // rotation still waiting on its budget lands before the clear, never after it.
    // The settings row keeps showing the code the server holds until the clear is accepted: nothing is written to it here; the ack takes "none" at its seq.
    if (!enabled) {
      await deps.outbox.enqueue(tx, {
        op: "user-settings.update",
        idempotency_key: `${userId}:stealth-code:${generateUUID()}`,
        payload: { user_id: userId, changes: { invite_code: null }, updated_at: ts },
      });
    }
    // Enabling Invite Only mints a fresh pair code ON THIS DEVICE: kept in its
    // rotation's row and sent once (shown when accepted); the server keeps only its tag.
    if (enabled) {
      await queuePairCode(
        { userId, ts, idempotencyKey: `${userId}:stealth-rotate:${generateUUID()}` },
        deps,
        tx,
      );
    }
  });
}

// -----------------------------------------------------------------------------
// Vanish account (hard-delete user-side data on the server)
// -----------------------------------------------------------------------------
//

interface VanishAccountInput {
  userId: string;
  /** The suite of this device's credential: signed with the vanish. */
  suite: number;
  /**
   * This device, signing for the account. A session minted from a
   * phished seed can call any API the account can; erasing the account also
   * takes a device the latest roster lists — something the seed does not give.
   */
  deviceId: string;
  deviceSecretKey: Uint8Array;
  /** The version of our own roster this device stands in. The server requires the head. */
  rosterVersion: number;
  /**
   * This device's identity keys, as its credential holds them (base64): what a
   * contact finds this device listed by in our roster when it checks the
   * signature of `account.vanishing` (`peerVanished.ts`).
   */
  credential: { ed25519_pub: string; x25519_pub: string; mlkem_pub: string };
}

/** `account.vanish` waits for the contacts' deposits at most this long. */
export const VANISH_TELLS_CONTACTS_MS = 120_000;

interface VanishAccountDeps {
  db: LocalDb;
  outbox: Pick<OutboxRepository, "enqueue">;
  /** The relations this account holds (C3's DoorKeeper): each active contact and private co-member is told. */
  contacts: Pick<DoorKeeper, "listContacts">;
  /**
   * Before the account goes, every private group it OWNS is handed to its longest-standing
   * paid admin or closed. Returns the outbox ids of the deposits that queued: they
   * are the vanish's children, like the contacts' `account.vanishing`.
   */
  groups: { handOverOwned(tx: Tx): Promise<string[]> };
  now?: () => Date;
}

/**
 * Enqueue the account's erasure, signed by this device. Returns the outbox
 * key, so the caller can wait for exactly this request to land, and the
 * deadline its parents may hold it to (null: it has none).
 *
 * Each attempt is its own row: the signature carries a single-use nonce and a
 * timestamp the server holds to ±5 minutes, so a request that failed stays
 * failed, and trying again is a new, freshly signed request — never a replay.
 */
export async function vanishAccount(
  input: VanishAccountInput,
  deps: VanishAccountDeps,
): Promise<{ idempotencyKey: string; heldUntil: string | null }> {
  const ts = nowIso(deps.now);
  const nonce = drawVanishNonce();
  const signature = ed25519SignDetached(
    vanishBytes({
      suite: input.suite,
      userId: input.userId,
      rosterVersion: input.rosterVersion,
      nonce,
      timestamp: ts,
    }),
    input.deviceSecretKey,
  );
  const idempotencyKey = `${input.userId}:vanish:${toHex(nonce)}`;
  let heldUntil: string | null = null;
  await deps.db.runInTransaction(async tx => {
    // Each contact is told first, with the request itself: the
    // server no longer knows who they are. The vanish goes when every one has
    // settled or waits only for a door (`AWAITS_DEADLINE_PARENTS`: a contact with
    // no door yet holds nothing), or 120 s after they were queued — a contact
    // that missed it learns from the door, `ACCOUNT_VANISHED`.
    // The groups first: a member that never hears of the vanish still has an owner to ask.
    const told: string[] = await deps.groups.handOverOwned(tx);
    // A private group's CO-MEMBER is told as a contact is: its record is a
    // relation reached through pair doors, and the server that used to tell a group's
    // members (`account.purged`) holds no private group any more.
    // MUTATION: `"co_member"` dropped — a co-member of a private group learns only when
    // one of the vanished account's doors answers `ACCOUNT_VANISHED`, if it ever sends.
    for (const { peerUserId } of await deps.contacts.listContacts(["active", "co_member"], tx)) {
      const eventId = newEventId();
      const body: AccountVanishingBody = {
        vanish_at: ts,
        nonce: toBase64(nonce),
        device_id: input.deviceId,
        device_sig: toBase64(signature),
        roster_version: input.rosterVersion,
        // The keys by the hash the roster pins: the contact holds them, as
        // the credential this deposit's certificate is verified under.
        keys_hash: toBase64(
          deviceKeysHash({
            suite: input.suite,
            ed25519Pub: fromBase64(input.credential.ed25519_pub),
            x25519Pub: fromBase64(input.credential.x25519_pub),
            mlkemPub: fromBase64(input.credential.mlkem_pub),
          }),
        ),
      };
      const { outbox_id } = await deps.outbox.enqueue(tx, {
        op: DM_CONTROL_OP,
        idempotency_key: eventId,
        payload: {
          type: "account.vanishing",
          peer_user_id: peerUserId,
          event_id: eventId,
          own_copy: false,
          body,
        },
      });
      told.push(outbox_id);
    }
    const deadline = new Date(Date.parse(ts) + VANISH_TELLS_CONTACTS_MS).toISOString();
    heldUntil = told.length > 0 ? deadline : null;
    await deps.outbox.enqueue(tx, {
      op: "account.vanish",
      idempotency_key: idempotencyKey,
      ...(told.length > 0 ? { parent_ids: told, parent_deadline_at: deadline } : {}),
      payload: {
        user_id: input.userId,
        vanish_at: ts,
        device_id: input.deviceId,
        roster_version: input.rosterVersion,
        nonce: toBase64(nonce),
        timestamp: ts,
        device_sig: toBase64(signature),
      },
    });
  });
  // Note: local DB wipe is the responsibility of the caller (typically AuthProvider
  // on receiving the `account.vanished` wake-up). We don't wipe here so the user
  // doesn't lose their device while the server-side delete is in flight.
  // `heldUntil`: the row is not sent before its parents settle or this passes —
  // the caller's confirm wait is bounded by it (`vanishConfirmWindowMs`).
  return { idempotencyKey, heldUntil };
}

/**
 * What taking back a vanish that did not confirm came to. Four facts:
 *  - `taken-back`: the vanish row was never sent and is gone, with every notice
 *    and group departure queued with it that had not left; `toldAlready` counts
 *    those that had (a contact told, a group left), or may have (on their way);
 *  - `in-flight`: the vanish itself is on its way to the server, or was sent
 *    and its answer lost; nothing is taken back, and the server may erase (or
 *    have erased) the account;
 *  - `landed`: the server has it;
 *  - `none`: no such row (taken back already).
 */
export type VanishTakeBack =
  | { kind: "taken-back"; toldAlready: number }
  | { kind: "in-flight" }
  | { kind: "landed" }
  | { kind: "none" };

interface TakeBackVanishDeps {
  db: LocalDb;
  outbox: Pick<OutboxRepository, "findByOpAndKeyIn" | "findByIdIn" | "discardTree">;
  jobs: Pick<DepositJobRepository, "ofOutbox" | "deleteOfOutbox">;
  /** A group departure's local overlay, keyed by its outbox row (`GroupLogStore`). */
  groupOverlays: { deleteOverlay(outboxId: string, tx: Tx): Promise<void> };
}

/**
 * Whether an outbox row may have reached the server: in flight, or sent at
 * least once whatever its status now (an answer lost puts it back to PENDING or
 * parks it, and the server may have acted on it).
 */
function wasSent(row: Pick<OutboxRow, "status" | "attempts" | "last_attempt_at">): boolean {
  return row.status === "INFLIGHT" || row.attempts > 0 || row.last_attempt_at !== null;
}

/**
 * Take back a Settings vanish the server did not confirm: "Close"
 * on the failure, and the first step of "Try again". In ONE transaction the
 * `account.vanish` row and every notice it waited for (`account.vanishing` to
 * each contact, each group departure — its parents) that has not left this
 * phone are removed, with their deposit jobs and group overlays. A row that has
 * left, or may have (SYNCED, INFLIGHT, a job sealed or deposited, a row with no
 * jobs ever sent), is not touched and is counted, so the screen can say so. A
 * vanish row ever sent is not taken back at all: the server may erase, or may
 * already have erased, the account.
 */
export async function takeBackVanish(
  idempotencyKey: string,
  deps: TakeBackVanishDeps,
): Promise<VanishTakeBack> {
  return deps.db.runInTransaction(async (tx): Promise<VanishTakeBack> => {
    const vanish = await deps.outbox.findByOpAndKeyIn("account.vanish", idempotencyKey, tx);
    if (!vanish) return { kind: "none" };
    if (vanish.status === "SYNCED") return { kind: "landed" };
    // Sent once and answered by nobody (back to PENDING, or parked) is on its
    // way as much as INFLIGHT: the server may have erased the account already.
    if (wasSent(vanish)) return { kind: "in-flight" };
    // The parents as the enqueue recorded them (`OutboxRepository.enqueue`).
    const parents = await tx.getAll<{ parent_outbox_id: string }>(
      `SELECT parent_outbox_id FROM outbox_deadline_parents WHERE outbox_id = ?`,
      [vanish.outbox_id],
    );
    let toldAlready = 0;
    for (const { parent_outbox_id: id } of parents) {
      const row = await deps.outbox.findByIdIn(id, tx);
      if (!row) continue;
      const jobs = await deps.jobs.ofOutbox(id, tx);
      // A deposit row's jobs say what reached a mailbox (a claim of the row
      // alone sends nothing); a row with no jobs (a group departure) may have
      // landed once it was ever sent.
      const left =
        row.status === "SYNCED" ||
        row.status === "INFLIGHT" ||
        (jobs.length > 0
          ? jobs.some(j => j.state === "SEALED" || j.state === "DEPOSITED")
          : wasSent(row));
      if (left) {
        toldAlready++;
        continue;
      }
      await deps.jobs.deleteOfOutbox(tx, id);
      await deps.groupOverlays.deleteOverlay(id, tx);
      await deps.outbox.discardTree(id, tx);
    }
    await tx.execute(`DELETE FROM outbox_deadline_parents WHERE outbox_id = ?`, [vanish.outbox_id]);
    await deps.outbox.discardTree(vanish.outbox_id, tx);
    tx.emit("outbox_changed", { changedRows: 1 });
    logger.info("settings.vanish_taken_back", { told_already: toldAlready });
    return { kind: "taken-back", toldAlready };
  });
}

/**
 * The start after an app killed with "Vanish didn't confirm" on screen: before
 * the outbox sends anything, what has not left is taken back (`takeBackVanish`). Nothing left
 * (or nothing to take back): the record goes. Something may have left (notices told, the vanish
 * in flight or landed): the outcome is kept for Settings to show again. Returns that outcome,
 * or null when there is nothing to show.
 * MUTATION: not run — the queued vanish erases the account at a later start, nobody asking.
 */
export async function settleUnconfirmedVanishAtBoot(
  userId: string,
  deps: TakeBackVanishDeps & {
    record: {
      read(userId: string): Promise<{ vanishKey: string; outcome: string | null } | null>;
      /** Hold the vanish and its notices from the outbox until this settle succeeds. */
      hold(userId: string): Promise<void>;
      clear(userId: string): Promise<void>;
      noteOutcome(userId: string, outcome: string): Promise<void>;
    };
  },
): Promise<VanishTakeBack | null> {
  const rec = await deps.record.read(userId);
  if (!rec) return null;
  if (rec.outcome) return JSON.parse(rec.outcome) as VanishTakeBack;
  // Held first, in its own write: a take-back that then fails leaves the rows held, and the
  // outbox (started after this) sends neither the vanish nor its notices.
  // MUTATION: not held — a failed settle is logged and the queued vanish goes all the same.
  await deps.record.hold(userId);
  const out = await takeBackVanish(rec.vanishKey, deps);
  logger.info("settings.vanish_unconfirmed_settled", { outcome: out.kind });
  if (out.kind === "none" || (out.kind === "taken-back" && out.toldAlready === 0)) {
    await deps.record.clear(userId);
    return null;
  }
  await deps.record.noteOutcome(userId, JSON.stringify(out));
  return out;
}

// -----------------------------------------------------------------------------
// Rotate stealth code (privacy: cycle the discovery pair-code)
// -----------------------------------------------------------------------------
//

interface RotateStealthCodeInput {
  userId: string;
}

interface RotateStealthCodeDeps {
  db: LocalDb;
  userSettingsRepo: UserSettingsRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/**
 * The most a pair code is drawn again after the server answers `invite_code_taken`
 * (another account holds its tag). The legacy stealth-code generator retried five
 * times on a collision; the bound stays.
 */
export const PAIR_CODE_MAX_ATTEMPTS = 5;

/** What a draw did: a new rotation queued, the pending one's code replaced, or nothing (one is on its way). */
export type PairCodeDraw =
  | { kind: "queued"; code: string }
  | { kind: "replaced"; code: string }
  | { kind: "in-flight" };

/**
 * Draw a pair code on this device and queue the row that sends it — in the caller's transaction. The code is generated from the CSPRNG
 * over the 32-symbol alphabet and sent ONCE; the server checks the format, stores the keyed tag
 * only, and a tag another account holds comes back as the named refusal `invite_code_taken`
 * (`replaceTakenPairCode` draws another). The recorded answer holds no code.
 *
 * Every device shows the code the server holds: the draw is NOT written
 * to the settings row. It lives in its rotation's outbox row — what survives a restart and what is
 * sent — and becomes the code shown, on every device, only when the server accepted it (the ack
 * here, `profile.keys` on the others). At most ONE pending rotation per device: a draw while this
 * device's rotation has not reached the server (never sent, or waiting on the pair-code budget)
 * replaces its code in that row; while one is on its way (`in-flight`) nothing is drawn.
 */
export async function queuePairCode(
  input: { userId: string; ts: string; idempotencyKey: string; attempt?: number },
  deps: { outbox: Pick<OutboxRepository, "enqueue" | "replacePendingPairCodeDraw"> },
  tx: Tx,
): Promise<PairCodeDraw> {
  const code = generateStealthCode();
  // MUTATION (a second row queued): two rotations of one device each charge the budget, and the
  // older code lands after the newer is drawn.
  const replaced = await deps.outbox.replacePendingPairCodeDraw(tx, input.userId, code, [
    PAIR_CODE_BUDGET_REASON,
  ]);
  if (replaced === "replaced") return { kind: "replaced", code };
  if (replaced === "in-flight") return { kind: "in-flight" };
  await deps.outbox.enqueue(tx, {
    op: "user-settings.rotate-stealth-code",
    idempotency_key: input.idempotencyKey,
    payload: {
      user_id: input.userId,
      invite_code: code,
      pair_code_attempt: input.attempt ?? 1,
    },
  });
  return { kind: "queued", code };
}

export async function rotateStealthCode(
  input: RotateStealthCodeInput,
  deps: RotateStealthCodeDeps,
): Promise<PairCodeDraw> {
  const ts = nowIso(deps.now);
  return deps.db.runInTransaction(async tx =>
    queuePairCode(
      {
        userId: input.userId,
        ts,
        idempotencyKey: `${input.userId}:rotate-stealth:${generateUUID()}`,
      },
      deps,
      tx,
    ),
  );
}

// -----------------------------------------------------------------------------
// Reconcile NFT tier (VIP/PREMIUM via on-chain NFT ownership) — SERVER-AUTHORITATIVE
// -----------------------------------------------------------------------------

// The asks, their causes and their coalescing live in `nftReconcile.ts`.
export {
  NFT_RECONCILE_BOOT_EVERY_MS,
  NFT_RECONCILE_OP,
  NftReconcileAccountMismatchError,
  enqueueNftReconcile,
  nftSetDigest,
  noteNftHoldings,
  reconcileNftTier,
  reconcileNftTierAtBoot,
  stampNftReconcileAcked,
  type NftReconcileCause,
  type NftReconcileDeps,
  type NftReconcileEnqueue,
} from "./nftReconcile";

// -----------------------------------------------------------------------------
// Default DM background
// -----------------------------------------------------------------------------

interface SetDefaultDmBackgroundDeps {
  db: LocalDb;
  userSettingsRepo: UserSettingsRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/**
 * Set (or clear) the user's default background for DIRECT messages.
 *
 * Applies only where a DM has made no choice of its own — a per-conversation
 * pick always wins. Groups are untouched: a group background is one shared
 * value its admin sets for every member, so a personal default must never
 * reach it.
 *
 * `backgroundId === null` clears back to the app default.
 */
export async function setDefaultDmBackground(
  input: { userId: string; backgroundId: string | null },
  deps: SetDefaultDmBackgroundDeps,
): Promise<void> {
  const ts = nowIso(deps.now);
  await deps.db.runInTransaction(async tx => {
    await deps.userSettingsRepo.updateFieldLocal(
      input.userId,
      "dm_background_id",
      input.backgroundId,
      tx,
    );
    await deps.outbox.enqueue(tx, {
      op: "user-settings.update",
      idempotency_key: `${input.userId}:settings:dm_background_id:${generateUUID()}`,
      payload: {
        user_id: input.userId,
        changes: { dm_background_id: input.backgroundId },
        updated_at: ts,
      },
    });
  });
}

/**
 * Apply the user's DM default to EVERY direct conversation, including ones that
 * were given their own background.
 *
 * Implemented as "remove the exceptions", not "write the value N times": the
 * default already governs any DM without an override, so clearing the overrides
 * leaves a single source of truth instead of N copies that would then have to be
 * kept in sync. Each override is an account record, so the clear is
 * a tombstone put on every one this device holds, in ONE transaction: another device's
 * pick made after this one has a later clock and outlives the clear by the record's own
 * rule, wherever the two meet.
 */
export async function applyDefaultDmBackgroundToAll(deps: {
  db: Pick<LocalDb, "runInTransaction">;
  records: AccountRecords;
}): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    for (const override of await deps.records.list("background", tx)) {
      await deps.records.put("background", override.key, { deleted: true }, tx);
    }
  });
}
