/**
 * ChatBackgroundRow — the settings entry point for chat backgrounds.
 *
 * Self-contained: drop it into group settings and into a DM profile and it
 * resolves its own scope. It owns the picker modal, so neither host screen has
 * to carry any of that state.
 *
 * It deliberately does NOT live in the chat header. The header's `rightAction`
 * slot REPLACES the avatar (ChatHeader.tsx), so putting it there silently cost
 * the conversation avatar.
 */

import React, { useMemo, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Image } from "expo-image";

import { IconSymbol } from "@/ui";
import { useTheme } from "@/ui/theme";
import { useChatBackground } from "@/presentation/hooks/useChatBackground";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import type { Tier } from "@/features/subscription/types";

import { BackgroundPickerModal } from "./BackgroundPickerModal";
import { findBackground } from "./catalog";

interface ChatBackgroundRowProps {
  conversationId: string | undefined;
  /** GROUP shows a shared background; DM is private to the viewer. */
  scope: "DM" | "GROUP";
  /**
   * GROUP only — supplied by the host screen, which already runs
   * `useConversation`. Subscribing again from here meant a second live
   * conversation query plus a second realtime subscription on every group /
   * profile open, which is exactly the kind of duplicated work that makes a
   * screen feel slow to appear. A DM needs none of it: its background lives in
   * its own per-user row, read straight from the repository.
   */
  groupBackgroundId?: string | null;
  canManageGroup?: boolean;
  updateConversation?: (updates: { background_id: string }) => Promise<void>;
  /**
   * The viewer's tier, supplied by the host screen.
   *
   * Required on purpose. Both host screens already run `useSubscription`, and
   * resolving it again here added a THIRD tier resolve to every profile open —
   * each one an async call that can reach the network and opens its own
   * realtime subscription. That is what made the DM profile slow to appear on
   * Android. Taking it as a prop makes a silent re-resolve impossible.
   */
  tier: Tier;
  /**
   * Optional trigger renderer. Pass the host screen's own row helper so the
   * entry blends with the rows around it — UserProfileScreen's settings rows
   * look nothing like GroupProfileScreen's cards, and a shared markup would
   * clash with one of them.
   */
  renderTrigger?: (args: { open: () => void; valueLabel: string }) => React.ReactNode;
}

const noopUpdate = async () => {};

export function ChatBackgroundRow({
  conversationId,
  scope,
  groupBackgroundId = null,
  canManageGroup = false,
  updateConversation,
  tier,
  renderTrigger,
}: ChatBackgroundRowProps) {
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const [pickerOpen, setPickerOpen] = useState(false);

  const { backgroundId, canManage, setBackground } = useChatBackground({
    conversationId,
    conversationType: scope === "GROUP" ? "GROUP" : "DIRECT",
    groupBackgroundId,
    canManageGroup,
    tier,
    userId,
    updateConversation: updateConversation ?? noopUpdate,
  });

  const current = findBackground(backgroundId);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        row: {
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingVertical: 12,
          paddingHorizontal: 14,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        iconTile: {
          width: 32,
          height: 32,
          borderRadius: 8,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
          backgroundColor: `${theme.colors.primary}22`,
        },
        title: { fontSize: 15, fontWeight: "600", color: theme.colors.text },
        subtitle: { fontSize: 12, color: theme.colors.textSecondary, marginTop: 2 },
        value: { fontSize: 13, color: theme.colors.textSecondary },
      }),
    [theme],
  );

  if (!conversationId || !canManage) return null;

  const valueLabel = current?.name ?? "Default";

  return (
    <>
      {renderTrigger ? (
        renderTrigger({ open: () => setPickerOpen(true), valueLabel })
      ) : (
        <TouchableOpacity
          style={styles.row}
          onPress={() => setPickerOpen(true)}
          activeOpacity={0.7}
        >
          <View style={styles.iconTile}>
            {current ? (
              <Image
                source={current.asset}
                style={StyleSheet.absoluteFill}
                contentFit="cover"
                cachePolicy="memory-disk"
              />
            ) : (
              <IconSymbol name="photo" size={16} color={theme.colors.primary} />
            )}
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Chat Background</Text>
            <Text style={styles.subtitle}>
              {scope === "GROUP" ? "Everyone in the group sees it" : "Only you see it"}
            </Text>
          </View>
          <Text style={styles.value}>{valueLabel}</Text>
          <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
        </TouchableOpacity>
      )}

      <BackgroundPickerModal
        visible={pickerOpen}
        onClose={() => setPickerOpen(false)}
        currentId={backgroundId}
        tier={tier}
        onSelect={design => {
          void setBackground(design);
        }}
      />
    </>
  );
}
