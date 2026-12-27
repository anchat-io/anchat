/**
 * useDeviceAccountAvatarSync — keeps a local copy of the signed-in account's
 * avatar for the login picker.
 *
 * The picker renders with nobody signed in, so it cannot download anything; it
 * draws a file the device already holds (`shared/pickerAvatar`). This is the
 * writer: once the device serves the account — a session exists to download and
 * decrypt with — and again whenever the account's own row changes (a new
 * avatar), it makes sure the copy of the CURRENT avatar is there
 * (`mirrorOwnAvatar`). Sibling of `useDeviceAccountTierSync`, which does the same
 * for the tier badge, mounted in the same slot.
 *
 * A failed copy is logged and left: the next change of the row or the next
 * sign-in tries again, and the picker shows initials meanwhile — never a timer
 * guessing when the gateway is back.
 *
 * THE PICKER'S NAME COMES FROM THE SAME PLACE. A sign-in registers
 * the account by its ids alone — `user.find-by-wallet` knows no name since the
 * profile is encrypted — so the registry entry takes the username, the display
 * name and the avatar from the account's OWN profile once it has been decrypted
 * and applied to this row (a version is held), on every change of the row: one
 * writer, wherever the profile was edited or read from. Before, only the
 * Settings screen wrote it, and only while it was open.
 *
 * A REMOVED AVATAR LEAVES THE PICKER. The registry merge keeps an avatar a caller
 * does not name (a signup step, a sign-in), so "no picture" on the row is not
 * enough to clear it there. Here the row holds the decrypted profile: no picture
 * in it is the account's own choice, and the copy and the record's url are both
 * dropped (`forgetOwnPickerAvatar`).
 *
 * WHILE THE DEVICE IS LOCKED the registry's names are sealed and a rewrite is
 * refused (`DeviceAccountNamesLockedError`): the pass waits, and runs again when
 * the app next comes to the foreground (the phone unlocked), on the next change
 * of the row, or at the next sign-in.
 */

import { useEffect } from "react";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import {
  forgetOwnPickerAvatar,
  mirrorOwnAvatar,
} from "@/features/auth/services/pickerAvatarMirror";
import { SeedStorage } from "@/data/crypto";
import { DeviceAccountNamesLockedError } from "@/data/crypto/mnemonic/SeedStorage";
import { subscribeLockAppState } from "@/features/auth/appLock/lockAppStateSource";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

interface UseDeviceAccountAvatarSyncOptions {
  userId: string | undefined;
  ready: boolean; // the device serves the account
}

export function useDeviceAccountAvatarSync({
  userId,
  ready,
}: UseDeviceAccountAvatarSyncOptions): void {
  // Through useInfra(), not a read inside the effect: the effect runs again for
  // the infra of the account it serves, and its cleanup for the one it left.
  const infra = useInfra();
  useEffect(() => {
    if (!userId || !ready || !infra) return;
    let cancelled = false;
    // One copy at a time: a change that lands while one is being made asks for
    // another pass when it ends, so the last avatar always wins.
    let running = false;
    let again = false;
    // The last pass was refused for a locked device: the next foreground runs it again.
    let waitingForUnlock = false;

    const sync = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      waitingForUnlock = false;
      try {
        do {
          again = false;
          const rootId = authStore.getState().rootId;
          if (!rootId || cancelled) return;
          // Through the write connection: a pass woken by `users_changed` must
          // see the row that woke it.
          const user = await infra.userRepo.findByIdFresh(userId);
          if (cancelled || !user) return;
          const { avatarUrl, avatarEncryptionKey } = ownAvatarOf(user);
          // Only a row that holds the decrypted profile names the account: a row seeded at
          // sign-in has none yet, and writing its blanks would be "no name" for "not read yet".
          if (user.profile_version !== null) {
            await SeedStorage.updateDeviceAccount({
              rootId,
              userId,
              username: user.username || undefined,
              displayName: user.display_name || undefined,
              avatarUrl,
            });
          }
          if (!avatarUrl) {
            // Only once the profile is held: before that, no picture is "not read yet".
            if (user.profile_version !== null) {
              await forgetOwnPickerAvatar(rootId);
              logger.info("device_account.avatar_mirror", { outcome: "removed" });
            }
            continue;
          }
          const outcome = await mirrorOwnAvatar({ rootId, userId, avatarUrl, avatarEncryptionKey });
          logger.info("device_account.avatar_mirror", { outcome: outcome.kind });
        } while (again && !cancelled);
      } catch (err) {
        if (err instanceof DeviceAccountNamesLockedError) {
          waitingForUnlock = true;
          logger.info("device_account.avatar_sync_waits_for_unlock", { userId });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        // The account's database closing under the read is the account leaving,
        // not a copy that failed: two facts, two log lines.
        if (/not initialized/.test(message)) {
          logger.info("device_account.avatar_mirror_skipped_db_closed", { userId });
          return;
        }
        logger.warn("device_account.avatar_mirror_failed", { err: message });
      } finally {
        running = false;
      }
    };

    void sync();
    const off = infra.emitter.on("users_changed", p => {
      const changed = (p as { userId?: string } | undefined)?.userId;
      if (!changed || changed === userId) void sync();
    });
    const offAppState = subscribeLockAppState(next => {
      if (next === "active" && waitingForUnlock) void sync();
    });
    return () => {
      cancelled = true;
      off();
      offAppState();
    };
  }, [userId, ready, infra]);
}
