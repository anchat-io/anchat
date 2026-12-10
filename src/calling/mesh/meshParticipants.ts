/**
 * The people of a mesh call as the call screen holds them. Every party is a contact of everyone in the call (the
 * adder presents each invitee's call grant, and the invitee's device declines a
 * ring from parties it holds no contact for), so names and avatars come from
 * this phone's own `users` rows — no name ever travels in a call frame.
 */

import {
  type Call,
  CallState,
  CallParticipantRole,
  ParticipantConnectionState,
  type CallParticipant,
  type MeshPartyStatus,
  type MeshTileStatus,
  isDepartingTile,
} from "@/calling/types/CallTypes";
import { ownAvatarOf } from "@/shared/ownAvatar";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

/** A profile as `CallManager.resolveUserProfile` reads it from the local db. */
export interface LocalProfile {
  displayName?: string;
  avatarUrl?: string;
  avatarEncryptionKey?: string;
  isUserAvatar?: boolean;
}

/**
 * This phone's own tile's avatar (the camera off), from the account's own
 * `users` row through the one reading of it: the url `ownAvatarOf` names and
 * the key `resolveUserAvatarInfo` gives (the tile showed
 * "You" and no picture). Nothing when the row is not read yet.
 */
export function ownTileAvatar(
  user: { profile_picture_url?: string | null; avatar_encryption_key?: string | null } | null,
): { avatarUrl?: string; encryptionKey?: string; isUserAvatar?: boolean } {
  if (!user) return {};
  const { avatarUrl } = ownAvatarOf(user);
  const info = resolveUserAvatarInfo(user);
  return { avatarUrl, encryptionKey: info.encryptionKey, isUserAvatar: info.isCustom };
}

const CONNECTION_OF: Record<MeshPartyStatus, ParticipantConnectionState> = {
  ringing: ParticipantConnectionState.CONNECTING,
  no_answer: ParticipantConnectionState.DISCONNECTED,
  declined: ParticipantConnectionState.DISCONNECTED,
  connecting: ParticipantConnectionState.CONNECTING,
  connected: ParticipantConnectionState.CONNECTED,
  reconnecting: ParticipantConnectionState.DISCONNECTED,
  unnamed: ParticipantConnectionState.DISCONNECTED,
};

/**
 * A party's participant entry. Video is OFF until a live track or a media
 * state proves it on, as for a 1:1 peer (a black "camera on" tile otherwise).
 */
export function meshParticipant(
  userId: string,
  profile: LocalProfile,
  status: MeshPartyStatus,
  now: number,
): CallParticipant {
  return {
    userId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    avatarEncryptionKey: profile.avatarEncryptionKey,
    isUserAvatar: profile.isUserAvatar,
    role: CallParticipantRole.PARTICIPANT,
    connectionState: CONNECTION_OF[status],
    isAudioMuted: false,
    isVideoEnabled: false,
    isScreenSharing: false,
    isSpeaking: false,
    audioLevel: 0,
    joinedAt: now,
    meshStatus: status,
  };
}

/** Moves an existing entry to `status`, keeping its media state. */
export function withMeshStatus(
  participant: CallParticipant,
  status: MeshPartyStatus,
): CallParticipant {
  return { ...participant, connectionState: CONNECTION_OF[status], meshStatus: status };
}

/**
 * The name CallKit and the PiP window show: "A, B and C" (the
 * escalated call keeps its CXCall and only its name changes).
 */
