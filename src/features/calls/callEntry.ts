/**
 * How the Calls list draws one call-history entry (what `getCallHistory`
 * returns). Pure, so what a row says is decided in one place and held by a test
 * rather than by reading a 450-line screen.
 */

import { formatCallDuration } from "@/shared/formatters";

/** What a group is called when it has no name (the chat list says the same). */
export const UNNAMED_GROUP_LABEL = "Group Chat";

export interface CallEntry {
  id: string;
  conversationId: string;
  /**
   * "space" is its own kind: it has no direction, answer or miss. "missed" is a
   * call nobody answered here; "declined" one this account refused: two facts,
   * two types.
   */
  type: "incoming" | "outgoing" | "missed" | "declined" | "unanswered" | "space";
  callType: "audio" | "video" | "space";
  user: {
    id: string;
    username: string;
    displayName: string;
    avatarUrl?: string;
    avatarEncryptionKey?: string;
    isUserAvatar?: boolean;
  };
  timestamp: Date;
  duration?: number;
  isGroup?: boolean;
  groupName?: string;
  /** A group's own avatar (plaintext), as the chat list draws it. */
  groupAvatarUrl?: string;
  participantCount?: number;
  /**
   * Whether the entry calls someone back (its call button, its Audio/Video
   * actions). A Space has nobody behind it, and a group call is not called back
   * either: its people were together only in that call,
   * and a 1:1 call to one of them is accepted only in their own DM. Both are
   * deleted from the history and nothing else.
   */
  callable: boolean;
}

/** Entries come from `getCallHistory`, which returns them untyped. */
export function toCallEntry(entry: any): CallEntry {
  if (entry.isSpace) return toSpaceEntry(entry);
  if (entry.isMesh) return toMeshEntry(entry);
  return {
    id: entry.logId,
    conversationId: entry.conversationId || "",
    type: callTypeOf(entry),
    callType: entry.callType?.toLowerCase().includes("video") ? "video" : "audio",
    user: {
      id: entry.otherUserId || "",
      username: entry.otherName || "Unknown",
      displayName: entry.otherName || "Unknown",
      avatarUrl: entry.otherAvatar,
      avatarEncryptionKey: entry.otherAvatarEncryptionKey ?? undefined,
      isUserAvatar: entry.otherIsUserAvatar ?? undefined,
    },
    timestamp: new Date(entry.startedAt),
    duration: entry.duration || undefined,
    isGroup: entry.isGroupCall,
    groupName: entry.isGroupCall ? entry.otherName || "Group Call" : undefined,
    participantCount: entry.participantCount || undefined,
    callable: true,
  };
}

/**
 * A group call: all its names, the picture of the person it hangs
 * on, and nobody to call back — as a Space, no person id rides on it.
 */
function toMeshEntry(entry: any): CallEntry {
  const names: string = entry.otherName || "Group Call";
  return {
    id: entry.logId,
    conversationId: entry.conversationId || "",
    type: callTypeOf(entry),
    callType: entry.callType?.toLowerCase().includes("video") ? "video" : "audio",
    user: {
      id: "",
      username: names,
      displayName: names,
      avatarUrl: entry.otherAvatar ?? undefined,
      avatarEncryptionKey: entry.otherAvatarEncryptionKey ?? undefined,
      isUserAvatar: entry.otherIsUserAvatar ?? undefined,
    },
    timestamp: new Date(entry.startedAt),
    duration: entry.duration || undefined,
    isGroup: true,
    groupName: names,
    participantCount: entry.participantCount || undefined,
    callable: false,
  };
}

/** Missed, declined, unanswered, or which way a call that was answered went. */
function callTypeOf(entry: any): Exclude<CallEntry["type"], "space"> {
  if (entry.wasMissed) return "missed";
  if (entry.wasDeclined) return "declined";
  if (entry.direction === "OUTGOING") return entry.wasAnswered ? "outgoing" : "unanswered";
  return "incoming";
}

/** A Space is drawn by its group: no person behind it, nobody to call back. */
function toSpaceEntry(entry: any): CallEntry {
  const groupName: string = entry.groupName || UNNAMED_GROUP_LABEL;
  return {
    id: entry.logId,
    conversationId: entry.conversationId || "",
    type: "space",
    callType: "space",
    user: { id: "", username: groupName, displayName: groupName },
    timestamp: new Date(entry.startedAt),
    duration: entry.duration || undefined,
    isGroup: true,
    groupName,
    groupAvatarUrl: entry.groupAvatar ?? undefined,
    callable: false,
  };
}

/** The line under the name: kind, then length when it has one. */
export function callMetaLabel(call: CallEntry): string {
  if (call.callType === "space") {
    return call.duration ? `Space · ${formatCallDuration(call.duration)}` : "Space";
  }
  const kind = call.callType === "video" ? "Video" : "Audio";
  if (call.duration) return `${kind} · ${formatCallDuration(call.duration)}`;
  if (call.type === "declined") return `Declined · ${kind}`;
  return call.type === "unanswered" ? `No Answer · ${kind}` : `Missed · ${kind}`;
}
