/**
 * The welcome a trial claim owes the user, kept until it was SEEN.
 *
 * The claim runs where it always did (when the device serves the account), but
 * what it found is not shown there: it can land over the onboarding, a cover or
 * a call. So the claim only WRITES the welcome here — durably, per account, so an
 * app killed before the chat list still shows it — and `useTrialWelcome` shows it
 * when the screen is the user's. "Got it" is what clears it.
 *
 * Two welcomes share the sheet: the grant (`trial`) and the notice that this
 * phone had a trial already (`device_used`). The second has a mark of its own,
 * once per account on this install, written when the sheet is DISMISSED: a notice
 * nobody saw is not "told". The server answers `device_used` in every session, so
 * a notice dismissed-but-unmarked (a write that died in between) is simply
 * queued again by the next session — never lost, never stuck.
 */

import { logger } from "@/infrastructure/logger";

export type PendingWelcome =
  { kind: "trial"; tier: "PREMIUM" | "VIP"; days: number } | { kind: "device_used" };

export interface WelcomeStorage {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
}

/**
 * Keyed by the account's ROOT id, like every other per-account artifact: the
 * rootId is what the account erase is scoped by (`purgeWalletArtifacts`), and a
 * sign-out keeps both (`logoutKeptStorage`) so a welcome not yet seen survives
 * it. Forget, Vanish and a device removal erase them with the account.
 */
export const PENDING_WELCOME_PREFIX = "@anchat_trial_welcome_pending_";
/** Whether this account has been told on this install that its phone had a trial already. */
export const DEVICE_USED_TOLD_PREFIX = "@anchat_trial_device_used_told_";

/**
 * Whether this account was shown, on this install, the store builds' welcome to
 * the store's free trial (`IntroOfferWelcome`, payment channel). Written when it
 * is SHOWN, whatever the person chose: it is an invitation, not a notice owed.
 */
export const INTRO_OFFER_SEEN_PREFIX = "@anchat_intro_offer_welcome_seen_";

const pendingKey = (rootId: string) => `${PENDING_WELCOME_PREFIX}${rootId}`;
const deviceUsedToldKey = (rootId: string) => `${DEVICE_USED_TOLD_PREFIX}${rootId}`;
const introOfferSeenKey = (rootId: string) => `${INTRO_OFFER_SEEN_PREFIX}${rootId}`;

const TOLD_VALUE = "1";

/** What is stored is not a welcome this app wrote. Permanent; the same bytes read again. */
export class PendingWelcomeCorruptError extends Error {
  constructor() {
    super("the pending trial welcome holds a value this app did not write");
    this.name = "PendingWelcomeCorruptError";
  }
}

/**
 * `readPendingWelcome`, except that an entry this app did not write is logged
 * ONCE as an error and then erased on purpose: it could never be shown, and left
 * in place it would be logged on every launch. Any other storage failure still
 * throws.
 */
export async function readPendingWelcomeOrErase(
  rootId: string,
  storage: Pick<WelcomeStorage, "getItem" | "removeItem">,
): Promise<PendingWelcome | null> {
  try {
    return await readPendingWelcome(rootId, storage);
  } catch (err) {
    if (!(err instanceof PendingWelcomeCorruptError)) throw err;
    logger.error("trial.welcome_unreadable", err);
    await storage.removeItem(pendingKey(rootId));
    logger.warn("trial.welcome_unreadable_erased");
    return null;
  }
}

const listeners = new Set<(rootId: string) => void>();

/** Called after every change to an account's pending welcome. Returns the unsubscribe. */
export function subscribePendingWelcome(listener: (rootId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(rootId: string): void {
  for (const listener of listeners) listener(rootId);
}

function isWelcome(value: unknown): value is PendingWelcome {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "device_used") return true;
  return (
    v.kind === "trial" &&
    (v.tier === "PREMIUM" || v.tier === "VIP") &&
    typeof v.days === "number" &&
    Number.isInteger(v.days) &&
    v.days > 0
  );
}

/** The welcome waiting for this account, or null. Throws on a value this app did not write. */
export async function readPendingWelcome(
  rootId: string,
  storage: Pick<WelcomeStorage, "getItem">,
): Promise<PendingWelcome | null> {
  const raw = await storage.getItem(pendingKey(rootId));
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PendingWelcomeCorruptError();
  }
  if (!isWelcome(parsed)) throw new PendingWelcomeCorruptError();
  return parsed;
}

async function queue(rootId: string, welcome: PendingWelcome, storage: WelcomeStorage) {
  await storage.setItem(pendingKey(rootId), JSON.stringify(welcome));
  notify(rootId);
}

/** A trial was granted: the welcome is owed until the user has seen it. */
export function queueTrialWelcome(
  rootId: string,
  grant: { tier: "PREMIUM" | "VIP"; days: number },
  storage: WelcomeStorage,
): Promise<void> {
  return queue(rootId, { kind: "trial", ...grant }, storage);
}

/**
 * Queues, once per account on this install, the notice that its phone had a
 * trial already. Returns whether it queued. A storage that fails is an error
 * here, never a silent skip.
 */
export async function tellDeviceUsedOnce(
  rootId: string,
  deps: { storage: WelcomeStorage },
): Promise<boolean> {
  if ((await deps.storage.getItem(deviceUsedToldKey(rootId))) !== null) return false;
  await queue(rootId, { kind: "device_used" }, deps.storage);
  return true;
}

/** Erase every welcome key of an account that is being erased from this device. Rejects when the store refuses. */
export async function eraseWelcomeKeys(
  rootId: string,
  storage: Pick<WelcomeStorage, "removeItem">,
): Promise<void> {
  await storage.removeItem(pendingKey(rootId));
  await storage.removeItem(deviceUsedToldKey(rootId));
  await storage.removeItem(introOfferSeenKey(rootId));
  notify(rootId);
}

/** Whether the store's free-trial welcome was shown to this account on this install. Rejects when the store cannot be read. */
export async function readIntroOfferSeen(
  rootId: string,
  storage: Pick<WelcomeStorage, "getItem">,
): Promise<boolean> {
  return (await storage.getItem(introOfferSeenKey(rootId))) !== null;
}

/** The store's free-trial welcome is on screen: it is never shown to this account again. */
export function markIntroOfferSeen(
  rootId: string,
  storage: Pick<WelcomeStorage, "setItem">,
): Promise<void> {
  return storage.setItem(introOfferSeenKey(rootId), TOLD_VALUE);
}

/**
 * "Got it": the welcome was seen. The pending row goes first, the notice's
 * "told" mark after it — the order that can only repeat a notice, never lose one
 * the user did not see.
 */
export async function dismissWelcome(
  rootId: string,
  welcome: PendingWelcome,
  storage: WelcomeStorage,
): Promise<void> {
  await storage.removeItem(pendingKey(rootId));
  if (welcome.kind === "device_used") await storage.setItem(deviceUsedToldKey(rootId), TOLD_VALUE);
  notify(rootId);
}
