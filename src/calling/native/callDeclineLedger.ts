/**
 * The Declines pressed on Android's incoming-call notification that are still owed to their
 * caller (`CallDeclineLedger.kt`, anchat-ntfy).
 *
 * The notification's Decline is a native broadcast: it takes the ring down, writes the decline
 * here and starts the headless task `AnchatCallDecline` (`runHeadlessCallDecline.ts`) to send it.
 * An entry stays until it is settled — the decline went, or the server settled the call
 * otherwise — so a decline survives the process dying. Read by the task; by the call manager at
 * its seat (each one's ring is held declined for the life of the entry, and no invite is judged
 * before); by the app at every start and foreground, which declines every entry still held
 * again; and by the headless call judge, which finds a declined ring among the deposits by the
 * ring's deposit id. The ledger keeps only what declining the ring needs.
 *
 * iOS has no such ledger (CallKit's End is its own path): everything here is empty or a no-op
 * there. A read that fails is said and taken as empty; a settle that fails is said, and the
 * entry is replayed harmlessly (a second reject is dropped by the caller as a replay).
 */

import { Platform } from "react-native";
import { eraseNtfyCallDeclines, listNtfyCallDeclines, settleNtfyCallDecline } from "anchat-ntfy";
import { logger } from "@/infrastructure/logger";
import { DIRECT_RING, type NativeRing } from "./callKitRing";
import { openedRingAccount } from "./ringAccount";

/** One unsettled decline as the ledger holds it. */
export interface NotificationDecline {
  callId: string;
  /** The ring's payload as the notification carried it (the native ring envelope). */
  payload: string;
  /** When it was declined (ms). */
  at: number;
  /** Its headless task was started. */
  ran: boolean;
}

/**
 * A declined ring as the headless call judge looks for it among the deposits: by the deposit it
 * rode with alone. Its caller is taken from the ring the judge opens, never kept here.
 */
export interface PendingRingDecline {
  callId: string;
  /** The deposit the ring rode with, as its seal names it (32 hex). Never logged. */
  ringDepositId: string;
  ring: NativeRing;
  /** The account the ring was opened for on this phone, or null when the payload names none. */
  account: string | null;
}

const DEPOSIT_ID = /^[0-9a-f]{32}$/;

/** Every unsettled decline, oldest first; empty on iOS. */
export async function listCallDeclines(): Promise<NotificationDecline[]> {
  if (Platform.OS !== "android") return [];
  try {
    return await listNtfyCallDeclines();
  } catch (err) {
    logger.warn("call.decline_ledger_unread", {
      error: err instanceof Error ? err.name : "unknown",
    });
    return [];
  }
}

/** The decline of `callId` is settled: the ledger forgets it. A no-op on iOS. */
export async function settleCallDecline(callId: string): Promise<void> {
  if (Platform.OS !== "android") return;
  try {
    await settleNtfyCallDecline(callId);
  } catch (err) {
    logger.warn("call.decline_ledger_settle_failed", {
      error: err instanceof Error ? err.name : "unknown",
    });
  }
}

/**
 * `accountId` leaves this phone: the declines made under it go, with any that names no account.
 * A no-op on iOS. Throws when the native erase failed: the account's erase says it, as it says a
 * directory it could not erase.
 */
export async function eraseCallDeclinesOf(accountId: string): Promise<void> {
  if (Platform.OS !== "android") return;
  await eraseNtfyCallDeclines(accountId, null);
}

/**
 * The launch sweep: the declines of every account not on this phone go (`accountsOnDevice`, read
 * from the device's account registry, never "nobody"); one that names no account stays. A no-op
 * on iOS.
 */
export async function eraseCallDeclinesOfUnknownAccounts(
  accountsOnDevice: ReadonlySet<string>,
): Promise<void> {
  if (Platform.OS !== "android") return;
  await eraseNtfyCallDeclines(null, [...accountsOnDevice]);
}

/** The ring a ledger entry declined, as its payload names it (call id, kind, account). */
export interface DeclinedRingOfEntry {
  callId: string;
  ring: NativeRing;
  /** The account the ring was opened for on this phone, or null when the payload names none. */
  account: string | null;
}

function payloadOf(entry: NotificationDecline): Record<string, unknown> | null {
  try {
    const data = JSON.parse(entry.payload) as unknown;
    return data !== null && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The ring a ledger entry declined; null when its payload is unreadable. */
export function declinedRingOfEntry(entry: NotificationDecline): DeclinedRingOfEntry | null {
  const data = payloadOf(entry);
  if (!data) return null;
  const mesh = data.callKind === "mesh";
  const ringId = typeof data.startedAt === "string" ? data.startedAt : "";
  if (mesh && ringId === "") return null;
  return {
    callId: entry.callId,
    ring: mesh ? { kind: "mesh", ringId } : DIRECT_RING,
    account: openedRingAccount(data),
  };
}

/**
 * The ring a ledger entry declined as the headless judge looks for it; null when it names no
 * ring opened on this phone (a ring posted before the first unlock, or one the app presented).
 */
export function pendingRingOf(entry: NotificationDecline): PendingRingDecline | null {
  const data = payloadOf(entry);
  const named = declinedRingOfEntry(entry);
  if (!data || !named) return null;
  const { ringDepositId } = data;
  if (typeof ringDepositId !== "string" || !DEPOSIT_ID.test(ringDepositId)) return null;
  return { ...named, ringDepositId };
}

/** A ring posted before the first unlock: its sealed `r`, for the app to open it; else null. */
export function lockedRingOfEntry(entry: NotificationDecline): string | null {
  const data = payloadOf(entry);
  return data?.ringState === "unopened_locked" && typeof data.r === "string" && data.r !== ""
    ? data.r
    : null;
}

/**
 * The declined rings `account` may answer: those opened for it, and those that name no account
 * (the server accepts a decline only from a party to the call).
 */
export async function pendingRingDeclines(account: string): Promise<PendingRingDecline[]> {
  const pending: PendingRingDecline[] = [];
  for (const entry of await listCallDeclines()) {
    const ring = pendingRingOf(entry);
    if (ring && (ring.account === null || ring.account === account)) pending.push(ring);
  }
  return pending;
}
