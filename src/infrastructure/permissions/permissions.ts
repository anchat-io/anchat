/**
 * The ONE owner of permission state.
 *
 * - `status(kind)` reads; it never shows an OS prompt.
 * - `request(kind)` is the only call that can. The setup step calls it from an
 *   Allow tap and an action calls it through `obtain` / `ensureGranted`; nothing
 *   asks at app mount, so a "Not now" leaves the OS's one-time prompt unspent.
 * - `explainDenied(kind)` is our sheet for a permission the OS will not ask for
 *   again: what AnChat could not do, and a button into Settings.
 * - `subscribePermissionChanges` publishes a change the app did not cause, such
 *   as a permission granted in Settings, found when the app returns to the
 *   foreground.
 */
import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { AppState, Linking, type AppStateStatus } from "react-native";
import { showAlert } from "@/shared/alert";
import { logger } from "@/infrastructure/logger";
import { withPromptLockSuppressed } from "./lockGuard";
import { backendOf, isAvailableOnThisPlatform } from "./backends";
import { NOT_NOW_LABEL, OPEN_SETTINGS_LABEL, PERMISSION_COPY } from "./copy";
import {
  PERMISSION_KINDS,
  type PermissionKind,
  type PermissionListener,
  type PermissionStatus,
} from "./types";

const UNAVAILABLE: PermissionStatus = { state: "unavailable" };

/** What was last seen per kind: the baseline a later read is compared with. */
const lastSeen = new Map<PermissionKind, PermissionStatus>();
const listeners = new Set<PermissionListener>();
let foregroundWatch: { remove(): void } | null = null;

function sameStatus(a: PermissionStatus, b: PermissionStatus): boolean {
  if (a.state === "denied" && b.state === "denied") return a.canAskAgain === b.canAskAgain;
  return a.state === b.state;
}

function publishIfChanged(kind: PermissionKind, status: PermissionStatus): void {
  const before = lastSeen.get(kind);
  lastSeen.set(kind, status);
  // The first read of a kind is a baseline, not news.
  if (!before || sameStatus(before, status)) return;
  for (const listener of [...listeners]) listener({ kind, status });
}

/** The OS's answer now. Never shows a prompt. */
export async function status(kind: PermissionKind): Promise<PermissionStatus> {
  if (!isAvailableOnThisPlatform(kind)) return UNAVAILABLE;
  const read = await backendOf(kind).read();
  publishIfChanged(kind, read);
  return read;
}

/**
 * Ask for a permission: the OS prompt, or for the two Android special accesses
 * their system page. A permission already held is not asked again (on Android
 * every request goes through the foreground Activity, which a call answered from
 * the notification does not have yet).
 */
export async function request(kind: PermissionKind): Promise<PermissionStatus> {
  const held = await status(kind);
  if (held.state === "granted" || held.state === "unavailable") return held;
  return ask(kind);
}

/** The prompt itself, for a caller that has just read the status. */
async function ask(kind: PermissionKind): Promise<PermissionStatus> {
  const asked = await withPromptLockSuppressed(() => backendOf(kind).request());
  // A request is news even for a kind nobody had read: the caller's read took the baseline.
  publishIfChanged(kind, asked);
  return asked;
}

/**
 * The status an ACTION needs: held as it is, or asked when the OS can still be
 * asked: never asked, or refused once on Android, which allows a second prompt
 * (`canAskAgain`). Shows no sheet; the caller decides how to tell the user (a
 * call carries the refusal to its overlay).
 */
export async function obtain(kind: PermissionKind): Promise<PermissionStatus> {
  const current = await status(kind);
  const canPrompt =
    current.state === "undetermined" || (current.state === "denied" && current.canAskAgain);
  return canPrompt ? ask(kind) : current;
}

/**
 * Open the place where the user can change a permission: the app's page in the
 * OS settings, or for the two special accesses their own system page.
 */
export async function openPermissionSettings(kind: PermissionKind): Promise<void> {
  if (kind === "fullScreenIntent" || kind === "batteryOptimization") {
    await backendOf(kind).request();
    return;
  }
  beginAppExcursion("settings");
  await Linking.openSettings();
}

/** Our sheet for a permission that is off: what it blocks, and a way into Settings. */
export function explainDenied(kind: PermissionKind): void {
  const copy = PERMISSION_COPY[kind];
  showAlert(copy.deniedTitle, copy.deniedBody, [
    { text: NOT_NOW_LABEL, style: "cancel" },
    {
      text: OPEN_SETTINGS_LABEL,
      onPress: () => {
        openPermissionSettings(kind).catch(err =>
          logger.error("permissions.open_settings_failed", { kind, err: String(err) }),
        );
      },
    },
  ]);
}

/**
 * The action-time flow every caller shares: held → straight through; the OS can
 * still be asked (never asked, or Android's second prompt) → the prompt now;
 * refused for good (or refused just now) → our sheet.
 * Resolves whether the action may go on.
 */
export async function ensureGranted(kind: PermissionKind): Promise<boolean> {
  const result = await obtain(kind);
  if (result.state === "granted") return true;
  if (result.state === "unavailable") {
    throw new Error(`permission "${kind}" does not exist on this platform`);
  }
  explainDenied(kind);
  return false;
}

async function recheckKnown(): Promise<void> {
  for (const kind of PERMISSION_KINDS) {
    if (!lastSeen.has(kind)) continue;
    try {
      await status(kind);
    } catch (err) {
      logger.error("permissions.recheck_failed", { kind, err: String(err) });
    }
  }
}

function onAppStateChange(next: AppStateStatus): void {
  if (next === "active") void recheckKnown();
}

/**
 * Hear a permission change. The foreground re-check is installed with the first
 * listener and removed with the last, so an app nobody listens in pays nothing.
 */
export function subscribePermissionChanges(listener: PermissionListener): () => void {
  listeners.add(listener);
  foregroundWatch ??= AppState.addEventListener("change", onAppStateChange);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && foregroundWatch) {
      foregroundWatch.remove();
      foregroundWatch = null;
    }
  };
}
