/**
 * RoomManagement Component
 * UI for creating, editing, and deleting rooms within a group
 * Used in the group info/settings page
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import type { RoomWithConversation as GroupRoomWithConversation } from "@/data/repositories/ParticipantRoomRepositories";
import React, { useCallback, useMemo, useState } from "react";
import {
  Dimensions,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";
import { showAlert } from "@/shared/alert";
import { AppModal } from "@/ui/AppModal";
import { AllListPage } from "@/ui/AllListPage";
// Animation imports removed - using instant display
import * as Haptics from "expo-haptics";
import { ListActionButton } from "@/ui/ListActionButton";
import { createStyles } from "./RoomManagement.styles";
import { roomSaveFailure } from "./roomSaveFailure";
import { postingAdminsOnlyOnCreate } from "@/shared/roomPosting";
import { EMOJI_CATEGORIES, ALL_EMOJIS, EMOJI_KEYWORDS } from "@/ui/emojiCatalog";

interface RoomManagementProps {
  rooms: GroupRoomWithConversation[];
  /** `postingAdminsOnly` 1: the room is born read only (`canSetReadOnly` alone). */
  onCreateRoom: (
    name: string,
    emoji?: string,
    description?: string,
    postingAdminsOnly?: 0 | 1,
  ) => Promise<void>;
  onUpdateRoom: (
    roomId: string,
    updates: { name?: string; emoji?: string; description?: string; posting_admins_only?: 0 | 1 },
  ) => Promise<void>;
  onDeleteRoom: (roomId: string) => Promise<void>;
  onReorderRooms?: (roomIds: string[]) => Promise<void>;
  onRoomPress?: (room: GroupRoomWithConversation) => void;
  isAdmin?: boolean;
  /**
   * Whether the new-room and edit sheets offer who may post (read only for members): a
   * PUBLIC group's rooms only — a private group's signed state holds no such
   * rule. Shown to whoever may edit rooms (`isAdmin`) and no one else.
   */
  canSetReadOnly?: boolean;
  isLoading?: boolean;
}

/** The first five rooms, then "See all N" opening a page of its own. */
const PREVIEW_ROOMS = 5;

export interface RoomManagementParts {
  /** The Rooms tab: the first rooms, "See all N", the empty state and the create/edit sheet. */
  panel: React.ReactNode;
  /**
   * The full-screen Rooms page while it is open, else null. The caller draws it over the
   * whole screen (an absolute view), as the Members page: the sheets above stay this hook's.
   */
  page: React.ReactNode;
}

