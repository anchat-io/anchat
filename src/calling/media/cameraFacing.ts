/**
 * Which way the local camera faces, and the one way to flip it.
 *
 * ONE implementation for the 1:1 call and the Space (both own a local stream
 * whose video track is the sender's track). The track is switched IN PLACE:
 * react-native-webrtc re-points the native capturer (Android
 * `CameraCapturer.switchCamera`, iOS `VideoCaptureController.applyConstraints`),
 * so the RTP sender keeps its track and no SDP renegotiation happens.
 *
 * WHY `applyConstraints` AND NOT `_switchCamera`. `_switchCamera` is deprecated
 * and returns void: it starts `applyConstraints` and does not wait for it, so
 * the caller was told "switched" before the camera had moved, and a native
 * failure surfaced as an unhandled rejection (MediaStreamTrack.ts:113-128).
 * `applyConstraints` is awaited here, and the facing is read back from the
 * track afterwards instead of being guessed by flipping a boolean.
 *
 * The facing is always READ from the track (`getSettings().facingMode`, which
 * both native sides report), never assumed. A track that does not say throws.
 */

/** The accessibility label of every control that calls `switchLocalCamera`. */
export const SWITCH_CAMERA_LABEL = "Switch camera";

export type CameraFacing = "user" | "environment";

const FACING_USER: CameraFacing = "user";
const FACING_ENVIRONMENT: CameraFacing = "environment";

/** What a call's local stream offers, whichever MediaStream type holds it. */
export interface VideoTrackSource {
  getVideoTracks(): readonly unknown[];
}

/** The part of a react-native-webrtc video track this module uses. */
interface CameraTrack {
  readonly readyState: string;
  readonly enabled: boolean;
  getSettings(): { facingMode?: string; deviceId?: string };
  applyConstraints(constraints: Record<string, unknown>): Promise<void>;
}

const TRACK_LIVE = "live";

function isFacing(value: unknown): value is CameraFacing {
  return value === FACING_USER || value === FACING_ENVIRONMENT;
}

/** The facing the track reports. Throws when it reports none. */
export function cameraFacingOf(track: Pick<CameraTrack, "getSettings">): CameraFacing {
  const facing = track.getSettings().facingMode;
  if (!isFacing(facing)) {
    throw new Error(`camera track reports no usable facingMode: ${String(facing)}`);
  }
  return facing;
}

/**
 * The facing of a stream's camera, or null when the stream has no video track
 * (an audio-only call). A video track that reports no facing throws.
 */
export function cameraFacingOfStream(stream: VideoTrackSource): CameraFacing | null {
  const track = stream.getVideoTracks()[0];
  if (!track) return null;
  return cameraFacingOf(track as CameraTrack);
}

/**
 * Flip the stream's camera between front and back, in place, and return the
 * facing it now has. Throws when there is no live, enabled video track (the
 * camera is off or gone) or when the native switch fails.
 */
export async function switchLocalCamera(stream: VideoTrackSource | null): Promise<CameraFacing> {
  const track = stream?.getVideoTracks()[0] as CameraTrack | undefined;
  if (!track) throw new Error("cannot switch camera: no local video track");
  if (track.readyState !== TRACK_LIVE) {
    throw new Error(`cannot switch camera: video track is ${track.readyState}`);
  }
  if (!track.enabled) throw new Error("cannot switch camera: camera is off");

  const current = cameraFacingOf(track);
  // The settings carry the live width/height/frame rate: keeping them leaves
  // the capture format (and the SFU's adaptive quality) as it was. The device
  // id names the CURRENT camera, so it goes.
  const { deviceId: _currentCamera, ...kept } = track.getSettings();
  await track.applyConstraints({
    ...kept,
    facingMode: current === FACING_USER ? FACING_ENVIRONMENT : FACING_USER,
  });
  return cameraFacingOf(track);
}
