/**
 * What a subscription lapse turns off.
 *
 * Its own module, free of app infrastructure, so the decision and the writes
 * run in tests — above all the parts that are security properties: Wallet
 * Cloak stays as it is, and Ghost Trail goes off in one write.
 */

import {
  applyDefaultDmBackgroundToAll,
  setDefaultDmBackground,
  setStealthMode,
  toggleIncognito,
  toggleScreenshotBlock,
} from "@/core/use-cases/settings";
import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";

/** What a lapsed user is still carrying. */
export interface PaidState {
  ghostTrail: boolean;
  touchReveal: boolean;
  voiceMask: boolean;
  inviteOnly: boolean;
  screenshotBlock: boolean;
  dmBackgrounds: boolean;
}

/**
 * The Stealth Mode write a lapse makes, or null when none of its flags is on.
 *
 * Wallet Cloak is NOT reset. A FREE user's address is never returned by
 * user-wallets, so leaving the cloak on costs nothing while lapsed, and turning
 * it off would hand the address to every friend the moment they renew.
 */
export function lapseStealthReset(
  userId: string,
  on: PaidState,
): Parameters<typeof setStealthMode>[0] | null {
  if (!on.touchReveal && !on.voiceMask && !on.inviteOnly) return null;
  return { userId, enabled: false, walletCloak: false };
}

/** What the reset writes through: the account's own repositories and outbox. */
export interface LapseResetDeps {
  db: LocalDb;
  userRepo: UserRepository;
  userSettingsRepo: UserSettingsRepository;
  outboxRepo: OutboxRepository;
  accountRecords: AccountRecords;
}

/**
 * Turn off what a lapsed user is still carrying (`on`), each write its own
 * transaction plus its outbox row.
 *
 * Sequential, not Promise.all: they all touch the same two tables. Only what is
 * actually on gets written, so a repeat run after a partial failure is cheap
 * and finishes the job rather than re-sending everything.
 */
export async function resetLapsedPaidState(
  userId: string,
  on: PaidState,
  deps: LapseResetDeps,
): Promise<void> {
  const settingsDeps = {
    db: deps.db,
    userSettingsRepo: deps.userSettingsRepo,
    outbox: deps.outboxRepo,
  };
  const profileDeps = { db: deps.db, userRepo: deps.userRepo, outbox: deps.outboxRepo };
  if (on.ghostTrail) {
    // First, because it is the one other people can see. One write: receipts,
    // presence, mentions and the member list all follow this flag.
    await toggleIncognito({ userId, enabled: false }, profileDeps);
  }
  // One write for the user_settings privacy flags — the use case for exactly
  // these. It leaves Wallet Cloak alone (lapseStealthReset says why).
  const stealth = lapseStealthReset(userId, on);
  if (stealth) await setStealthMode(stealth, settingsDeps);
  if (on.screenshotBlock) {
    await toggleScreenshotBlock({ userId, enabled: false }, profileDeps);
  }
  if (on.dmBackgrounds) {
    // His own DM backgrounds: the per-conversation overrides, then the default
    // they would otherwise fall back to. GROUP backgrounds are one shared value
    // every member sees, so they are not his to lose.
    await applyDefaultDmBackgroundToAll({ db: deps.db, records: deps.accountRecords });
    await setDefaultDmBackground({ userId, backgroundId: null }, settingsDeps);
  }
}
