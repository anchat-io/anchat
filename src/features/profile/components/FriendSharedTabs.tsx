/**
 * The friend profile's tabs: Media / Files / Groups, no Links
 * (Links need a link index). The lists are the chat's rows on this phone. A photo whose
 * tile is on screen loads by itself, as the chat's photos do when they come into view; a
 * video or a file downloads only on a tap, as in the chat.
 *
 * - Media and Files: the DM's rows (`useConversationAttachments`). A picture is
 *   drawn from this phone's own sealed file through `SealedImage`,
 *   never a bare image; a video by the chat's thumbnail when this phone holds one.
 *   The media strip scrolls sideways: a column's photos load while the column is on screen
 *   (`columnsOnScreen`), a few at a time, never all at once (`useProfileAttachment`,
 *   `autoLoad`). The loads are the screen's (`ProfileMediaLoadsContext`): a tile remounted
 *   by a new photo, a tab switch or a lock finds its load where it was.
 *   A tap opens the file as the chat does (`useProfileAttachment`: the held copy,
 *   else the chat's download): a photo or a video in the viewer, a file in
 *   the chat's document opener. A locked history is drawn as locked, never as
 *   "nothing shared"; loading and a failure are their own states too.
 * - Groups: the groups both accounts are in (`useGroupsInCommon`).
 *
 * The group profile uses it too: Media and Files of the group's chat,
 * and in place of Groups the group's own panels (Members, Rooms), drawn by its screen
 * and handed in as `extraTabs`.
 *
 * Every picture, file name, group avatar and group name is inside its
 * `PrivacyShield`.
 */

