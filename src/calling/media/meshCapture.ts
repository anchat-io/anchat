/**
 * The camera's size for a mesh call: when a 1:1
 * call grows into a mesh, its capture goes 960x540@30 → 640x360@24 on the LIVE
 * track — no new track, no renegotiation, nothing for the other party to see
 * but a smaller picture. A 1:1 call never comes here: its capture is fixed for
 * the call, and WebRTCManager itself never resizes a camera.
 */

import type { VideoCapture } from "./videoSenderPolicy";

/** The part of a react-native-webrtc video track this reads and sets. */
export interface ResizableTrack {
  applyConstraints(constraints: object): Promise<void>;
  getSettings(): object;
}

/**
 * Resize `track` to `capture`, keeping the camera's own settings (which camera,
 * which way it faces: a flip stays a flip). A refusal is thrown to the caller.
 */
export async function resizeCamera(track: ResizableTrack, capture: VideoCapture): Promise<void> {
  const { width, height, frameRate } = capture;
  await track.applyConstraints({ ...track.getSettings(), width, height, frameRate });
}
