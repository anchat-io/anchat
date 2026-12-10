/**
 * What a mesh call shows: each party's tile status, and
 * the call's state as the aggregate of its pairs' (`aggregateState`): CONNECTED
 * while any pair is, RECONNECTING only while every pair that connected is down.
 * A change is told to the screen as the 1:1 path tells it (`call:participant_joined`,
 * `updateCallState`); the names come from this phone's own `users` rows.
 */

import {
  CallState,
  type Call,
  type MeshTileStatus,
  unnamedTileKey,
} from "@/calling/types/CallTypes";
import { aggregateState, type PairState } from "./meshTopology";
import { meshParticipant, withMeshStatus, type LocalProfile } from "./meshParticipants";

/** What the screen side needs of CallManager. */
export interface MeshScreenHost {
  emit(event: string, ...args: unknown[]): boolean;
  updateCallState(state: CallState): void;
  resolveUserProfile(userId: string): Promise<LocalProfile>;
}

const STATE_OF: Record<PairState, CallState> = {
  connected: CallState.CONNECTED,
  reconnecting: CallState.RECONNECTING,
  connecting: CallState.CONNECTING,
};

export class MeshScreen {
  constructor(
    private readonly host: MeshScreenHost,
    private readonly current: () => Call | null,
    /**
     * The remote stream this phone already holds for a party, if any. A
     * joiner's media can arrive before its tile exists (the tile waits on the
     * local profile read): the tile is born with it, not "camera off".
     */
    private readonly streamOf: (userId: string) => MediaStream | undefined,
    /** Whether this phone still holds `userId` as a party of its call. */
    private readonly held: (userId: string) => boolean,
  ) {}

  /**
   * `userId`'s tile says `status`. A party not shown yet gets its tile NOW, with no name,
   * before anything else of it (a pair) can exist; its name is filled in from the local db
   * when the read ends. So every pair this phone holds has a tile at every step.
   * MUTATION: the tile born after the read — a pair, and its media, with no tile meanwhile.
   */
  setStatus(userId: string, status: MeshTileStatus): void {
    const call = this.current();
    if (!call) return;
    const existing = call.participants.get(userId);
    if (existing) {
      call.participants.set(userId, withMeshStatus(existing, status));
      this.host.emit("call:participant_joined", {
        call,
        participant: call.participants.get(userId),
      });
      return;
    }
    const born = meshParticipant(userId, {}, status, Date.now());
    // A stream that came first is its proof of a camera on, as one that comes
    // later is (MeshCallHandler.onRemoteStream). Without it the tile drew the
    // person as camera off until some other change re-read them (the newcomer saw nobody until a camera was toggled).
    const stream = this.streamOf(userId);
    if (stream) {
      born.videoStream = stream;
      if (stream.getVideoTracks().length > 0) born.isVideoEnabled = true;
    }
    call.participants.set(userId, born);
    this.host.emit("call:participant_joined", { call, participant: born });
    void this.host.resolveUserProfile(userId).then(profile => {
      const live = this.current();
      const shown = live?.participants.get(userId);
      // The party left while its name was read: its tile is gone, and none is born again.
      // MUTATION: not checked again — a `rung` then a `left` inside the read leaves a tile
      // nothing removes.
      if (!live || !shown || !this.held(userId)) return;
      const named = {
        ...shown,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        avatarEncryptionKey: profile.avatarEncryptionKey,
        isUserAvatar: profile.isUserAvatar,
      };
      live.participants.set(userId, named);
      this.host.emit("call:participant_joined", { call: live, participant: named });
    });
  }

  /**
   * `userIds` are being added (this phone's Add is on its way): a tile each, "adding", until
   * the server's answer rings them (`setStatus` "ringing") or the add fails (`dropAdding`).
   * Someone already shown keeps their tile. Names are read from the local db.
   */
  setAdding(userIds: readonly string[]): void {
    const call = this.current();
    if (!call) return;
    for (const userId of userIds) {
      if (call.participants.has(userId)) continue;
      const born = meshParticipant(userId, {}, "adding", Date.now());
      call.participants.set(userId, born);
      this.host.emit("call:participant_joined", { call, participant: born });
      void this.host.resolveUserProfile(userId).then(profile => {
        const live = this.current();
        const shown = live?.participants.get(userId);
        // Gone meanwhile (the add failed, the call ended): no tile is born again.
        if (!live || !shown) return;
        const named = {
          ...shown,
          displayName: profile.displayName,
          avatarUrl: profile.avatarUrl,
          avatarEncryptionKey: profile.avatarEncryptionKey,
          isUserAvatar: profile.isUserAvatar,
        };
        live.participants.set(userId, named);
        this.host.emit("call:participant_joined", { call: live, participant: named });
      });
    }
  }

  /** The tiles of `userIds` still "adding" go: the add is over, and nothing rang them. */
  dropAdding(userIds: readonly string[]): void {
    const call = this.current();
    if (!call) return;
    for (const userId of userIds) {
      if (call.participants.get(userId)?.meshStatus !== "adding") continue;
      call.participants.delete(userId);
      this.host.emit("call:participant_left", { call, userId });
    }
  }

  /**
   * The tiles of the seats this phone shows nobody on are exactly `seatIds`: one is born
   * for each new one, and one whose seat is gone or named now goes.
   */
  setUnnamed(seatIds: readonly string[]): void {
    const call = this.current();
    if (!call) return;
    const want = new Set(seatIds.map(unnamedTileKey));
    for (const [key, p] of [...call.participants]) {
      if (p.meshStatus !== "unnamed" || want.has(key)) continue;
      call.participants.delete(key);
      this.host.emit("call:participant_left", { call, userId: key });
    }
    for (const key of want) {
      if (call.participants.has(key)) continue;
      const born = meshParticipant(key, {}, "unnamed", Date.now());
      call.participants.set(key, born);
      this.host.emit("call:participant_joined", { call, participant: born });
    }
  }

  /** The call's state from its pairs'; unchanged (or no pair left to say it), nothing is told. */
  publish(pairs: readonly PairState[]): void {
    const call = this.current();
    if (!call) return;
    const aggregate = aggregateState(pairs);
    // MUTATION: no pair read as "connecting" — the last party's leave shows a live call as
    // connecting.
    if (aggregate === null) return;
    const next = STATE_OF[aggregate];
    if (next === CallState.CONNECTED) call.connectedAt ??= Date.now();
    if (call.state !== next) this.host.updateCallState(next);
  }
}
