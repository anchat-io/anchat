/**
 * The two kinds of card in the "Set up your phone" step: one for an
 * OS permission, read and asked through the permissions module, and the App Lock
 * card, which opens the existing App Lock setup.
 */
import React, { useCallback, useState } from "react";

import { logger } from "@/infrastructure/logger";
import {
  PERMISSION_COPY,
  openPermissionSettings,
  request,
  usePermissionStatus,
  type PermissionKind,
} from "@/infrastructure/permissions";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import type { IconSymbolName } from "@/ui/IconSymbol/IconSymbol";
import { SetupCard, type SetupCardButton } from "./SetupCard";
import { cardActionFor } from "./setupCardList";
import {
  APP_LOCK_CARD,
  SETUP_ALLOWED_NOTE,
  SETUP_DENIED_NOTE,
  SETUP_NOT_NOW_LABEL,
  skippedNoteFor,
} from "./setupCopy";

const OPEN_SETTINGS_LABEL = "Open Settings";

const ICONS: Record<PermissionKind, IconSymbolName> = {
  notifications: "bell.fill",
  microphone: "mic.fill",
  camera: "video.fill",
  photosSave: "photo.fill",
  fullScreenIntent: "phone.fill",
  batteryOptimization: "gearshape.fill",
};

export function PermissionCard({ kind }: { kind: PermissionKind }) {
  const status = usePermissionStatus(kind);
  const [skipped, setSkipped] = useState(false);
  const [busy, setBusy] = useState(false);
  const copy = PERMISSION_COPY[kind];

  const allow = useCallback(() => {
    setBusy(true);
    request(kind)
      .catch(err => logger.error("permSetup.request_failed", { kind, err: String(err) }))
      .finally(() => setBusy(false));
  }, [kind]);

  const openSettings = useCallback(() => {
    openPermissionSettings(kind).catch(err =>
      logger.error("permSetup.open_settings_failed", { kind, err: String(err) }),
    );
  }, [kind]);

  const action = status ? cardActionFor(status) : "none";
  const buttons: SetupCardButton[] = [];
  if (action === "allow") buttons.push({ label: copy.allowLabel, onPress: allow });
  if (action === "open_settings")
    buttons.push({ label: OPEN_SETTINGS_LABEL, onPress: openSettings });
  // "Not now" only answers a prompt that is still unspent; it asks for nothing.
  if (status?.state === "undetermined" && !skipped) {
    buttons.push({ label: SETUP_NOT_NOW_LABEL, onPress: () => setSkipped(true), quiet: true });
  }

  const granted = status?.state === "granted";
  let note: string | null = null;
  if (granted) note = SETUP_ALLOWED_NOTE;
  else if (status?.state === "denied") note = SETUP_DENIED_NOTE;
  else if (skipped) note = skippedNoteFor(kind);

  return (
    <SetupCard
      icon={ICONS[kind]}
      label={copy.label}
      why={copy.why}
      note={note}
      granted={granted}
      busy={busy}
      buttons={buttons}
    />
  );
}

export function AppLockCard({ onSetUp }: { onSetUp: () => void }) {
  const { method, isResolving, lockUnreadable } = useBiometricAuth();
  // A resolve in flight or an unreadable lock is not "off": no button, no claim.
  const known = !isResolving && lockUnreadable === null;
  const on = known && method !== "off";
  const buttons: SetupCardButton[] =
    known && !on ? [{ label: APP_LOCK_CARD.setUpLabel, onPress: onSetUp }] : [];

  return (
    <SetupCard
      icon="lock.shield.fill"
      label={APP_LOCK_CARD.label}
      why={APP_LOCK_CARD.why}
      note={on ? APP_LOCK_CARD.onNote : null}
      granted={on}
      busy={false}
      buttons={buttons}
    />
  );
}