export function meshDisplayName(names: ReadonlyArray<string | undefined>, unknown: string): string {
  const shown = names.map(n => n ?? unknown);
  if (shown.length <= 1) return shown[0] ?? unknown;
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

/**
 * What a mesh call is called on the native surface and in the PiP window. While an added person's phone rings: the one who added them,
 * "with" the others ("A · with B", "A · with B +1"; the adder is the call's
 * `callerId` there). Otherwise the people this phone is in the call with,
 * "A, B and C" — the escalated call keeps its CXCall and only this changes.
 */
export function meshCallTitle(
  call: Pick<Call, "callerId" | "participants" | "mesh" | "state">,
  selfUserId: string,
  unknown: string,
): string {
  // A tile this phone shows nobody on has no name to call the call by.
  const others = [...call.participants.values()].filter(
    p => p.userId !== selfUserId && !isDepartingTile(p.meshStatus) && p.meshStatus !== "unnamed",
  );
  const ringingHere = call.mesh?.originCallId === null && call.state === CallState.RINGING;
  if (!ringingHere)
    return meshDisplayName(
      others.map(p => p.displayName),
      unknown,
    );
  const adder = call.participants.get(call.callerId)?.displayName ?? unknown;
  const withWhom = meshRingWith(call, unknown);
  return withWhom ? `${adder} · ${withWhom}` : adder;
}

/**
 * Who else is in the call an added person is rung into, beside the one who
 * added them: "with B", "with B +1"; null when nobody else.
 */
export function meshRingWith(
  call: Pick<Call, "callerId" | "participants">,
  unknown: string,
): string | null {
  const rest = [...call.participants.values()].filter(
    p =>
      p.userId !== call.callerId &&
      p.meshStatus !== undefined &&
      p.meshStatus !== "unnamed" &&
      !isDepartingTile(p.meshStatus),
  );
  if (rest.length === 0) return null;
  const more = rest.length > 1 ? ` +${rest.length - 1}` : "";
  return `with ${rest[0].displayName ?? unknown}${more}`;
}

/** One of a mesh call's other people, as a tile shows them (a store snapshot). */
export interface MeshTile {
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  avatarEncryptionKey?: string;
  isUserAvatar?: boolean;
  isAudioMuted: boolean;
  isVideoEnabled: boolean;
  status: MeshTileStatus;
}

/** The tiles of `call`: everyone but this phone's own account, in the order they came. */
export function meshTilesOf(call: Pick<Call, "participants">, selfUserId: string): MeshTile[] {
  return [...call.participants.values()].flatMap(p =>
    p.userId === selfUserId || p.meshStatus === undefined
      ? []
      : [
          {
            userId: p.userId,
            displayName: p.displayName,
            avatarUrl: p.avatarUrl,
            avatarEncryptionKey: p.avatarEncryptionKey,
            isUserAvatar: p.isUserAvatar,
            isAudioMuted: p.isAudioMuted,
            isVideoEnabled: p.isVideoEnabled,
            status: p.meshStatus,
          },
        ],
  );
}

/** A person of the add this phone is running, as far as their local profile has been read. */
export interface PendingInvitee {
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  avatarEncryptionKey?: string;
  isUserAvatar?: boolean;
}

/**
 * The tiles the call screen draws: the call's people, plus the add this phone is running.
 *   - a group call: its parties' tiles (`meshTilesOf`);
 *   - a 1:1 call with an add running: the peer's tile (its entry in the call, its status from
 *     the call's state), so the screen is a grid from the tap;
 *   - a 1:1 call with no add running: none (the 1:1 screen);
 *   - then, either way, each person of the running add who is not a tile already, in the add's
 *     order, "adding". A person is one tile: a party's own tile wins over the pending one, which is
 *     how "Adding…" turns into "Ringing…" in place.
 * Reads only: nothing is written into the call for the add (`pendingAdd` is the manager's).
 * MUTATION: the pending add read only on a 1:1 call — no tile between the adoption and the
 * server's answer.
 */
export function callTilesOf(
  call: Pick<Call, "participants" | "mesh" | "state" | "callerId" | "calleeId">,
  selfUserId: string,
  pendingAdd: readonly PendingInvitee[] | null,
): MeshTile[] {
  let tiles: MeshTile[];
  if (call.mesh) {
    tiles = meshTilesOf(call, selfUserId);
  } else if (pendingAdd) {
    const peerId = call.callerId === selfUserId ? call.calleeId : call.callerId;
    const peer = peerId ? call.participants.get(peerId) : undefined;
    tiles = peerId
      ? [
          {
            userId: peerId,
            displayName: peer?.displayName,
            avatarUrl: peer?.avatarUrl,
            avatarEncryptionKey: peer?.avatarEncryptionKey,
            isUserAvatar: peer?.isUserAvatar,
            isAudioMuted: peer?.isAudioMuted ?? false,
            isVideoEnabled: peer?.isVideoEnabled ?? false,
            status:
              call.state === CallState.CONNECTED
                ? "connected"
                : call.state === CallState.RECONNECTING
                  ? "reconnecting"
                  : "connecting",
          },
        ]
      : [];
  } else {
    return [];
  }
  if (!pendingAdd) return tiles;
  const shown = new Set(tiles.map(t => t.userId));
  for (const invitee of pendingAdd) {
    if (invitee.userId === selfUserId || shown.has(invitee.userId)) continue;
    shown.add(invitee.userId);
    tiles.push({
      userId: invitee.userId,
      displayName: invitee.displayName,
      avatarUrl: invitee.avatarUrl,
      avatarEncryptionKey: invitee.avatarEncryptionKey,
      isUserAvatar: invitee.isUserAvatar,
      isAudioMuted: false,
      isVideoEnabled: false,
      status: "adding",
    });
  }
  return tiles;
}
