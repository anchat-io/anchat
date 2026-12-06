/**
 * "A new device joined your account" — over the whole app, until answered.
 *
 * A device joins only when another device of the account approves it, or by a
 * recovery with the 6 recovery words after a 24-hour wait. Both are
 * legitimate — and both are what an attacker holding the phrase and the words,
 * or an unlocked phone, would do — so every device the owner did not add from
 * THIS phone is still announced here, until answered. A red
 * dot on a settings row does not guarantee it — it waits for someone to open
 * settings. This does not wait: it stands over every screen, on every launch,
 * until the owner either says "that was me" or goes to remove the device.
 *
 * It steps aside only on the device list itself, which is where "remove it"
 * happens and where the same warning is already written out in full.
 */

import React from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { usePathname } from "expo-router";

import { useTheme } from "@/ui/theme";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { usePendingDevices } from "@/presentation/hooks/usePendingDeviceAlert";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { acknowledgeNewDevices } from "@/core/use-cases/deviceIdentity/acknowledgeNewDevices";

const DEVICE_LIST_ROUTE = "/settings/my-devices";

export function NewDeviceAlert(): React.ReactElement | null {
  // A removal in progress does not answer the question:
  // the alert stays until the removing link lands, and says how far it got.
  const pending = usePendingDevices();
  const pathname = usePathname();
  const router = useGuardedRouter();
  const { theme } = useTheme();

  if (pending.length === 0 || pathname === DEVICE_LIST_ROUTE) return null;
  // A device still on the account is the urgent case: it can read new
  // messages, and removing it is the answer. One already removed — by
  // something other than this phone — can no longer read, but could while it
  // was there, and only the owner can say whether that was them.
  const listed = pending.filter(d => d.listed).length;
  const gone = pending.length - listed;
  // Approved here by code, listed under a key the code never confirmed. No "That was me": the owner's answer was for a different
  // key. Removal is the only way out of it.
  const contested = pending.filter(d => d.contested && d.listed).length;
  // "That was me" vouches only for devices the owner is not removing, and
  // never for a contested one.
  const vouchable = pending.filter(d => !d.contested && d.removal === "none");
  const sending = pending.filter(d => d.removal === "sending").length;
  const stalled = pending.filter(d => d.removal === "stalled").length;
  const unknown = pending.some(d => d.removal === "unknown");
  const removalLine = unknown
    ? "Couldn't check whether a removal you started is still on its way."
    : stalled > 0
      ? stalled === 1
        ? "A removal you started has not gone through yet. Until it does, that device can still read your new messages."
        : `${stalled} removals you started have not gone through yet. Until they do, those devices can still read your new messages.`
      : sending > 0
        ? sending === 1
          ? "A removal you started is waiting for your account to confirm it."
          : `${sending} removals you started are waiting for your account to confirm them.`
        : null;

  const confirm = () => {
    const { userId } = authStore.getState();
    if (!userId) return;
    const infra = getLocalFirstInfra();
    acknowledgeNewDevices(
      userId,
      vouchable.map(d => d.deviceId),
      { db: infra.db, ownRoster: infra.ownRosterRepo },
    ).catch(err =>
      // The alert stays up — the answer did not land, and pretending it did
      // would hide the one warning that matters.
      logger.warn("newDeviceAlert.acknowledge_failed", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  };

  const c = theme.colors;
  return (
    <LockAwareModal transparent animationType="fade" visible statusBarTranslucent>
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.error }]}>
          {contested > 0 ? (
            <>
              <Text style={[styles.title, { color: c.error }]}>
                {contested === 1
                  ? "A device you approved is listed with a different key"
                  : `${contested} devices you approved are listed with a different key`}
              </Text>
              <Text style={[styles.body, { color: c.text }]}>
                You approved it on this phone by its code, but your account lists it with a key that
                code did not confirm. It may not be the phone you were holding. Remove it now: it
                can read your new messages.
              </Text>
              <TouchableOpacity
                style={[styles.primary, { borderColor: c.error }]}
                onPress={() => router.push(DEVICE_LIST_ROUTE)}
                activeOpacity={0.7}
              >
                <Text style={[styles.primaryText, { color: c.error }]}>Review and remove</Text>
              </TouchableOpacity>
            </>
          ) : listed > 0 ? (
            <>
              <Text style={[styles.title, { color: c.error }]}>
                {listed === 1
                  ? "A new device joined your account"
                  : `${listed} new devices joined your account`}
              </Text>
              <Text style={[styles.body, { color: c.text }]}>
                It was approved on another of your devices, or added by a recovery — not from this
                phone. That is expected if you just signed in somewhere else. If you did not, remove
                it now: it can read your new messages.
                {gone > 0
                  ? gone === 1
                    ? " Another device was added and has since been removed."
                    : ` ${gone} other devices were added and have since been removed.`
                  : ""}
              </Text>
              <TouchableOpacity
                style={[styles.primary, { borderColor: c.error }]}
                onPress={() => router.push(DEVICE_LIST_ROUTE)}
                activeOpacity={0.7}
              >
                <Text style={[styles.primaryText, { color: c.error }]}>Review and remove</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={[styles.title, { color: c.error }]}>
                {gone === 1
                  ? "A device was added to your account and later removed"
                  : `${gone} devices were added to your account and later removed`}
              </Text>
              <Text style={[styles.body, { color: c.text }]}>
                It was added and removed, but not from this phone. It no longer receives new
                messages, but it could read them while it was there. If this was not you, someone
                else has used one of your devices, or your recovery phrase and recovery words.
              </Text>
              {vouchable.length === 0 ? (
                // Nothing here to vouch for (a removal of it is still on its
                // way): the device list is the way out, never a dead end.
                <TouchableOpacity
                  style={[styles.primary, { borderColor: c.error }]}
                  onPress={() => router.push(DEVICE_LIST_ROUTE)}
                  activeOpacity={0.7}
                >
                  <Text style={[styles.primaryText, { color: c.error }]}>Review</Text>
                </TouchableOpacity>
              ) : null}
            </>
          )}
          {removalLine ? <Text style={[styles.body, { color: c.text }]}>{removalLine}</Text> : null}
          {contested === 0 && vouchable.length > 0 ? (
            <TouchableOpacity style={styles.secondary} onPress={confirm} activeOpacity={0.7}>
              <Text style={[styles.secondaryText, { color: c.textSecondary }]}>That was me</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
    </LockAwareModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 24,
    backgroundColor: "rgba(0,0,0,0.72)",
  },
  card: { borderRadius: 16, borderWidth: 1, padding: 20 },
  title: { fontSize: 18, fontWeight: "700", marginBottom: 10 },
  body: { fontSize: 15, lineHeight: 21, marginBottom: 20 },
  primary: { borderWidth: 1, borderRadius: 12, paddingVertical: 12, alignItems: "center" },
  primaryText: { fontSize: 16, fontWeight: "600" },
  secondary: { paddingVertical: 12, alignItems: "center", marginTop: 6 },
  secondaryText: { fontSize: 15 },
});