import React, { useEffect, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import type { ConversationAttachment } from "@/data/repositories/AttachmentRepository";
import type { GroupInCommon } from "@/data/repositories/ParticipantRoomRepositories";
import { PrivacyShield } from "@/features/touchReveal";
import {
  HistoryOpeningsContext,
  useHistoryOpeningsOfList,
} from "@/presentation/hooks/historyOpenings";
import {
  useConversationAttachments,
  type ConversationAttachmentsResult,
} from "@/presentation/hooks/useConversationAttachments";
import {
  useGroupsInCommon,
  type GroupsInCommonResult,
} from "@/presentation/hooks/useGroupsInCommon";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";
import { useStorageReadyGate } from "@/shared/hooks/useStorageReadyGate";
import { openDocument } from "@/ui/AttachmentFile/openDocument";
import { UserAvatar } from "@/ui";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { ListActionButton } from "@/ui/ListActionButton";
import { MediaViewer } from "@/ui/MediaViewer";
import { Pressable, Spinner, useDelayedFlag } from "@/ui/motion";
import { ProfileTabs, type ProfileTab } from "@/ui/ProfileTabs";
import { SealedImage } from "@/ui/SealedImage";
import { useTheme } from "@/ui/theme";
import {
  LOOKUP_FAILED_LABEL,
  ProfileMediaLoadsContext,
  RELEASED_LINE,
  releasedTitle,
  useProfileAttachment,
} from "../hooks/useProfileAttachment";
import { ProfileMediaLoadStore } from "../hooks/profileMediaLoad";
import { fileSizeLabel } from "./fileSizeLabel";
import { columnsOnScreen, mediaColumns } from "./mediaColumns";

export type FriendTabKey = "media" | "files" | "groups";

const SHARED_TABS: readonly ProfileTab<string>[] = [
  { key: "media", label: "Media" },
  { key: "files", label: "Files" },
];
const GROUPS_TAB: ProfileTab<string> = { key: "groups", label: "Groups" };

/** A tab the screen draws itself, after Media and Files (a group's Members, Rooms). */
export interface SharedExtraTab {
  key: string;
  label: string;
  count?: number;
  panel: ReactNode;
}

const MEDIA_KINDS = ["IMAGE", "VIDEO"] as const;
const FILE_KINDS = ["FILE"] as const;

export type FriendSharedTabsProps = {
  /** The DM with this friend, or the group's chat; none: Media and Files have nothing to read. */
  conversationId: string | null;
  myUserId: string | null;
  /** What the strip is about, said to assistive technology. */
  accessibilityLabel?: string;
  testID?: string;
} & (
  | {
      /** A friend's profile: the third tab is the groups in common. */
      peerUserId: string;
      /** Opens a group in common (its chat). */
      onOpenGroup: (conversationId: string) => void;
      extraTabs?: undefined;
    }
  | {
      /** A group's profile: its own tabs in place of Groups. */
      extraTabs: readonly SharedExtraTab[];
      peerUserId?: undefined;
      onOpenGroup?: undefined;
    }
);

export function FriendSharedTabs({
  conversationId,
  myUserId,
  peerUserId,
  onOpenGroup,
  extraTabs,
  accessibilityLabel = "What you share",
  testID = "friend-profile-tabs",
}: FriendSharedTabsProps) {
  const [tab, setTab] = useState<string>("media");
  const media = useConversationAttachments(conversationId, MEDIA_KINDS);
  const files = useConversationAttachments(conversationId, FILE_KINDS);
  // A group's profile has no peer: the hook reads nothing ("none").
  const groups = useGroupsInCommon(myUserId, peerUserId);
  const tabs: readonly ProfileTab<string>[] = extraTabs
    ? [...SHARED_TABS, ...extraTabs.map(({ key, label, count }) => ({ key, label, count }))]
    : [...SHARED_TABS, GROUPS_TAB];
  // A tab that went away while chosen (a group's Members, hidden by its admin) shows Media.
  const shown = tabs.some(t => t.key === tab) ? tab : "media";
  const extra = extraTabs?.find(t => t.key === shown);
  // Whose chat a tap fetches in: the DM and this account. Without both there is no
  // row to open (no DM: the tabs read nothing).
  const owner = conversationId && myUserId ? { conversationId, userId: myUserId } : null;
  // The account's history opening, heard once for every tile and row of the tabs.
  const historyOpenings = useHistoryOpeningsOfList();
  // The tiles' loads, for as long as the profile: what a tile tried outlives the tile.
  const [mediaLoads] = useState(() => new ProfileMediaLoadStore());
  // What tries a load again, heard here, where it is heard whatever tab or tile is mounted:
  // the connection coming back, the history opening. The screen's listeners end with it.
  const { readyEpoch } = useStorageReadyGate();
  useEffect(() => {
    if (readyEpoch > 0) mediaLoads.connectionRestored();
  }, [readyEpoch, mediaLoads]);
  useEffect(
    () => historyOpenings.onOpened(() => mediaLoads.historyUnlocked()),
    [historyOpenings, mediaLoads],
  );
  useEffect(() => () => mediaLoads.dispose(), [mediaLoads]);

  return (
    <HistoryOpeningsContext.Provider value={historyOpenings}>
      <ProfileMediaLoadsContext.Provider value={mediaLoads}>
        <View style={styles.wrap}>
          <ProfileTabs
            tabs={tabs}
            selected={shown}
            onSelect={setTab}
            accessibilityLabel={accessibilityLabel}
            testID={testID}
          />
          <View style={styles.panel}>
            {shown === "media" ? (
              <AttachmentsPanel
                result={media}
                owner={owner}
                empty="No photos or videos yet"
                render="grid"
              />
            ) : shown === "files" ? (
              <AttachmentsPanel result={files} owner={owner} empty="No files yet" render="list" />
            ) : extra ? (
              extra.panel
            ) : onOpenGroup ? (
              <GroupsPanel result={groups} onOpenGroup={onOpenGroup} />
            ) : null}
          </View>
        </View>
      </ProfileMediaLoadsContext.Provider>
    </HistoryOpeningsContext.Provider>
  );
}

function Note({ icon, text }: { icon: IconSymbolName; text: string }) {
  const { theme } = useTheme();
  return (
    <View style={styles.note}>
      <IconSymbol name={icon} size={22} color={theme.colors.textSecondary} />
      <Text style={[styles.noteText, { color: theme.colors.textSecondary }]}>{text}</Text>
    </View>
  );
}

function Waiting() {
  // A read of a few milliseconds shows nothing; a slow one, the one spinner.
  const shown = useDelayedFlag(true);
  return <View style={styles.note}>{shown ? <Spinner size={22} tone="muted" /> : null}</View>;
}

function Retry({ text, onPress }: { text: string; onPress: () => void }) {
  const { theme } = useTheme();
  return (
    <View style={styles.note}>
      <IconSymbol name="exclamationmark.triangle" size={22} color={theme.colors.textSecondary} />
      <Text style={[styles.noteText, { color: theme.colors.textSecondary }]}>{text}</Text>
      <Pressable onPress={onPress} accessibilityRole="button" style={styles.textButton}>
        <Text style={[styles.textButtonLabel, { color: theme.colors.primary }]}>Try again</Text>
      </Pressable>
    </View>
  );
}

/** The chat a tap fetches in, and for which account. */
interface TabOwner {
  conversationId: string;
  userId: string;
}

function AttachmentsPanel({
  result,
  owner,
  empty,
  render,
}: {
  result: ConversationAttachmentsResult;
  owner: TabOwner | null;
  empty: string;
  render: "grid" | "list";
}) {
  const { state, loadMore } = result;
  if (owner === null) {
    return <Note icon="bubble.left.fill" text="Start a chat to share photos and files" />;
  }
  switch (state.status) {
    case "none":
      return <Note icon="bubble.left.fill" text="Start a chat to share photos and files" />;
    case "loading":
      return <Waiting />;
    case "locked":
      return <Note icon="lock.fill" text="Unlock your phone to see what you share" />;
    case "failed":
      return <Retry text="Couldn't read what you share" onPress={loadMore} />;
    case "loaded":
      if (state.items.length === 0) {
        return <Note icon={render === "grid" ? "photo" : "doc.text"} text={empty} />;
      }
      return (
        <View>
          {render === "grid" ? (
            <MediaGrid items={state.items} owner={owner} />
          ) : (
            <Expandable
              items={state.items}
              keyOf={item => item.attachment_id}
              renderItem={item => <FileRow item={item} owner={owner} />}
            />
          )}
          {state.hasMore && (render === "grid" || state.items.length > PREVIEW_ROWS) ? (
            <ListActionButton wide label="Show more" icon="chevron.down" onPress={loadMore} />
          ) : null}
        </View>
      );
  }
}

function MediaGrid({
  items,
  owner,
}: {
  items: readonly ConversationAttachment[];
  owner: TabOwner;
}) {
  const [open, setOpen] = useState<{ uri: string; mimeType: string | null } | null>(null);
  const [width, setWidth] = useState(0);
  // At most three tiles high, and columns that scroll sideways: the media take a bounded
  // height in the profile, however many there are. A column is a third of the panel.
  const columns = mediaColumns(items);
  const columnWidth = width / PREVIEW_ROWS;
  // How far the strip is scrolled, kept as the columns on screen: their photos load; one
  // scrolled away before its turn is withdrawn. Only a column coming or going re-renders.
  const [left, setLeft] = useState(0);
  const { first, end } = columnsOnScreen(left, width, columnWidth);
  return (
    <>
      <View onLayout={e => setWidth(e.nativeEvent.layout.width)}>
        {width > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.mediaStrip}
            scrollEventThrottle={16}
            onScroll={e => {
              const x = e.nativeEvent.contentOffset.x;
              const now = columnsOnScreen(x, width, columnWidth);
              if (now.first !== first || now.end !== end) setLeft(x);
            }}
          >
            {columns.map((column, index) => (
              // By place, not by first photo: a new photo re-cuts every column, and keying by
              // the first one remounted them all.
              <View key={index} style={{ width: columnWidth }}>
                {column.map(item => (
                  <MediaTile
                    key={item.attachment_id}
                    item={item}
                    owner={owner}
                    onScreen={index >= first && index < end}
                    onOpen={(uri, mimeType) => setOpen({ uri, mimeType })}
                  />
                ))}
              </View>
            ))}
          </ScrollView>
        ) : null}
      </View>
      <MediaViewer
        visible={open !== null}
        items={open ? [{ uri: open.uri, mimeType: open.mimeType }] : []}
        index={0}
        isFromUser={false}
        onClose={() => setOpen(null)}
      />
    </>
  );
}

