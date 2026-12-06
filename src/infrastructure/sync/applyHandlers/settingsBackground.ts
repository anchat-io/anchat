/**
 * SyncEngine apply handlers — Phases 6 + 8 (settings, devices).
 */

import type { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { logger } from "@/infrastructure/logger";
import { KEYRING_UPDATED } from "@/infrastructure/profile/ProfileKeyring";
import { PROFILE_SIBLING_UPDATED } from "@/infrastructure/profile/ProfileSync";

export interface SettingsBackgroundApplyDeps {
  userRepo: UserRepository;
  userSettingsRepo: UserSettingsRepository;
  // Provided by the shared AllApplyDeps (also used by groupsRooms). Lets the
  // vanish purge skip the vanishing user's OWN device.
  selfUserId: () => string | null;
}

/**
 * `preferences.updated` — the OWNER'S tier, nothing else.
 *
 * `nft-reconcile` tells the owner's own devices its `preferences` (the NFT tier
 * its own UI draws) on the account's own topic. It used to be a sparse
 * `user.updated` that `users/global` carried to every signed-in device along
 * with any account's profile; a peer's profile is now an encrypted blob pulled
 * by `ProfileSync`, a peer's tier is the server's word through the gated
 * `user.tiers`, and a peer's vanish arrives as `account.purged` (and
 * `users.reconcile` at boot). An event naming another account is refused by
 * name: a handler that quietly applied it would be the broadcast channel back.
 */
export const applyPreferencesUpdated =
  (deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = data.user_id as string;
    if (!userId || userId !== deps.selfUserId()) {
      logger.warn("preferences.updated.refused_not_self", { userId: userId ?? null });
      return;
    }
    await deps.userRepo.applyOwnPreferences(
      userId,
      (data.preferences as string | null) ?? null,
      tx,
    );
  };

/**
 * `profile.updated` — a device of this account published its profile (ids only:
 * `{epoch, version}`). It carries no content; it asks this
 * device to read the account's own profile again (`ProfileSync`).
 */
export const applyProfileUpdated =
  (_deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (_data, tx) => {
    tx.emit(PROFILE_SIBLING_UPDATED);
  };

/**
 * `keyring.updated` — a device of this account wrote the own-device keyring (ids and numbers:
 * `{epoch, version}`). It carries no key; it asks this device to read the
 * keyring again and merge what it lacks (`ProfileKeyring`).
 */
export const applyKeyringUpdated =
  (_deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (_data, tx) => {
    tx.emit(KEYRING_UPDATED);
  };

export const applyUserSettingsUpdated =
  (deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (data, tx) => {
    await deps.userSettingsRepo.upsertFromSync(data as any, tx);
  };

/**
 * `room.presence.changed` — emitted by the `presence-update` server function
 * on the MAIN conversation topic whenever a participant heartbeats with
 * action="active" or sends a "leave" on chat unmount. Payload:
 *
 *   { type: "room.presence.changed", user_id, action, conversation_id, timestamp }
 *
 * Ephemeral (seq=0). We re-emit on the local emitter as
 * `presence_changed:${conversationId}` with the {userId, action} shape that
 * useChatPresence's room-presence subscription expects. Drives the
 * "X active" counter and "who's in this chat right now" indicator.
 *
 * Future architectural improvement: replace heartbeat-driven publish with
 * server-side WS-subscription-tracked auto-publish (subscribe = joined,
 * disconnect = left). That requires orama-side instrumentation; tracked
 * separately. Until then the heartbeat path is the trigger.
 */
export const applyRoomPresenceChanged =
  (_deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const conversationId = data.conversation_id as string | undefined;
    const userId = data.user_id as string | undefined;
    const action = data.action as string | undefined;
    if (!conversationId || !userId || !action) return;
    tx.emit(`presence_changed:${conversationId}`, { userId, action });
  };

/**
 * applyAccountVanished — fired on `user/{uid}/account` when a device of the
 * account vanished it.
 *
 * An announcement, not a fact: this device erases nothing on the server's word
 * that the account is gone. It asks for the vanish statement a device of the
 * account SIGNED and verifies it against the roster this device verified
 * (`confirmAccountVanished`, wired in CompositionRoot on this emit). Only a
 * verified vanish stops this device and offers to erase it.
 */
export const applyAccountVanished =
  (_deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (data, tx) => {
    tx.emit("account_vanish_announced", { userId: data.user_id as string });
  };

/**
 * stealth-code.rotated — the account's pair code changed at this event's seq. The
 * event says THAT, and carries no code: the server
 * keeps only a keyed tag, the owner's device DREW the code and keeps it from the
 * start (`queuePairCode`), and a sibling device gets it in `profile.keys`, with the
 * seq the server accepted it at.
 *
 * What the seq settles: a code this device holds that the server accepted
 * BEFORE it is dead now, so it is dropped (`serverPairCodeChanged`) rather than shown
 * or published until the rotation's mail lands, and a mail of an older rotation that
 * lands after it is never taken. A code drawn here and not yet accepted is its own
 * write's to settle; the rotating device's own event moves nothing it holds.
 */
export const applyStealthCodeRotated =
  (deps: SettingsBackgroundApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = data.user_id as string;
    const seq = data.server_seq;
    if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
      // A rotation: the server holds a code this device may not have yet (awaited until its mail).
      await deps.userSettingsRepo.serverPairCodeChanged(userId, seq, true, tx);
    } else {
      logger.warn("settings.pair_code_rotated_without_seq", { userId });
    }
    tx.emit(`user_settings_changed:${userId}`, { userId });
  };

export function registerSettingsBackgroundApplyHandlers(
  engine: SyncEngine,
  deps: SettingsBackgroundApplyDeps,
): void {
  engine.registerHandler("preferences.updated", applyPreferencesUpdated(deps));
  engine.registerHandler("profile.updated", applyProfileUpdated(deps));
  engine.registerHandler("keyring.updated", applyKeyringUpdated(deps));
  engine.registerHandler("user-settings.updated", applyUserSettingsUpdated(deps));
  engine.registerHandler("stealth-code.rotated", applyStealthCodeRotated(deps));
  engine.registerHandler("room.presence.changed", applyRoomPresenceChanged(deps));
  engine.registerHandler("account.vanished", applyAccountVanished(deps));
}
