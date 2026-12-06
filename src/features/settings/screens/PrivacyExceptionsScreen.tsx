/**
 * PrivacyExceptionsScreen — the conversations where this user has lifted a
 * privacy protection they have switched on account-wide.
 *
 * ── WHY THIS IS THE PRIMARY SURFACE ─────────────────────────────────────────
 *
 * An exception REMOVES protection, so "where am I exposed?" has to be
 * answerable at any moment — and that needs one list. A toggle living inside
 * each conversation could grant exceptions but could never answer the question:
 * you would have to open every conversation to find out. So the list is where
 * exceptions are both granted and reviewed, and there is deliberately no second
 * place that writes this state.
 *
 * ── WHY ADD/REMOVE AND NOT A SWITCH PER CONVERSATION ────────────────────────
 *
 * The list shows ONLY the exceptions. A screen of every conversation with a
 * switch beside it would bury the two that matter under thirty that do not, and
 * the whole point is that the list IS the answer — nothing in it that is not an
 * exposure. Granting is also a deliberate act rather than a flick: it should
 * cost a tap and a sentence explaining what becomes visible.
 *
 * ── WHERE THE CONFIRMATION GOES ─────────────────────────────────────────────
 *
 * On ADD, not on remove. The instinct is to confirm the destructive-looking
 * action, but here it is inverted: adding an exception takes protection away,
 * removing one gives it back. Guarding the safe direction would train people to
 * dismiss the dialog that matters.
 *
 * One component serves every feature. They differ in copy, in which flag they
 * write and — for Wallet Cloak — in which conversations can be chosen, never in
 * behaviour, and a second copy would be a second place for them to drift.
 */

