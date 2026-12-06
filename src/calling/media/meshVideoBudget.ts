/**
 * What a mesh call's camera may spend per peer connection.
 *
 * Every connection has its own encoder for the one camera track and its own
 * congestion controller, and none knows of the others. The cap per connection
 * is what keeps their sum inside the phone's uplink: about 1.0-1.05 Mbps of
 * video whatever the number of peers, the budget a 1:1 call spends with one.
 *
 * The start bitrate is under the cap (450 for two, 300 for three; never above
 * the cap): a start above it makes the first frames overshoot what is then
 * clamped.
 *
 * The capture is 640x360@24 for the whole mesh call, also when it is down to
 * one connection again: a capture switched back mid-call would restart the
 * camera for nothing. At 350-500 kbps libwebrtc's "balanced" scales 540p down
 * to about 360p anyway, and capturing at 360p saves that downscale on every
 * encoder.
 *
 * TIERS (video from the start, fallback decided now). The
 * reduced tier and audio only exist for the case a test on phones measures: 4
 * people on video, 10 minutes, on the iPhone XR and the Seeker. Which tier the
 * app runs is ONE constant (`MESH_VIDEO_TIER`), set from that measurement — no
 * per-sample switching (one controller, libwebrtc's own).
 */

import type { VideoCapture, VideoSendBudget } from "@/calling/media/videoSenderPolicy";

/** The mesh fallback table's rows: full, reduced at 3 connections, no video at 3. */
export type MeshVideoTier = "standard" | "reduced" | "audio_only";

/**
 * The tier this build runs. "standard" until that measurement says otherwise for
 * the oldest phones.
 */
export const MESH_VIDEO_TIER: MeshVideoTier = "standard";

/** The most peer connections a phone holds: a call of 4. */
export const MESH_MAX_PEER_CONNECTIONS = 3;

const MESH_CAPTURE: VideoCapture = { width: 640, height: 360, frameRate: 24 };
/** The reduced tier's capture at 3 connections (the fallback). */
const MESH_REDUCED_CAPTURE: VideoCapture = { width: 320, height: 180, frameRate: 15 };

const KBPS = 1000;
/** Per connection, by the number of connections (1 = an escalated call down to two people). */
const CAP_KBPS: Readonly<Record<number, number>> = { 1: 900, 2: 500, 3: 350 };
/** Where libwebrtc's estimate starts, by the number of connections. */
const START_KBPS: Readonly<Record<number, number>> = { 1: 600, 2: 450, 3: 300 };
const REDUCED_CAP_KBPS = 200;

/**
 * The budget for `peerConnections` (1-3) under `tier`. Throws on a count a
 * mesh cannot hold: a fourth connection is a bug upstream, never a value.
 */
export function meshVideoBudget(peerConnections: number, tier: MeshVideoTier): VideoSendBudget {
  const capKbps = CAP_KBPS[peerConnections];
  if (capKbps === undefined) {
    throw new Error(`a mesh call holds 1-3 peer connections, not ${peerConnections}`);
  }
  const atThree = peerConnections === MESH_MAX_PEER_CONNECTIONS;
  const reduced = atThree && tier === "reduced";
  const kbps = reduced ? REDUCED_CAP_KBPS : capKbps;
  const capture = reduced ? MESH_REDUCED_CAPTURE : MESH_CAPTURE;
  return {
    maxBitrateBps: kbps * KBPS,
    maxFramerate: capture.frameRate,
    startBitrateKbps: Math.min(START_KBPS[peerConnections], kbps),
    capture,
    // Written on every mesh budget, so a sender paused at three connections
    // sends again at two.
    active: !(atThree && tier === "audio_only"),
  };
}
