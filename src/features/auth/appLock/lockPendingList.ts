/**
 * The App Lock's list of removals still owed, kept in SecureStore so a process
 * that dies before one is done finds it again (clearAppLockState.ts finishes
 * them on every lock resolve).
 *
 * Two kinds of entry, two shapes (two facts never share one representation):
 *
 *   - a rootId (string, the shape every build wrote): the account's whole lock
 *     state, cleared only once the account itself is gone;
 *   - `{ pinKey: alias }`: a PIN hardware key a set superseded whose delete
 *     failed (pinLock.ts). No record names it any more, so it checks nothing;
 *     it is removed whatever the account does, and its alias is never reused,
 *     so the removal can never take a key in use.
 *
 * A list that is not one of these is DAMAGED: it is never rewritten (that would
 * drop what the other entries said), and every lock it might hold stays.
 *
 * Every line goes to `teardownLog`: this runs on the duress Forget, and
 * what it says must not reach whoever holds the phone in a release build.
 */

import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

/** SecureStore key of the list of removals still owed. */
const PENDING_KEY = "applock.pending_clear";

const KC_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

/** A superseded PIN hardware key whose delete is still owed. */
export interface PendingPinKey {
  pinKey: string;
}

export type PendingEntry = string | PendingPinKey;

/** The pending list, or the fact that what is stored is not a list (two facts, two values). */
export type Pending = { kind: "ok"; list: PendingEntry[] } | { kind: "damaged" };

export const isAccountEntry = (e: PendingEntry): e is string => typeof e === "string";
export const isPinKeyEntry = (e: PendingEntry): e is PendingPinKey => typeof e !== "string";

/** The rootIds whose lock clear is owed. */
export const pendingAccounts = (list: PendingEntry[]): string[] => list.filter(isAccountEntry);

function isEntry(v: unknown): v is PendingEntry {
  if (typeof v === "string") return true;
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return (
    keys.length === 1 &&
    keys[0] === "pinKey" &&
    typeof (v as { pinKey: unknown }).pinKey === "string"
  );
}

// The pending list is read-modify-write; one at a time so two marks never lose each other.
let listChain: Promise<unknown> = Promise.resolve();
export function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = listChain.then(run, run);
  listChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Throws when the store cannot be read. Call it inside `serial`. */
export async function readPending(): Promise<Pending> {
  const raw = await SecureStore.getItemAsync(PENDING_KEY);
  if (!raw) return { kind: "ok", list: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every(isEntry)) {
      return { kind: "ok", list: parsed };
    }
  } catch {
    // falls through to the one handling below
  }
  teardownLog.error("appLock.pending_clear_list_damaged", undefined, {});
  return { kind: "damaged" };
}

async function writePending(list: PendingEntry[]): Promise<void> {
  if (list.length === 0) await SecureStore.deleteItemAsync(PENDING_KEY);
  else await secureStoreSetItem(PENDING_KEY, JSON.stringify(list), KC_OPTS);
}

/**
 * Change the pending list. A list that is damaged is NOT rewritten (that would
 * drop whatever the other entries said): the change is not made and the caller is
 * told.
 */
export async function updatePending(
  change: (list: PendingEntry[]) => PendingEntry[],
): Promise<"changed" | "damaged"> {
  return serial(async () => {
    const pending = await readPending();
    if (pending.kind === "damaged") return "damaged";
    const next = change(pending.list);
    if (next.length !== pending.list.length || next.some((r, i) => r !== pending.list[i])) {
      await writePending(next);
    }
    return "changed";
  });
}

/**
 * Owe the delete of a superseded PIN hardware key, once. Throws when the store
 * cannot be written; answers "damaged" when the list cannot be extended.
 */
export function owePinKeyDelete(alias: string): Promise<"changed" | "damaged"> {
  return updatePending(list =>
    list.some(e => isPinKeyEntry(e) && e.pinKey === alias) ? list : [...list, { pinKey: alias }],
  );
}
