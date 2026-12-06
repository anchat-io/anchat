/**
 * The 1:1 call's video: what the camera captures and what the sender may spend. ONE controller decides what is actually sent, libwebrtc's own: its
 * bandwidth estimate, its quality scaler and the "balanced" degradation
 * preference trade resolution and frame rate against the link.
 *
 * The app's size ladder is gone. It changed the capture (Android)
 * or the encoder's scale (iOS) from the transport's estimate, but stepping down
 * cut what was sent, libwebrtc caps its estimate at 1.5x of what it has seen
 * delivered, and so the estimate stayed low and the ladder stayed down (the Pixel sent a flat 184 kbps for 40 s on a path that carried
 * 1.4-1.9 Mbps). On Android it also scaled on top of libwebrtc's own scaling.
 *
 * Pure: the capture constraints and the encoding are values; WebRTCManager sets
 * them, once per sender (`applyVideoSenderPolicy`), never per stats sample.
 */

import {
  VIDEO_CAPTURE_FRAME_RATE,
  VIDEO_CAPTURE_HEIGHT,
  VIDEO_CAPTURE_WIDTH,
  VIDEO_DEGRADATION_PREFERENCE,
  VIDEO_MAX_BITRATE_BPS,
  VIDEO_MAX_FRAMERATE,
  VIDEO_START_BITRATE_KBPS,
} from "@/calling/managers/constants";
import { MESH_VIDEO_TIER, meshVideoBudget } from "@/calling/media/meshVideoBudget";

/** What the camera captures, for the whole call or until a mesh changes it. */
export interface VideoCapture {
  width: number;
  height: number;
  frameRate: number;
}

/**
 * What one video sender may spend, and what the camera captures for it. One
 * value per sender, set on the sender: a mesh call changes it when
 * the number of peer connections changes, never from a stats sample.
 */
export interface VideoSendBudget {
  maxBitrateBps: number;
  maxFramerate: number;
  startBitrateKbps: number;
  capture: VideoCapture;
  /**
   * Whether the sender sends at all. Absent on the 1:1 budget, which never
   * wrote it; a mesh budget always says (false: the fallback's "video paused
   * to keep the call smooth").
   */
  active?: boolean;
}

/** The plain 1:1 call's budget: what every 1:1 call has always had. */
export const ONE_TO_ONE_VIDEO_BUDGET: VideoSendBudget = {
  maxBitrateBps: VIDEO_MAX_BITRATE_BPS,
  maxFramerate: VIDEO_MAX_FRAMERATE,
  startBitrateKbps: VIDEO_START_BITRATE_KBPS,
  capture: {
    width: VIDEO_CAPTURE_WIDTH,
    height: VIDEO_CAPTURE_HEIGHT,
    frameRate: VIDEO_CAPTURE_FRAME_RATE,
  },
};

/** The budget of a mesh call holding `peerConnections` connections on this phone. */
export function meshSendBudget(peerConnections: number): VideoSendBudget {
  return meshVideoBudget(peerConnections, MESH_VIDEO_TIER);
}

/** The camera constraints for a capture: the front camera, at the budget's size. */
export function captureConstraintsOf(capture: VideoCapture): {
  facingMode: "user";
  width: { ideal: number };
  height: { ideal: number };
  frameRate: { ideal: number };
} {
  return {
    facingMode: "user",
    width: { ideal: capture.width },
    height: { ideal: capture.height },
    frameRate: { ideal: capture.frameRate },
  };
}

/**
 * What the 1:1 camera is asked for, on both platforms, for the whole call. A
 * camera flip keeps the track's own size (`switchLocalCamera`), and nothing else
 * changes it.
 */
export function oneToOneCaptureConstraints(): {
  facingMode: "user";
  width: { ideal: number };
  height: { ideal: number };
  frameRate: { ideal: number };
} {
  return {
    facingMode: "user",
    width: { ideal: VIDEO_CAPTURE_WIDTH },
    height: { ideal: VIDEO_CAPTURE_HEIGHT },
    frameRate: { ideal: VIDEO_CAPTURE_FRAME_RATE },
  };
}

/** The part of `RTCRtpSender.getParameters()` the policy writes. */
export interface VideoSendParameters {
  encodings?: Array<{
    active?: boolean;
    maxBitrate?: number | null;
    maxFramerate?: number | null;
    scaleResolutionDownBy?: number | null;
  }>;
  degradationPreference?: string | null;
}

/**
 * Writes the policy into the sender's parameters, in place, and returns them:
 * the relay budget, the capture's frame rate, NO scale (null clears one an
 * earlier build may have set: what is sent is libwebrtc's to scale), and
 * "balanced". `budget` is the 1:1 call's unless a mesh call names its own.
 */
export function withVideoSenderPolicy<P extends VideoSendParameters>(
  params: P,
  budget: VideoSendBudget = ONE_TO_ONE_VIDEO_BUDGET,
): P {
  if (!params.encodings?.length) params.encodings = [{}];
  const encoding = params.encodings[0];
  encoding.maxBitrate = budget.maxBitrateBps;
  encoding.maxFramerate = budget.maxFramerate;
  if (budget.active !== undefined) encoding.active = budget.active;
  encoding.scaleResolutionDownBy = null;
  params.degradationPreference = VIDEO_DEGRADATION_PREFERENCE;
  return params;
}
