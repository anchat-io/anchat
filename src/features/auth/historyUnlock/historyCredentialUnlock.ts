/**
 * The way out of a history held back on Android (`historyKeySettle.ts`, state "ask"): the
 * Keystore stays locked on a phone the OS already calls unlocked (a wake inside the lock delay
 * passed the keyguard with no credential), and only the phone's own credential tells it
 * otherwise. Android's own sheet asks for the PIN, pattern or password (`confirmDeviceCredential`,
 * never a fingerprint, which does not open the Keystore); the credential never reaches the app.
 *
 * A confirmed credential is a trigger, never a verdict: the registered vaults are asked again and
 * the next read is the fact. If it still answers held back, the credential does not open the
 * Keystore on this phone: the state turns "relock" and the app opens no sheet by itself again.
 *
 * Logic only, no React: `HistoryHeldBackBar.tsx` draws it. `history-credential-unlock.test.ts`.
 */

import { confirmDeviceCredential, type DeviceCredentialOutcome } from "anchat-device-key";

import { logger } from "@/infrastructure/logger";
import { unlockRegisteredVaults } from "@/infrastructure/db/historyDrain";
import {
  nextHistoryKeySettleAnswer,
  noteCredentialRefused,
  type HistoryKeyHeldBackState,
} from "@/infrastructure/keychain/historyKeySettle";

/** Android's sheet: its title and line (approved wording). */
export const CREDENTIAL_TITLE = "Unlock your history";
export const CREDENTIAL_SUBTITLE =
  "Enter your phone's PIN, pattern or password to open your messages.";

/** The trigger a confirmed credential asks the vaults with. */
export const CREDENTIAL_TRIGGER = "device_credential_confirmed";

export interface CredentialUnlockDeps {
  confirm(title: string, subtitle: string): Promise<DeviceCredentialOutcome>;
  unlock(trigger: string): void;
  nextAnswer(): Promise<"opened" | "held" | "locked">;
  refused(): void;
}

const realDeps: CredentialUnlockDeps = {
  confirm: confirmDeviceCredential,
  unlock: unlockRegisteredVaults,
  nextAnswer: nextHistoryKeySettleAnswer,
  refused: noteCredentialRefused,
};

let inFlight: Promise<DeviceCredentialOutcome | "failed"> | null = null;

/**
 * Ask for the phone's credential once (single flight: a second call joins the sheet showing).
 * Answers what the sheet said, or "failed" (said by name, never thrown).
 * MUTATION: no single flight — two sheets for one tap.
 */
export function askDeviceCredentialForHistory(
  deps: CredentialUnlockDeps = realDeps,
): Promise<DeviceCredentialOutcome | "failed"> {
  inFlight ??= run(deps).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function run(deps: CredentialUnlockDeps): Promise<DeviceCredentialOutcome | "failed"> {
  let outcome: DeviceCredentialOutcome;
  try {
    outcome = await deps.confirm(CREDENTIAL_TITLE, CREDENTIAL_SUBTITLE);
  } catch (err) {
    logger.warn("atrest.credential_sheet_failed", {
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    return "failed";
  }
  logger.info("atrest.credential_sheet", { outcome });
  if (outcome !== "confirmed") return outcome;
  // A trigger: the vaults asked again from the shortest wait; the read is the fact.
  // MUTATION: no trigger — the history stays closed until the slow ask, thirty seconds on.
  const answer = deps.nextAnswer();
  deps.unlock(CREDENTIAL_TRIGGER);
  let said = await answer;
  // The read right after the PIN can land before the Keystore heard it: one more answer decides,
  // as the held-back state itself is decided (two refusals in a row).
  // MUTATION: refused at the first held answer — "relock" flashes after a PIN that opened it.
  if (said === "held") said = await deps.nextAnswer();
  if (said === "held") {
    // MUTATION: not said — the sheet opens again by itself, a loop of PIN prompts.
    logger.error("atrest.credential_did_not_unlock_keystore", {});
    deps.refused();
  }
  return outcome;
}

/**
 * Whether the app opens the sheet by itself now: only for state "ask", with the app in front,
 * App Lock not covering it, no call covering it, and not yet asked in this episode (an episode
 * ends when the state returns to "no"). Pure.
 */
export function shouldAutoAsk(o: {
  state: HistoryKeyHeldBackState;
  appActive: boolean;
  lockCovers: boolean;
  callCovers: boolean;
  askedThisEpisode: boolean;
}): boolean {
  return o.state === "ask" && o.appActive && !o.lockCovers && !o.callCovers && !o.askedThisEpisode;
}
