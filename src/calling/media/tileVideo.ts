/**
 * Whether a call tile draws its picture or the person's avatar. Pure.
 *
 * The camera's on/off is the user's intent (`cameraOn`, the tile's
 * `isVideoEnabled`), never the track's `enabled` flag read once: the app flips
 * `enabled` itself with no event (`WebRTCManager.applyLocalVideoActive`), so a
 * tile that first read the track while it was disabled kept the avatar for
 * good while the others saw the camera. The track's own facts are what its
 * events say: muted (no frames come) and live (not ended).
 */
export function tileShowsVideo(input: {
  hasTrack: boolean;
  trackMuted: boolean;
  trackLive: boolean;
  cameraOn: boolean;
}): boolean {
  return input.hasTrack && input.cameraOn && input.trackLive && !input.trackMuted;
}
