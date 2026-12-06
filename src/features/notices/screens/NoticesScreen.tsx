/**
 * NoticesScreen
 * The informational notices, opened from the plus menu's "Notices"
 * entry. A notice with an action carries its button, which opens the Plans
 * screen on the action's tier, or the public group an AnChat notice
 * names, by the route a group link opens (`noticeActionHref`); the page records the notices it lists
 * as seen while it is open, which clears the plus button's badge. AnChat's own
 * notices are marked "From AnChat": only the admin path on the
 * server writes them, and their text is drawn as plain text. "Delete all" removes every listed notice from every device of the
 * account, after a confirmation; a notice that comes later (a new key) is listed again.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useAuthUser } from "@/shared/hooks";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader, IconSymbol } from "@/ui";
import { logger } from "@/infrastructure/logger";
import { showAlert } from "@/shared/alert";
import { useNotices } from "@/presentation/hooks/useNotices";
import { NoticesClosedFullError } from "@/core/use-cases/notices/markNoticesSeen";
import { noticeActionHref, noticesSeenIsCurrent, type Notice, type NoticeAction } from "../notices";
import { createStyles } from "./NoticesScreen.styles";

// Clears the absolute InnerGlassHeader (top:0) so the first card doesn't render under it.
const HEADER_CLEARANCE = 72;

function NoticeCard({
  notice,
  unread,
  onAction,
  styles,
}: {
  notice: Notice;
  unread: boolean;
  onAction: (action: NoticeAction) => void;
  styles: ReturnType<typeof createStyles>;
}) {
  const { theme } = useTheme();
  const accent = theme.colors.primary;
  const { action } = notice;
  const body =
    action?.kind === "plans" && action.prompt ? `${notice.body} ${action.prompt}` : notice.body;
  return (
    <View style={styles.card}>
      {notice.source === "system" && (
        <View style={styles.fromRow}>
          <Text style={styles.fromText}>From AnChat</Text>
          <IconSymbol name="checkmark.seal.fill" size={14} color={accent} />
        </View>
      )}
      <View style={styles.cardTitleRow}>
        {unread && <View style={styles.unreadDot} />}
        <Text style={styles.cardTitle} numberOfLines={2}>
          {notice.title}
        </Text>
      </View>
      <Text style={styles.cardBody}>{body}</Text>
      {action && (
        <Pressable style={styles.cta} onPress={() => onAction(action)}>
          <Text style={styles.ctaText}>{action.label}</Text>
        </Pressable>
      )}
    </View>
  );
}

export default function NoticesScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const { notices, seenKeys, resolved, markShownSeen, deleteAllListed } = useNotices(userId || "");

  // Opening the page is seeing the notices listed (the same rule as the Requests
  // page): every notice listed is marked seen, on every device of the account. Only once both reads have
  // landed; before that the list is empty and recording "nothing" would turn
  // every notice unseen again. The unread dots are judged on the set held when
  // the page opened, so they do not vanish under the user's eyes.
  const [openedWith, setOpenedWith] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (resolved) setOpenedWith(held => held ?? seenKeys);
  }, [resolved, seenKeys]);
  useEffect(() => {
    if (!resolved || noticesSeenIsCurrent(notices, seenKeys)) return;
    markShownSeen().catch(err =>
      logger.error("[Notices] recording the notices as seen failed", { err }),
    );
  }, [resolved, notices, seenKeys, markShownSeen]);

  const handleDeleteAll = useCallback(() => {
    showAlert("Delete all notices?", "The notices are removed from all your devices.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete all",
        style: "destructive",
        onPress: () => {
          deleteAllListed().catch(err => {
            if (err instanceof NoticesClosedFullError) {
              // Refused by name: more live deletes than the record holds.
              logger.warn("[Notices] notices.delete_all_refused_full", { marks: err.marks });
              showAlert(
                "Notices not deleted",
                `At most ${err.max} notices can be deleted at a time. Try again after some of them have ended.`,
              );
              return;
            }
            logger.error("[Notices] notices.delete_all_failed", { err });
            showAlert("Notices not deleted", "Try again.");
          });
        },
      },
    ]);
  }, [deleteAllListed]);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)");
  }, [router]);

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader title="Notices" onBackPress={handleBack} />
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: insets.top + HEADER_CLEARANCE },
          ]}
        >
          {notices.length === 0 ? (
            <View style={styles.emptyContainer}>
              <IconSymbol
                name="bell.fill"
                size={64}
                color={theme.colors.textSecondary}
                style={styles.emptyIcon}
              />
              <Text style={styles.emptyTitle}>No notices</Text>
              <Text style={styles.emptySubtitle}>
                News from AnChat and about your account, such as a plan about to end, will appear
                here.
              </Text>
            </View>
          ) : (
            <>
              <View style={styles.toolbar}>
                <Pressable
                  onPress={handleDeleteAll}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Delete all notices"
                >
                  <Text style={styles.deleteAllText}>Delete all</Text>
                </Pressable>
              </View>
              {notices.map(notice => (
                <NoticeCard
                  key={notice.key}
                  notice={notice}
                  // Unknown until resolved (the account's marks not read yet): no dot, never "new".
                  unread={openedWith !== null && !openedWith.has(notice.key)}
                  onAction={action => router.push(noticeActionHref(action))}
                  styles={styles}
                />
              ))}
            </>
          )}
        </ScrollView>
      </View>
    </>
  );
}
