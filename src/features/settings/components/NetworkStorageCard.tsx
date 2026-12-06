/**
 * NetworkStorageCard — shows total bytes the user has uploaded to the network
 * (IPFS attachments) against their tier quota. Lives on the Storage settings
 * page. Self-contained: resolves the current user + tier + usage itself.
 *
 * NOTE: this is NETWORK storage (what you uploaded to the network), distinct
 * from the on-device cache the rest of StorageScreen manages.
 */

import React, { useCallback } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { useTheme } from "@/ui/theme";
import { CardWrapper } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAlert } from "@/contexts/AlertContext";
import { useAuthUser } from "@/shared/hooks";
import {
  useSubscription,
  useStorageQuota,
  useStorageClearQueued,
  freeingUpSpace,
  STORAGE_QUOTA_BYTES,
} from "@/features/subscription";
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
  const { usedBytes, releasingBytes } = useStorageQuota(userId);
  const clearQueued = useStorageClearQueued(userId);

  // "Freeing up space" is what is TRUE, not a timer: a clear is still in this
  // phone's outbox, or the server reports marked bytes it has not released yet
  // (storage.usage `releasing_bytes`). The release runs on the server in the
  // background, a few files a minute while the storage network is slow, and
  // each file released moves the numbers here (`storage_changed`). The button
  // returns when both are settled — not after a guess of how long it takes.
  const { freeing, bytesLeft } = freeingUpSpace({ clearQueued, releasingBytes });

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

  const handleFreeSpace = useCallback(() => {
    if (!userId || usedBytes <= 0 || freeing) return;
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
  }, [userId, usedBytes, freeing, showAlert]);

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
      {freeing ? (
        <View style={styles.freeing}>
          <IconSymbol name="trash" size={14} color={theme.colors.textSecondary} />
          <Text style={[styles.freeingText, { color: theme.colors.textSecondary }]}>
            {bytesLeft !== null
              ? `Freeing up space in the background… ${formatBytes(bytesLeft)} left`
              : "Freeing up space in the background…"}
          </Text>
        </View>
      ) : (
        usedBytes > 0 && (
          <Pressable
            onPress={handleFreeSpace}
            style={({ pressed }) => [
              styles.freeButton,
              { borderColor: "#EF4444" + "55", opacity: pressed ? 0.6 : 1 },
            ]}
          >
            <IconSymbol name="trash" size={14} color="#EF4444" />
            <Text style={[styles.freeButtonText, { color: "#EF4444" }]}>Free up space</Text>
          </Pressable>
        )
      )}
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
  freeButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginTop: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
  },
  freeButtonText: { fontSize: 13, fontWeight: "600" },
  freeing: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginTop: 12,
    paddingVertical: 9,
  },
  freeingText: { fontSize: 13, fontWeight: "500" },
});