function MediaTile({
  item,
  owner,
  onScreen,
  onOpen,
}: {
  item: ConversationAttachment;
  owner: TabOwner;
  /** The tile's column has come on screen: its photo loads by itself. */
  onScreen: boolean;
  onOpen: (uri: string, mimeType: string | null) => void;
}) {
  const { theme } = useTheme();
  const isImage = item.attachment_type === "IMAGE";
  const { file, busy, busyShown, thumbnail, open } = useProfileAttachment(
    item,
    owner.conversationId,
    owner.userId,
    { autoLoad: isImage && onScreen },
  );
  const [broken, setBroken] = useState(false);
  // The picture itself, or the chat's thumbnail of a video: one image, both sealed.
  const shown = !broken ? (isImage ? (file.kind === "held" ? file.uri : null) : thumbnail) : null;
  return (
    <View style={styles.tileCell}>
      <PrivacyShield kind="image" coverBorderRadius={10} clipChildren>
        <Pressable
          feedback="opacity"
          busy={busy}
          onPress={() => open(uri => onOpen(uri, item.mime_type))}
          accessibilityRole="imagebutton"
          accessibilityLabel={
            file.kind === "lookup_failed"
              ? LOOKUP_FAILED_LABEL
              : file.kind === "released"
                ? releasedTitle(item.attachment_type)
                : isImage
                  ? "Photo"
                  : "Video"
          }
          style={[styles.tile, { backgroundColor: theme.colors.surface }]}
        >
          {shown ? (
            <SealedImage
              uri={shown}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              onError={() => setBroken(true)}
            />
          ) : null}
          {busyShown ? (
            <Spinner size={22} tone="muted" />
          ) : file.kind === "looking" || (shown && isImage) ? null : (
            <IconSymbol
              name={
                file.kind === "lookup_failed"
                  ? "exclamationmark.circle"
                  : file.kind === "released"
                    ? isImage
                      ? "photo.fill"
                      : "video.fill"
                    : isImage
                      ? "photo"
                      : "play.fill"
              }
              size={20}
              color={shown ? "#FFFFFF" : theme.colors.textSecondary}
            />
          )}
        </Pressable>
      </PrivacyShield>
    </View>
  );
}