import React, { useCallback, useMemo, useState } from "react";
import { View, Text, FlatList, Pressable, Keyboard } from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useTheme } from "@/ui/theme";
import { showAlert } from "@/shared/alert";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { UserAvatar, InnerGlassHeader, AppModal } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useAuthUser } from "@/shared/hooks";
import { useSummaries } from "@/presentation/hooks";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { usePrivacyExceptions } from "@/presentation/hooks/usePrivacyExceptions";
import {
  EXCEPTION_FLAG_COLUMN,
  type PrivacyExceptionFlag,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { createStyles } from "./PrivacyExceptionsScreen.styles";
import { peerDisplayName, verifiedHandle } from "@/shared/formatters/userDisplay";

const HEADER_CLEARANCE = 64;

type PrivacyExceptionFeature = "ghostTrail" | "voiceMask" | "walletCloak";

interface Row {
  id: string;
  name: string;
  sub: string;
  avatarUrl?: string | null;
  userId?: string;
  encryptionKey?: string;
  isCustomAvatar: boolean;
  isGroup: boolean;
}

const COPY: Record<
  PrivacyExceptionFeature,
  { title: string; blurb: string; empty: string; confirm: string }
> = {
  ghostTrail: {
    title: "Ghost Trail exceptions",
    blurb:
      "Ghost Trail hides you everywhere except in these conversations. Your online status and last seen stay hidden even here.",
    empty: "Ghost Trail applies everywhere",
    // Says what is disclosed, not "turn Ghost Trail off". Someone reading the
    // second would reasonably assume it covers everything, and it does not.
    confirm:
      "In this conversation they will see when you have read, find you in mentions, and see you in the member list.\n\nYour online status and last seen stay hidden.",
  },
  voiceMask: {
    title: "Voice Mask exceptions",
    blurb: "Voice Mask applies everywhere except in these conversations.",
    empty: "Voice Mask applies everywhere",
    confirm: "Voice messages you record in this conversation will not be masked.",
  },
  walletCloak: {
    title: "Wallet Cloak exceptions",
    blurb:
      "Wallet Cloak keeps you out of your friends' send-crypto list, except for the people in these chats.",
    empty: "Wallet Cloak applies to every friend",
    // Says plainly what they gain, and what an exception can never undo.
    confirm:
      "This friend will see you in their send-crypto list, with your wallet address.\n\nOnce they have your address, removing the exception later does not make them forget it.",
  },
};

/** Where an exception to this feature can be granted. Only a friend can send crypto. */
const ALLOWS: Record<PrivacyExceptionFeature, (conversationType: string) => boolean> = {
  ghostTrail: type => type !== "CHANNEL",
  voiceMask: type => type !== "CHANNEL",
  walletCloak: type => type === "DIRECT",
};

const FLAG: Record<PrivacyExceptionFeature, PrivacyExceptionFlag> = {
  ghostTrail: "ghostTrailExempt",
  voiceMask: "voiceMaskExempt",
  walletCloak: "walletCloakExempt",
};

export function PrivacyExceptionsScreen({ feature }: { feature: PrivacyExceptionFeature }) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const copy = COPY[feature];
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const { summaries, loading } = useSummaries({ userId: userId || "" });
  const { exceptions, setException } = usePrivacyExceptions(userId);

  const isOn = useCallback(
    (conversationId: string) => {
      return !!exceptions.get(conversationId)?.[EXCEPTION_FLAG_COLUMN[FLAG[feature]]];
    },
    [exceptions, feature],
  );

  // A custom avatar is encrypted, so UserAvatar refuses to fetch it without the
  // key and rightly says so. Groups carry their own avatar and take none.
  const named = useMemo(
    () =>
      summaries
        // A room is never listed. The group is the unit of the
        // decision and covers General and every room of it, including rooms made
        // later, so a room row would be a second way to say the same thing — and
        // the one thing it could never say is the member-list half, which belongs
        // to the group. Rooms also came through here reading "Private group",
        // named after themselves, with nothing to say which group they were in.
        // Wallet Cloak goes further: only a DIRECT chat, since only a friend can
        // send you crypto.
        .filter(s => ALLOWS[feature](s.conversation.conversation_type))
        .map(s => {
          const isGroup = s.conversation.conversation_type !== "DIRECT";
          const info = isGroup ? undefined : resolveUserAvatarInfo(s.otherUser);
          return {
            id: s.conversation.conversation_id,
            name: s.conversation.name || peerDisplayName(s.otherUser),
            avatarUrl: isGroup ? s.conversation.avatar_url : s.otherUser?.profile_picture_url,
            // Second line, as the friend picker has: a handle where one exists,
            // otherwise what the thing IS. A public group has a slug people can
            // actually reach it by; a private one has nothing to show, and
            // inventing a placeholder handle would suggest it does.
            sub: isGroup
              ? s.conversation.is_public && s.conversation.slug
                ? `@${s.conversation.slug}`
                : "Private group"
              : (verifiedHandle(s.otherUser) ?? ""),
            userId: isGroup ? userId || undefined : s.otherUser?.user_id,
            encryptionKey: info?.encryptionKey,
            isCustomAvatar: !!info?.isCustom,
            isGroup,
          };
        })
        .filter(r => !!r.id) as Row[],
    [summaries, userId, feature],
  );

  const excepted = useMemo(() => named.filter(r => isOn(r.id)), [named, isOn]);
  const addable = useMemo(() => {
    const rest = named.filter(r => !isOn(r.id));
    const q = query.trim().toLowerCase();
    return q ? rest.filter(r => r.name.toLowerCase().includes(q)) : rest;
  }, [named, isOn, query]);

  const write = useCallback(
    async (conversationId: string, next: boolean) => {
      try {
        // Only this screen's flag: the row also holds other features'
        // exceptions, and they are merged, never restated.
        await setException(conversationId, FLAG[feature], next);
      } catch (err) {
        // A failed write must be SEEN: silence would leave someone believing
        // they had lifted — or restored — a protection that never changed.
        showAlert(
          "Couldn't save",
          formatUserError(
            humanizeError(err, {
              message: "Couldn't save that change. Try again.",
              code: "PRIV-001",
              retryable: true,
            }),
          ),
        );
      }
    },
    [feature, setException],
  );

  const closePicker = useCallback(() => {
    setPicking(false);
    setQuery("");
    setSelected(new Set());
  }, []);

  const toggleSelected = useCallback((id: string) => {
    // The friend picker does this too: once you are choosing rows you are done
    // typing, and a keyboard covering half the list makes the next choice worse.
    Keyboard.dismiss();
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const confirmAdd = useCallback(() => {
    const ids = [...selected];
    if (ids.length === 0) return;
    const title = ids.length === 1 ? "Add this exception?" : `Add ${ids.length} exceptions?`;
    closePicker();
    // Asked ONCE for the whole selection, and asked on ADD rather than remove:
    // adding takes protection away, removing gives it back. Guarding the safe
    // direction would train people to dismiss the dialog that matters.
    // A group carries its rooms with it, and someone choosing a group
    // has to be told that before they choose it — the rooms are where the group
    // actually talks, and they are not on the screen to be seen.
    const anyGroup = ids.some(id => named.find(r => r.id === id)?.isGroup);
    const body = anyGroup
      ? `${copy.confirm}\n\nA group covers its rooms as well, including rooms made later.`
      : copy.confirm;
    showAlert(title, body, [
      { text: "Cancel", style: "cancel" },
      {
        text: ids.length === 1 ? "Add exception" : "Add exceptions",
        onPress: () => {
          void (async () => {
            for (const id of ids) await write(id, true);
          })();
        },
      },
    ]);
  }, [selected, copy.confirm, write, closePicker, named]);

  const renderRow = (
    item: Row,
    trailing: React.ReactNode,
    onPress?: () => void,
    isSelected?: boolean,
  ) => (
    <Pressable
      style={[
        styles.row,
        { backgroundColor: isSelected ? "rgba(0, 206, 209, 0.1)" : "transparent" },
      ]}
      onPress={onPress}
      disabled={!onPress}
    >
      <UserAvatar
        size="medium"
        // Square for groups, round for people — the same distinction the chat
        // list draws, so a group reads as a group in both places.
        variant={item.isGroup ? "rounded" : "circular"}
        displayName={item.name}
        avatarUrl={item.avatarUrl}
        userId={item.userId}
        encryptionKey={item.encryptionKey}
        isUserAvatar={item.isCustomAvatar}
        isGroupAvatar={item.isGroup}
      />
      <View style={styles.rowInfo}>
        <Text style={styles.rowName} numberOfLines={1}>
          {item.name}
        </Text>
        {!!item.sub && (
          <Text style={styles.rowSub} numberOfLines={1}>
            {item.sub}
          </Text>
        )}
      </View>
      {trailing}
    </Pressable>
  );

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.container}>
        <InnerGlassHeader
          title={copy.title}
          onBackPress={() => {
            if (router.canGoBack()) router.back();
            else router.replace("/(tabs)");
          }}
        />

        {loading && summaries.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={styles.loadingText}>Loading...</Text>
          </View>
        ) : (
          <FlatList
            data={excepted}
            keyExtractor={item => item.id}
            contentContainerStyle={[styles.content, { paddingTop: insets.top + HEADER_CLEARANCE }]}
            showsVerticalScrollIndicator={false}
            ListHeaderComponent={
              <>
                <Text style={styles.blurb}>{copy.blurb}</Text>
                <Pressable
                  style={styles.addButton}
                  onPress={() => setPicking(true)}
                  disabled={addable.length === 0}
                >
                  <IconSymbol name="plus" size={16} color={theme.colors.primary} />
                  <Text style={[styles.addLabel, { color: theme.colors.primary }]}>
                    Add exception
                  </Text>
                </Pressable>
              </>
            }
            ListEmptyComponent={
              <View style={styles.emptyInline}>
                <IconSymbol
                  name="checkmark.circle.fill"
                  size={48}
                  color={theme.colors.textSecondary}
                />
                <Text style={styles.emptyText}>{copy.empty}</Text>
              </View>
            }
            renderItem={({ item }) =>
              renderRow(
                item,
                <Pressable onPress={() => void write(item.id, false)} hitSlop={8}>
                  <Text style={styles.removeLabel}>Remove</Text>
                </Pressable>,
              )
            }
          />
        )}

        <AppModal visible={picking} onClose={closePicker} title="Add exception">
          <View style={styles.modalContainer}>
            <View style={styles.searchBox}>
              <View style={[styles.searchInputRow, { borderColor: theme.colors.border }]}>
                <PrivateTextInput
                  style={[styles.searchInput, { color: theme.colors.text }]}
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search conversations..."
                  placeholderTextColor={theme.colors.textSecondary}
                  autoCapitalize="none"
                  noSuggestions
                />
                {query.length > 0 && (
                  <Pressable onPress={() => setQuery("")} hitSlop={12}>
                    <IconSymbol name="xmark" size={16} color={theme.colors.textSecondary} />
                  </Pressable>
                )}
              </View>
            </View>
            <FlatList
              data={addable}
              keyExtractor={item => item.id}
              contentContainerStyle={styles.listContent}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              ListEmptyComponent={
                <View style={styles.modalEmpty}>
                  <IconSymbol name="magnifyingglass" size={48} color={theme.colors.textSecondary} />
                  <Text style={[styles.emptyText, { marginTop: 16 }]}>
                    {query.trim() ? "No conversations match" : "Every conversation already has one"}
                  </Text>
                </View>
              }
              renderItem={({ item }) =>
                renderRow(
                  item,
                  selected.has(item.id) ? (
                    <View style={styles.selectedIndicator}>
                      <View style={styles.checkmarkCircle}>
                        <IconSymbol name="checkmark" size={14} color="#000000" />
                      </View>
                    </View>
                  ) : null,
                  () => toggleSelected(item.id),
                  selected.has(item.id),
                )
              }
            />
            <View
              style={[
                styles.footer,
                {
                  backgroundColor: theme.colors.background,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <Pressable
                style={[
                  styles.ctaButton,
                  { backgroundColor: theme.colors.primary },
                  selected.size === 0 && styles.ctaButtonDisabled,
                ]}
                onPress={confirmAdd}
                disabled={selected.size === 0}
              >
                <Text style={styles.ctaText}>
                  {selected.size > 1 ? `Add ${selected.size} exceptions` : "Add exception"}
                </Text>
              </Pressable>
            </View>
          </View>
        </AppModal>
      </View>
    </>
  );
}
