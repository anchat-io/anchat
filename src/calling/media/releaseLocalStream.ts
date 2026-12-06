/**
 * releaseLocalStream — actually free the native microphone / camera behind a
 * LOCAL MediaStream.
 *
 * WHY THIS EXISTS. `MediaStreamTrack.stop()` in react-native-webrtc does not
 * stop anything native. Read the installed source
 * (`react-native-webrtc/src/MediaStreamTrack.ts:99-102`):
 *
 *     stop(): void {
 *         this.enabled = false;        // -> mediaStreamTrackSetEnabled(id, false) = a MUTE
 *         this._readyState = 'ended';  // -> a JS-side flag, nothing native
 *     }
 *
 * The microphone, the camera, the `AVCaptureSession` / `VideoCaptureController`
 * behind the track all stay alive and held. The ONLY thing that frees them is
 * `release()` (`MediaStreamTrack.ts:224-231`), which reaches
 * `WebRTCModule.mediaStreamTrackRelease`:
 *
 *   - iOS   `WebRTCModule+RTCMediaStream.m:395` -> `[track.captureController stopCapture]`
 *           and drops the track from `self.localTracks`.
 *   - Android `WebRTCModule.java:860` -> `track.setEnabled(false)` +
 *           `getUserMediaImpl.disposeTrack(id)`.
 *
 * Every call used to leak its native media objects into that registry for the
 * lifetime of the process. `SFUClient.leaveRoom` even carried the comment
 * "Must happen before InCallManager.stop() to properly release the microphone" —
 * the intent was right, the call used could not do it.
 *
 * WHY BOTH stop() AND release(). They are not alternatives:
 *   - `stop()` is the JS-observable half. It flips `enabled`/`readyState` so any
 *     consumer still holding the track (RTCView, media-state UI) sees `ended`.
 *     `release()` alone leaves `readyState === 'live'` on a dead track.
 *   - `release()` is the native half — the one that actually frees the hardware.
 * `MediaStream.release()` (`MediaStream.ts:140-152`) walks the tracks, calls
 * `track.release()` on each, then `WebRTCModule.mediaStreamRelease` for the
 * stream itself.
 *
 * IDEMPOTENT BY CONSTRUCTION. Both native sides look the object up first and
 * return when it is gone (`if (track)` / `if (stream == null) return`), and
 * `MediaStream.release()` empties `_tracks` as it goes. Calling this twice on
 * the same stream — which happens legitimately, because `callStore` and the
 * owning manager hold the same object — is a no-op the second time.
 *
 * REMOTE STREAMS ARE SAFE TO PASS but pointless: `release()` early-returns on a
 * remote track (`MediaStreamTrack.ts:225`), and `mediaStreamRelease` only looks
 * in the LOCAL stream registry. Remote media is owned by the peer connection
 * and dies with it.
 */

import type { MediaStream } from "react-native-webrtc";
import { logger } from "@/infrastructure/logger";

/**
 * Capture that finished after the call it was for had ended. The capture was
 * released before this was thrown; nothing failed, and the caller has nothing
 * to surface.
 */
export class CallMediaAfterEndError extends Error {
  constructor() {
    super("media captured after the call ended — released");
    this.name = "CallMediaAfterEndError";
  }
}

/**
 * Mute + release every track of a local stream, then release the stream.
 *
 * @param stream  the local stream, or null/undefined when there is nothing to free
 * @param context short call-site tag, e.g. "webrtc.cleanup" — shows up in the log
 *                line so a leak that comes back is traceable to its teardown path
 */
export function releaseLocalStream(stream: MediaStream | null | undefined, context: string): void {
  if (!stream) return;

  const tracks = stream.getTracks();
  for (const track of tracks) {
    track.stop();
  }
  stream.release();

  logger.info("call.local_media_released", {
    context,
    tracks: tracks.map(t => t.kind),
  });
}
