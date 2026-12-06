/**
 * What the Android picture-in-picture window shows of the other side: the live video of the person it is showing while their camera
 * is on, and their avatar otherwise.
 *
 * The native window (AnchatNtfyModule/PipOverlay) draws video whenever the
 * stream it is handed resolves a video track, and the avatar when it is handed
 * none. A camera turned off keeps its track (the sender only disables it), so
 * a window handed the stream kept drawing the last frame it received, frozen,
 * in a 1:1 call and in a mesh call alike — and a mesh call handed the stream
 * again on every word the person spoke. So the window is handed a stream only
 * while that person's camera is on: the same two facts the call screen draws
 * from (a live remote video track proves it on; a media state says on or off),
 * kept for each person, and one place deciding what the window is handed.
 *
 * Whom it shows: the party whose stream arrived last, and in a mesh call
 * whoever speaks. A party who leaves is shown no longer; the
 * window goes to another party it holds a stream of, if any.
 */

export type PipSink = (streamUrl: string | undefined) => void;

interface Party {
  streamUrl: string;
  /** Null until a stream or a media state said: unknown is not "off". */
  videoOn: boolean | null;
}

export class PipVideoSource {
  private readonly parties = new Map<string, Party>();
  private shown: string | null = null;
  /** What the native window was last handed; undefined = nothing (the avatar). */
  private handed: string | undefined = undefined;

  constructor(private readonly sink: PipSink) {}

  /**
   * `userId`'s remote stream arrived. A live video track in it proves the
   * camera on (as the call screen reads it); without one, what was said
   * before stands.
   */
  stream(userId: string, streamUrl: string | undefined, hasVideoTrack: boolean): void {
    if (!streamUrl) return;
    const before = this.parties.get(userId)?.videoOn ?? null;
    this.parties.set(userId, { streamUrl, videoOn: hasVideoTrack ? true : before });
    this.shown = userId;
    this.hand();
  }

  /**
   * `userId` said its camera is on or off (a media state, the participant's
   * flag). Before its stream there is nothing to show either way: the stream's
   * own track decides when it comes.
   */
  video(userId: string, on: boolean): void {
    const party = this.parties.get(userId);
    if (!party) return;
    party.videoOn = on;
    this.hand();
  }

  /** `userId` speaks: the window shows them, if this phone holds their stream. */
  speaking(userId: string): void {
    if (!this.parties.has(userId) || this.shown === userId) return;
    this.shown = userId;
    this.hand();
  }

  /** `userId` left the call: never shown again; another party takes the window. */
  forget(userId: string): void {
    this.parties.delete(userId);
    if (this.shown !== userId) return;
    const rest = [...this.parties.keys()];
    this.shown = rest.length > 0 ? rest[rest.length - 1] : null;
    this.hand();
  }

  /** Whom the window shows: the party whose stream it follows, or null before any stream. */
  shownParty(): string | null {
    return this.shown;
  }

  /** What the window is handed now (for arming it at connect). */
  current(): string | undefined {
    const party = this.shown ? this.parties.get(this.shown) : undefined;
    return party && party.videoOn === true ? party.streamUrl : undefined;
  }

  /**
   * The call is over: nothing held. The native window is disarmed by the
   * caller (which clears what it was handed), so nothing is sent.
   */
  reset(): void {
    this.parties.clear();
    this.shown = null;
    this.handed = undefined;
  }

  private hand(): void {
    const next = this.current();
    if (next === this.handed) return;
    this.handed = next;
    this.sink(next);
  }
}
