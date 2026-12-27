/**
 * Settings → Link previews: whether this phone makes
 * link previews at all. ON by default.
 *
 * Making a preview means this phone fetching the page a draft links to — while
 * the text is still being typed, before anything is sent, from this phone's own
 * address (`linkPreview.ts`). A link the person deletes, or a prefix typed on
 * the way, is fetched all the same. So the person must be able to turn it off:
 * OFF, nothing is fetched, nothing is held, no card is drawn in the composer and
 * no preview is sent. What a received message carries is drawn as it arrived —
 * a recipient fetches nothing either way (`shared/linkPreviewShape.ts`).
 *
 * One setting for this phone, like the keyboard's (Settings → Keyboard
 * dictation / suggestions): it is about what this phone contacts. Kept in
 * the phone store under one key.
 *
 * UNREAD IS NOT ON. Until the stored value has been read, previews are not
 * allowed: a phone whose owner turned them off must not fetch a page in the
 * moment before the setting loads. A read that fails leaves it unread (logged);
 * the next `loadLinkPreviewSetting` asks again.
 */

import { useCallback, useEffect, useState } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";

import { logger } from "@/infrastructure/logger";

export const LINK_PREVIEWS_SETTING_KEY = "@anchat:link_previews_enabled";

/** "unread" until the stored value is known; then what it says (no value: on). */
type SettingState = "unread" | "on" | "off";

let state: SettingState = "unread";
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function setState(next: SettingState): void {
  if (state === next) return;
  state = next;
  for (const l of listeners) l();
}

/** May this phone make link previews now? False while the setting is unread. */
export function linkPreviewsAllowed(): boolean {
  return state === "on";
}

/** The setting as known: true / false, or null while it is unread. */
export function linkPreviewsEnabled(): boolean | null {
  return state === "unread" ? null : state === "on";
}

/** Told whenever the known setting changes. */
export function subscribeLinkPreviewSetting(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read the stored setting once (joined while in flight). A failure leaves it unread. */
export function loadLinkPreviewSetting(): Promise<void> {
  if (state !== "unread") return Promise.resolve();
  if (loading) return loading;
  loading = phoneStorage
    .getItem(LINK_PREVIEWS_SETTING_KEY)
    .then(stored => {
      // Written meanwhile by `setLinkPreviewsEnabled`: that is the newer value.
      if (state === "unread") setState(stored === "0" ? "off" : "on");
    })
    .catch((err: unknown) => {
      logger.error("linkPreview.setting_unread", err);
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/**
 * Turn previews on or off. Off takes effect at once, before the write (nothing
 * more is fetched even if the write fails); a failed write throws, and the
 * caller says so — the switch shows what is stored.
 */
export async function setLinkPreviewsEnabled(on: boolean): Promise<void> {
  const before = state;
  if (!on) setState("off");
  try {
    await phoneStorage.setItem(LINK_PREVIEWS_SETTING_KEY, on ? "1" : "0");
  } catch (err) {
    // Off stays off on this run even unwritten: a person who asked for no
    // fetches gets none. On, unwritten, stays what it was.
    if (on) setState(before);
    throw err;
  }
  setState(on ? "on" : "off");
}

/** The setting for a screen: its value (null while unread) and the switch. */
export function useLinkPreviewsEnabled(): {
  enabled: boolean | null;
  setEnabled: (on: boolean) => Promise<void>;
} {
  const [enabled, setEnabledState] = useState<boolean | null>(linkPreviewsEnabled());
  useEffect(() => {
    const read = () => setEnabledState(linkPreviewsEnabled());
    const unsubscribe = subscribeLinkPreviewSetting(read);
    void loadLinkPreviewSetting().then(read);
    return unsubscribe;
  }, []);
  const setEnabled = useCallback((on: boolean) => setLinkPreviewsEnabled(on), []);
  return { enabled, setEnabled };
}

/** For a spec: forget what was read. */
export function resetLinkPreviewSettingForTests(): void {
  state = "unread";
  loading = null;
}
