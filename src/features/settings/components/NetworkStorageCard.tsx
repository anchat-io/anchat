/**
 * NetworkStorageCard — shows total bytes the user has uploaded to the network
 * (IPFS attachments) against their tier quota. Lives on the Storage settings
 * page. Self-contained: resolves the current user + tier + usage itself.
 *
 * NOTE: this is NETWORK storage (what you uploaded to the network), distinct
 * from the on-device cache the rest of StorageScreen manages.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { View, Text, Pressable, StyleSheet, AccessibilityInfo } from "react-native";
import { useTheme } from "@/ui/theme";
import { CardWrapper } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { Spinner } from "@/ui/motion";
import { useAlert } from "@/contexts/AlertContext";
import { useAuthUser } from "@/shared/hooks";
import {
  useSubscription,
  useStorageQuota,
  useStorageClearQueued,
  storageCardState,
  storageStatusText,
  STORAGE_QUOTA_BYTES,
} from "@/features/subscription";
import { useConnectionState } from "@/infrastructure/sync/connection/useConnectionState";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { clearAllAttachments } from "@/core/use-cases/attachments";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function NetworkStorageCard() {
  const { theme } = useTheme();
  const { showAlert } = useAlert();
  const { userId: rawUserId } = useAuthUser();
  const userId = rawUserId ?? undefined;
  const { tier } = useSubscription(userId);
  const { usedBytes, releasingBytes, releasingSinceMs } = useStorageQuota(userId);
  const clear = useStorageClearQueued(userId);
  const { state: connection } = useConnectionState();

  // "Space freed. Your files are off the network." for a moment once a
  // removal the card was showing ends — the server's own answer, never a timer
  // guessing how long the removal takes.
  const [justFinished, setJustFinished] = useState(false);
  const wasRemovingRef = useRef(false);
  useEffect(() => {
    if (releasingBytes !== null && releasingBytes > 0) {
      wasRemovingRef.current = true;
      setJustFinished(false);
    } else if (wasRemovingRef.current && releasingBytes === 0) {
      wasRemovingRef.current = false;
      setJustFinished(true);
    }
  }, [releasingBytes]);
  // Its own timer, so a new answer within the moment does not leave it shown.
  useEffect(() => {
    if (!justFinished) return;
    const t = setTimeout(() => setJustFinished(false), 5_000);
    return () => clearTimeout(t);
  }, [justFinished]);

  // What the card says is what is TRUE (storageCardState): a clear on its way
  // from this phone, refused, or the server still removing files it freed.
  // The space comes back in the server's own commit; removing the files from
  // the network goes on after it and blocks nothing.
  const { line, slot, showButton } = storageCardState({
    usedBytes,
    clearQueued: clear.queued,
    online: connection === "connected",
    clearFailed: clear.failed,
    releasingBytes,
    releasingSinceMs,
    nowMs: Date.now(),
    justFinished,
  });

  const isFree = tier === "FREE";
  const limitBytes = STORAGE_QUOTA_BYTES[tier];
  const storagePercent =
    limitBytes !== null ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;
  const storageLabel =
    limitBytes !== null
      ? `${formatBytes(usedBytes)} / ${formatBytes(limitBytes)}`
      : `${formatBytes(usedBytes)} / Unlimited`;

  const showStorageInfo = useCallback(() => {
    showAlert(
      "Stored on the network",
      "This is the copy of your sent files kept on the network — separate from the downloads on your phone. It lets people receive them and lets you restore them on a new phone, and it counts toward your plan. At the limit you can't send new files, but messages and calls keep working.",
      [{ text: "OK" }],
    );
  }, [showAlert]);

  // Each new state is said once to a screen reader, on both platforms; the
  // bytes left changing within a state are not re-announced.
  const lineKind = line?.kind;
  const lineRef = useRef(line);
  lineRef.current = line;
  useEffect(() => {
    const current = lineRef.current;
    if (current)
      AccessibilityInfo.announceForAccessibility(storageStatusText(current, formatBytes));
  }, [lineKind]);

  const handleFreeSpace = useCallback(() => {
    if (!userId || usedBytes <= 0 || clear.queued) return;
    showAlert(
      "Free up network storage?",
      "This permanently deletes the attachments you've sent from the network. The people you sent them to can no longer open them unless their device already saved a copy; the copies on this device stay. It frees your network storage and can't be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete & free space",
          style: "destructive",
          onPress: async () => {
            try {
              const infra = getLocalFirstInfra();
              await clearAllAttachments({
                db: infra.db,
                outbox: infra.outboxRepo,
                userId,
              });
              // Nothing to set: the enqueue emits `outbox_changed`, and the card
              // reads "queued" from the outbox itself.
            } catch {
              showAlert("Error", "Couldn't free up space. Please try again.");
            }
          },
        },
      ],
    );
  }, [userId, usedBytes, clear.queued, showAlert]);

  return (
    <CardWrapper style={styles.card}>
      <View style={styles.header}>
        <View style={styles.main}>
          <View style={[styles.iconSquare, { backgroundColor: theme.colors.primary + "14" }]}>
            <IconSymbol name="externaldrive.fill" size={18} color={theme.colors.primary} />
          </View>
          <View style={styles.labelRow}>
            <Text style={[styles.title, { color: theme.colors.text }]}>Network storage</Text>
            <Pressable
              onPress={showStorageInfo}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={styles.infoButton}
            >
              <IconSymbol name="info.circle" size={14} color={theme.colors.textSecondary} />
            </Pressable>
          </View>
        </View>
        <Text style={[styles.meta, { color: theme.colors.textSecondary }]}>{storageLabel}</Text>
      </View>
      <View style={styles.track}>
        <View
          style={[
            styles.fill,
            {
              width: `${storagePercent}%`,
              backgroundColor: storagePercent >= 95 ? "#EF4444" : theme.colors.primary,
            },
          ]}
        />
      </View>
      <Text style={[styles.subtext, { color: theme.colors.textSecondary }]}>
        {isFree
          ? "Attachments you've uploaded, counted against your plan. Upgrade to send larger and more."
          : "Attachments you've uploaded, counted against your plan."}
      </Text>
      {/* One place, always there and of one height, for the button and what a
          "Free up space" is doing: the card keeps its shape from the tap to
          the end, and when there is nothing to free. What is going on is said
          before the button is offered again. */}
      <View style={styles.slot}>
        {line && slot === "retry" ? (
          // The failed line says "Try again": it is the retry.
          <Pressable
            key="retry"
            onPress={handleFreeSpace}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={storageStatusText(line, formatBytes)}
            style={({ pressed }) => [styles.status, { opacity: pressed ? 0.6 : 1 }]}
          >
            <View style={styles.statusIcon} importantForAccessibility="no-hide-descendants">
              {line.kind === "done" ? (
                <IconSymbol name="checkmark.circle.fill" size={16} color={theme.colors.success} />
              ) : line.kind === "failed" || line.kind === "offline" ? (
                <IconSymbol
                  name="exclamationmark.triangle.fill"
                  size={16}
                  color={theme.colors.warning}
                />
              ) : (
                <Spinner size={16} tone="muted" />
              )}
            </View>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
              style={[styles.statusText, { color: theme.colors.textSecondary }]}
            >
              {storageStatusText(line, formatBytes)}
            </Text>
          </Pressable>
        ) : line && slot === "line" ? (
          <View
            key="line"
            accessible
            accessibilityRole="text"
            accessibilityLabel={storageStatusText(line, formatBytes)}
            style={styles.status}
          >
            <View style={styles.statusIcon} importantForAccessibility="no-hide-descendants">
              {line.kind === "done" ? (
                <IconSymbol name="checkmark.circle.fill" size={16} color={theme.colors.success} />
              ) : line.kind === "failed" || line.kind === "offline" ? (
                <IconSymbol
                  name="exclamationmark.triangle.fill"
                  size={16}
                  color={theme.colors.warning}
                />
              ) : (
                <Spinner size={16} tone="muted" />
              )}
            </View>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.85}
              style={[styles.statusText, { color: theme.colors.textSecondary }]}
            >
              {storageStatusText(line, formatBytes)}
            </Text>
          </View>
        ) : (
          // Always drawn; with nothing to free it is dimmed and takes no tap.
          <Pressable
            onPress={handleFreeSpace}
            disabled={!showButton}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityState={{ disabled: !showButton }}
            style={({ pressed }) => [
              styles.freeButton,
              {
                borderColor: "#EF4444" + "55",
                opacity: !showButton ? 0.4 : pressed ? 0.6 : 1,
              },
            ]}
          >
            <IconSymbol name="trash" size={14} color="#EF4444" />
            <Text style={[styles.freeButtonText, { color: "#EF4444" }]}>Free up space</Text>
          </Pressable>
        )}
      </View>
    </CardWrapper>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: 6, padding: 14 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 10,
  },
  main: { flexDirection: "row", alignItems: "center", gap: 12 },
  iconSquare: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  labelRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  title: { fontSize: 15, fontWeight: "600" },
  infoButton: { padding: 2 },
  meta: { fontSize: 12, fontWeight: "500" },
  track: {
    height: 6,
    borderRadius: 3,
    backgroundColor: "rgba(255,255,255,0.08)",
    overflow: "hidden",
  },
  fill: { height: "100%", borderRadius: 3 },
  subtext: { fontSize: 12, marginTop: 8 },
  // The button's place, always there: the status line takes the same height.
  slot: { marginTop: 10, height: 36 },
  status: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 },
  freeButton: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 10,
    borderWidth: 1,
  },
  freeButtonText: { fontSize: 13, fontWeight: "600" },
  statusIcon: { width: 20, alignItems: "center", justifyContent: "center" },
  statusText: { flex: 1, fontSize: 13, fontWeight: "500" },
});