export function useRoomManagement({
  rooms,
  onCreateRoom,
  onUpdateRoom,
  onDeleteRoom,
  onReorderRooms: _onReorderRooms,
  onRoomPress,
  isAdmin = false,
  canSetReadOnly = false,
  isLoading: _isLoading = false,
  background,
}: RoomManagementProps & { background: string }): RoomManagementParts {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [allOpen, setAllOpen] = useState(false);
  const [query, setQuery] = useState("");
  const closeAll = useCallback(() => {
    setAllOpen(false);
    setQuery("");
  }, []);

  // Calculate emoji button size to fit 7 per row on all devices
  const screenWidth = Dimensions.get("window").width;
  const EMOJIS_PER_ROW = 7;
  const GAP = 8;
  const SHEET_PADDING = 20 * 2; // sheetContent paddingHorizontal
  const GRID_PADDING = 12 * 2; // emojiGridContainer padding
  const availableWidth = screenWidth - SHEET_PADDING - GRID_PADDING;
  const emojiButtonSize = Math.floor(
    (availableWidth - GAP * (EMOJIS_PER_ROW - 1)) / EMOJIS_PER_ROW,
  );

  // Create/edit modal visibility (declarative — AppModal is a screen-bound RN
  // <Modal>, not the old actions-sheet portal).
  const [sheetVisible, setSheetVisible] = useState(false);

  // Form state
  const [roomName, setRoomName] = useState("");
  const [roomDescription, setRoomDescription] = useState("");
  const [selectedEmoji, setSelectedEmoji] = useState<string | undefined>(undefined);
  const [editingRoom, setEditingRoom] = useState<GroupRoomWithConversation | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [emojiSearch, setEmojiSearch] = useState("");

  // Emoji grid as SECTIONS so we can render visible category headers.
  // No search → one section per category (with a header). Searching → a single
  // flat, header-less section of the filtered results.
  const emojiSections = useMemo<{ name: string | null; emojis: string[] }[]>(() => {
    const query = emojiSearch.trim().toLowerCase();
    if (!query) return EMOJI_CATEGORIES.map(c => ({ name: c.name, emojis: c.emojis }));
    const filtered = ALL_EMOJIS.filter(e => (EMOJI_KEYWORDS[e] ?? []).some(k => k.includes(query)));
    return filtered.length > 0 ? [{ name: null, emojis: filtered }] : [];
  }, [emojiSearch]);

  // Reset form
  const resetForm = useCallback(() => {
    setRoomName("");
    setRoomDescription("");
    setSelectedEmoji(undefined);
    setEditingRoom(null);
    setReadOnly(false);
    setIsSubmitting(false);
    setEmojiSearch("");
  }, []);

  // Open sheet for creating
  const handleAddRoom = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    resetForm();
    setSheetVisible(true);
  }, [resetForm]);

  // Open sheet for editing
  const handleEditRoom = useCallback((room: GroupRoomWithConversation) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setRoomName(room.name);
    setRoomDescription(room.description || "");
    setSelectedEmoji(room.emoji ?? undefined);
    setEditingRoom(room);
    setReadOnly(room.posting_admins_only === 1);
    setSheetVisible(true);
  }, []);

  // Cancel
  const handleCancel = useCallback(() => {
    Keyboard.dismiss();
    setSheetVisible(false);
    resetForm();
  }, [resetForm]);

  // Create or update room
  const handleSubmit = useCallback(async () => {
    if (!roomName.trim() || isSubmitting) return;

    setIsSubmitting(true);
    Keyboard.dismiss();

    try {
      if (editingRoom) {
        // Who may post is sent only when it changed: an edit of the name alone
        // decides nothing about it.
        const postingChanged =
          canSetReadOnly && readOnly !== (editingRoom.posting_admins_only === 1);
        await onUpdateRoom(editingRoom.room_id, {
          name: roomName.trim(),
          emoji: selectedEmoji,
          description: roomDescription.trim() || undefined,
          ...(postingChanged ? { posting_admins_only: readOnly ? 1 : 0 } : {}),
        });
      } else {
        // Born read only in the create itself, never switched after it.
        await onCreateRoom(
          roomName.trim(),
          selectedEmoji,
          roomDescription.trim() || undefined,
          postingAdminsOnlyOnCreate(canSetReadOnly, readOnly),
        );
      }
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setSheetVisible(false);
      resetForm();
    } catch (error) {
      console.error("[RoomManagement] Error saving room:", error);
      const failure = roomSaveFailure(error);
      showAlert(failure.title, failure.message);
      setIsSubmitting(false);
    }
  }, [
    roomName,
    roomDescription,
    selectedEmoji,
    editingRoom,
    readOnly,
    canSetReadOnly,
    isSubmitting,
    onCreateRoom,
    onUpdateRoom,
    resetForm,
  ]);

  const handleDeleteRoom = useCallback(
    (room: GroupRoomWithConversation) => {
      showAlert(
        "Delete Room",
        `Are you sure you want to delete "${room.name}"? All messages in this room will be permanently deleted.`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: async () => {
              try {
                await onDeleteRoom(room.room_id);
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
              } catch (error) {
                console.error("[RoomManagement] Error deleting room:", error);
                showAlert("Error", "Failed to delete room. Please try again.");
              }
            },
          },
        ],
      );
    },
    [onDeleteRoom],
  );

  const handleRoomPress = useCallback(
    (room: GroupRoomWithConversation) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      onRoomPress?.(room);
    },
    [onRoomPress],
  );

  const handleManageRoom = useCallback(
    (room: GroupRoomWithConversation) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      showAlert(room.name, undefined, [
        { text: "Edit", onPress: () => handleEditRoom(room) },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => handleDeleteRoom(room),
        },
        { text: "Cancel", style: "cancel" },
      ]);
    },
    [handleEditRoom, handleDeleteRoom],
  );

  // A plain row with a hairline under it, as the Members tab's: no card, no
  // glass, no background.
  const renderRoomItem = (room: GroupRoomWithConversation) => (
    <Pressable key={room.room_id} onPress={() => handleRoomPress(room)}>
      <View style={[styles.roomItem, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.roomInfo}>
          <Text style={styles.roomEmoji}>{room.emoji || "💬"}</Text>
          <View style={styles.roomTextContainer}>
            <Text style={[styles.roomName, { color: theme.colors.text }]}>{room.name}</Text>
            {room.description && (
              <Text style={[styles.roomDescription, { color: theme.colors.textSecondary }]}>
                {room.description}
              </Text>
            )}
          </View>
        </View>

        {isAdmin && (
          <TouchableOpacity onPress={() => handleManageRoom(room)} style={styles.actionButton}>
            <IconSymbol name="gearshape" size={20} color={theme.colors.textSecondary} />
          </TouchableOpacity>
        )}
      </View>
    </Pressable>
  );

  const needle = query.trim().toLowerCase();
  const pageRooms =
    needle === "" ? rooms : rooms.filter(room => room.name.toLowerCase().includes(needle));

  const canSubmit = roomName.trim().length > 0 && !isSubmitting;

  const panel = (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={[styles.sectionTitle, { color: theme.colors.textSecondary }]}>ROOMS</Text>
        {isAdmin && <ListActionButton label="Add Room" icon="plus" onPress={handleAddRoom} />}
      </View>

      {rooms.length === 0 ? (
        <View style={styles.emptyState}>
          <IconSymbol name="message" size={40} color={theme.colors.textSecondary} />
          <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
            No rooms yet
          </Text>
          {isAdmin && (
            <Text style={[styles.emptySubtext, { color: theme.colors.textSecondary }]}>
              Create rooms to organize conversations
            </Text>
          )}
        </View>
      ) : (
        <View style={styles.roomsList}>
          {rooms.slice(0, PREVIEW_ROOMS).map(renderRoomItem)}
          {rooms.length > PREVIEW_ROOMS ? (
            <ListActionButton
              wide
              label={`See all ${rooms.length}`}
              icon="chevron.right"
              onPress={() => setAllOpen(true)}
            />
          ) : null}
        </View>
      )}

      {/* Create/Edit Room modal */}
      <AppModal visible={sheetVisible} onClose={handleCancel}>
        <View style={styles.sheetContent}>
          {/* Header with Cancel and Create buttons */}
          <View style={styles.sheetHeader}>
            <TouchableOpacity onPress={handleCancel} style={styles.sheetHeaderButton}>
              <Text style={styles.sheetHeaderButtonText}>Cancel</Text>
            </TouchableOpacity>

            <Text style={styles.sheetTitle}>{editingRoom ? "Edit Room" : "New Room"}</Text>

            <TouchableOpacity
              onPress={handleSubmit}
              disabled={!canSubmit}
              style={[
                styles.sheetHeaderButton,
                canSubmit && styles.sheetHeaderButtonPrimary,
                !canSubmit && { opacity: 0.5 },
              ]}
            >
              <Text
                style={
                  canSubmit ? styles.sheetHeaderButtonTextPrimary : styles.sheetHeaderButtonText
                }
              >
                {editingRoom ? "Save" : "Create"}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Room Name Input */}
          <View style={styles.inputSection}>
            <Text style={styles.inputLabelText}>Room Name</Text>
            <PrivateTextInput
              value={roomName}
              onChangeText={setRoomName}
              placeholder="Enter room name"
              placeholderTextColor={theme.colors.textSecondary}
              autoFocus={true}
              style={styles.sheetTextInput}
              returnKeyType="next"
            />
          </View>

          {/* Description Input */}
          <View style={styles.inputSectionLarge}>
            <Text style={styles.inputLabelText}>Description (Optional)</Text>
            <PrivateTextInput
              value={roomDescription}
              onChangeText={setRoomDescription}
              placeholder="Add a description"
              placeholderTextColor={theme.colors.textSecondary}
              multiline
              numberOfLines={2}
              maxLength={30}
              style={styles.sheetTextArea}
            />
          </View>

          {canSetReadOnly ? (
            <View style={styles.readOnlyRow}>
              <View style={styles.readOnlyText}>
                <Text style={[styles.readOnlyLabel, { color: theme.colors.text }]}>Read only</Text>
                <Text style={[styles.readOnlyInfo, { color: theme.colors.textSecondary }]}>
                  Only the owner and admins can post. Members can read and react.
                </Text>
              </View>
              <Switch
                value={readOnly}
                onValueChange={setReadOnly}
                trackColor={{
                  false: Platform.OS === "android" ? "#555" : theme.colors.border,
                  true: theme.colors.primary,
                }}
                thumbColor={
                  Platform.OS === "android" ? (readOnly ? "#FFFFFF" : "#CCCCCC") : undefined
                }
                ios_backgroundColor={theme.colors.border}
              />
            </View>
          ) : null}

          {/* Emoji Section */}
          <View style={styles.emojiSection}>
            <Text style={styles.inputLabelText}>Select Room Icon</Text>

            {/* Emoji Search Bar */}
            <View style={styles.emojiSearchBar}>
              <IconSymbol name="magnifyingglass" size={16} color={theme.colors.textSecondary} />
              <PrivateTextInput
                value={emojiSearch}
                onChangeText={setEmojiSearch}
                placeholder="Search emojis..."
                placeholderTextColor={theme.colors.textSecondary}
                style={styles.emojiSearchInput}
              />
              {emojiSearch.length > 0 && (
                <TouchableOpacity onPress={() => setEmojiSearch("")}>
                  <IconSymbol
                    name="xmark.circle.fill"
                    size={18}
                    color={theme.colors.textSecondary}
                  />
                </TouchableOpacity>
              )}
            </View>

            {/* Emoji Grid with Scroll */}
            <View style={styles.emojiGridContainer}>
              <ScrollView
                keyboardShouldPersistTaps="always"
                showsVerticalScrollIndicator={true}
                persistentScrollbar={true}
                indicatorStyle="white"
              >
                {emojiSections.map((section, sectionIndex) => (
                  <View key={section.name ?? `results-${sectionIndex}`}>
                    {section.name ? (
                      <Text style={styles.emojiCategoryHeader}>{section.name}</Text>
                    ) : null}
                    <View style={styles.emojiGridWrap}>
                      {section.emojis.map(emoji => (
                        <TouchableOpacity
                          key={emoji}
                          onPress={() => {
                            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                            setSelectedEmoji(prev => (prev === emoji ? undefined : emoji));
                          }}
                          style={[
                            styles.emojiButton,
                            { width: emojiButtonSize, height: emojiButtonSize },
                            selectedEmoji === emoji && styles.emojiButtonSelected,
                          ]}
                        >
                          <Text style={styles.emojiFontSize}>{emoji}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                ))}
                {emojiSections.length === 0 && (
                  <View style={styles.noEmojisContainer}>
                    <Text style={styles.noEmojisText}>No emojis found</Text>
                  </View>
                )}
              </ScrollView>
            </View>
          </View>
        </View>
      </AppModal>
    </View>
  );

  const page = allOpen ? (
    <AllListPage
      title={`Rooms (${rooms.length})`}
      searchPlaceholder="Search rooms..."
      query={query}
      onQueryChange={setQuery}
      onAdd={isAdmin ? handleAddRoom : undefined}
      addLabel="Add Room"
      onClose={closeAll}
      background={background}
      theme={theme}
    >
      {pageRooms.map(renderRoomItem)}
      {pageRooms.length === 0 && (
        <Text style={[styles.noMatch, { color: theme.colors.textSecondary }]}>
          No room matches.
        </Text>
      )}
    </AllListPage>
  ) : null;

  return { panel, page };
}