function FileRow({ item, owner }: { item: ConversationAttachment; owner: TabOwner }) {
  const { theme } = useTheme();
  const suppressWhile = useLockSuppressed();
  const { file, busy, busyShown, open } = useProfileAttachment(
    item,
    owner.conversationId,
    owner.userId,
  );
  const size = fileSizeLabel(item.file_size);
  const date = new Date(item.sent_at);
  const dateLabel = isNaN(date.getTime())
    ? null
    : date.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" });
  const meta = (
    file.kind === "released"
      ? [RELEASED_LINE]
      : [size, dateLabel].filter((s): s is string => s !== null)
  ).join(" · ");
  return (
    <Pressable
      feedback="overlay"
      busy={busy}
      onPress={() =>
        open(uri =>
          openDocument(
            uri,
            item.mime_type || "application/octet-stream",
            item.file_name || "Document",
            suppressWhile,
          ),
        )
      }
      accessibilityRole="button"
      accessibilityLabel={file.kind === "lookup_failed" ? LOOKUP_FAILED_LABEL : undefined}
      style={[styles.row, { borderBottomColor: theme.colors.border }]}
    >
      <View style={[styles.rowIcon, { backgroundColor: `${theme.colors.primary}22` }]}>
        {busyShown ? (
          <Spinner size={18} tone="muted" />
        ) : (
          <IconSymbol
            name={file.kind === "lookup_failed" ? "exclamationmark.circle" : "doc.fill"}
            size={16}
            color={file.kind === "released" ? theme.colors.textSecondary : theme.colors.primary}
          />
        )}
      </View>
      <View style={styles.rowText}>
        <PrivacyShield kind="text">
          <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {item.file_name || "File"}
          </Text>
        </PrivacyShield>
        {meta ? (
          <Text style={[styles.rowMeta, { color: theme.colors.textSecondary }]}>{meta}</Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function GroupsPanel({
  result,
  onOpenGroup,
}: {
  result: GroupsInCommonResult;
  onOpenGroup: (conversationId: string) => void;
}) {
  const { state, retry } = result;
  switch (state.status) {
    case "none":
      return null;
    case "loading":
      return <Waiting />;
    case "failed":
      return <Retry text="Couldn't read your groups" onPress={retry} />;
    case "loaded":
      if (state.groups.length === 0) {
        return <Note icon="person.2" text="No groups in common" />;
      }
      return (
        <Expandable
          items={state.groups}
          keyOf={group => group.conversation_id}
          renderItem={group => <GroupRow group={group} onOpen={onOpenGroup} />}
        />
      );
  }
}

function GroupRow({ group, onOpen }: { group: GroupInCommon; onOpen: (id: string) => void }) {
  const { theme } = useTheme();
  const name = group.name || "Group";
  return (
    <Pressable
      feedback="overlay"
      onPress={() => onOpen(group.conversation_id)}
      accessibilityRole="button"
      style={[styles.row, { borderBottomColor: theme.colors.border }]}
    >
      <PrivacyShield kind="avatar" coverBorderRadius={10} clipChildren>
        <UserAvatar
          displayName={name}
          avatarUrl={group.avatar_url ?? group.public_avatar_cid ?? undefined}
          size={36}
          variant="rounded"
          isGroupAvatar
        />
      </PrivacyShield>
      <View style={styles.rowText}>
        <PrivacyShield kind="text">
          <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {name}
          </Text>
        </PrivacyShield>
        {Number(group.is_public) === 1 ? (
          <Text style={[styles.rowMeta, { color: theme.colors.textSecondary }]}>Public group</Text>
        ) : null}
      </View>
      <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
    </Pressable>
  );
}

const GAP = 4;

/** How many rows a list shows before "See more", and how high the media are. */
const PREVIEW_ROWS = 3;

/** A list that shows its first rows and opens the rest on "See more". */
function Expandable<T>({
  items,
  keyOf,
  renderItem,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  renderItem: (item: T) => React.ReactElement;
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? items : items.slice(0, PREVIEW_ROWS);
  return (
    <View>
      {shown.map(item => (
        <React.Fragment key={keyOf(item)}>{renderItem(item)}</React.Fragment>
      ))}
      {items.length > PREVIEW_ROWS ? (
        <ListActionButton
          wide
          label={expanded ? "See less" : "See more"}
          icon={expanded ? "chevron.up" : "chevron.down"}
          onPress={() => setExpanded(was => !was)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingHorizontal: 20,
    marginBottom: 16,
  },
  panel: {
    marginTop: 12,
    minHeight: 96,
  },
  note: {
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 24,
  },
  noteText: {
    fontSize: 14,
    textAlign: "center",
  },
  textButton: {
    alignSelf: "center",
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  textButtonLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  tileCell: {
    width: "100%",
    padding: GAP / 2,
  },
  mediaStrip: {
    marginHorizontal: -GAP / 2,
  },
  tile: {
    aspectRatio: 1,
    borderRadius: 10,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  rowText: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
  },
  rowMeta: {
    fontSize: 12,
    marginTop: 2,
  },
});
