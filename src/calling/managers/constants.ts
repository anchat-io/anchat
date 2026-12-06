/**
 * Call Manager Constants
 */

export const RING_TIMEOUT_MS = 30000; // 30 seconds (callee answer window)
// Post-answer ICE deadline: once CONNECTING, if the peer connection never
// reaches CONNECTED within this window the call has failed (most often orama
// TURN allocation returning ZERO relay candidates under force-relay, where
// onIceConnectionStateChange may never emit "failed"). Reaped so the call ends
// and the camera/mic FGS releases instead of hanging. Shorter than the ring
// window — a connect that hasn't happened in 20s won't happen.
export const CONNECT_TIMEOUT_MS = 20000; // 20 seconds
// 10 seconds for ICE restart
export const RECONNECT_TIMEOUT_MS = 30000; // 30 seconds to reconnect
export const ICE_RESTART_DELAY_MS = 2000; // 2 seconds delay before attempting ICE restart
// An ICE restart offer is sent until it is answered (P2PCallHandler
// .sendRestartOffer): again every RESTART_OFFER_RETRANSMIT_MS while it is still
// the offer outstanding, waiting at most RESTART_OFFER_RESEND_WAIT_MS for
// signaling when a send fails, RESTART_OFFER_MAX_ATTEMPTS tries in all — which
// spans the reconnect timeout (RECONNECT_TIMEOUT_MS), where the call ends anyway.
export const RESTART_OFFER_MAX_ATTEMPTS = 10;
export const RESTART_OFFER_RESEND_WAIT_MS = 10000;
export const RESTART_OFFER_RETRANSMIT_MS = 3000;
// Debounce for video toggle

// Ghost-ring guards (Bug A): a late-delivered or reordered invite must never
// ring for a call that's already over.
// - STALE_INVITE_MS: drop an invite whose caller-stamped timestamp is older than
//   this. ≥ 2× RING_TIMEOUT_MS so an invite arriving after the caller's ring
//   window closed can never still be ringing on the caller side (absorbs skew).
export const STALE_INVITE_MS = 60000;
// One rule for every reader of a ring's caller-stamped start (the manager's guard,
// and the iPhone's VoIP path when no manager is seated yet to ask): a stamp further
// than the window either side of now is no ring. No stamp is not stale.
export function isStaleInviteAt(timestamp: number | undefined, now: number): boolean {
  if (!timestamp) return false;
  const age = now - timestamp;
  return age > STALE_INVITE_MS || age < -STALE_INVITE_MS;
}
// - CANCELLED_CALLID_TTL_MS: remember an end/cancel for a callId long enough to
//   beat the reorder window where the cancel lands before the invite.
export const CANCELLED_CALLID_TTL_MS = 60000;
// - MAX_CANCELLED_CALLIDS: hard memory bound on the cancelled-callId map under a
//   flood (TTL alone is insufficient; evict oldest beyond this).
export const MAX_CANCELLED_CALLIDS = 256;
// - RING_END_WORD_MS: how long a ring the CALLER's ring end stopped waits for the
//   account's own word that another of its devices answered, before it is kept as
//   missed. The caller's ring end is one seal for a cancel and for "taken"; the
//   answering device's own `call.taken` is sent the moment it answers, so it is
//   already in flight when the caller's end lands.
export const RING_END_WORD_MS = 5000;

// Video sender cap for mobile networks (all 1:1 media is TURN-relayed, so this
// is also the per-leg relay budget). ~900 kbps is 540p's budget, which is why a
// 1:1 call captures 540p and not 720p (libwebrtc starts 720p only
// from 1.5 Mbps). Retune when the orama relay-capacity numbers land.
export const VIDEO_MAX_BITRATE_BPS = 900_000;
// The 1:1 sender's frame-rate cap: the capture's own rate. What is sent below it
// is libwebrtc's to decide.
export const VIDEO_MAX_FRAMERATE = 30;
// 1:1 camera capture: fixed for the whole call, on both platforms.
// What is SENT is libwebrtc's own adaptation of it (bandwidth estimate, quality
// scaler, "balanced"), the one controller: an app ladder that changed the
// capture or the encoder's scale on top of it cut what was sent, which capped
// the estimate at 1.5x of that, which kept the ladder down.
export const VIDEO_CAPTURE_WIDTH = 960;
export const VIDEO_CAPTURE_HEIGHT = 540;
export const VIDEO_CAPTURE_FRAME_RATE = 30;
// What the sender gives up under congestion: WebRTC's own default for a camera
// source. "maintain-framerate" left resolution as the only thing it could shed
// (blocky 720p at ~400 kbps). On iOS it reaches libwebrtc
// only through the patched bridge (patches/react-native-webrtc.patch):
// the stock one handed the string to an NSNumber property, read as Disabled.
export const VIDEO_DEGRADATION_PREFERENCE = "balanced";
// Where libwebrtc's bandwidth estimate starts, kbps (`x-google-start-bitrate` on
// every video codec of our SDP, `media/sdpStartBitrate.ts`). Its default is
// 300 kbps: the first seconds of a call went out QVGA-sized and probed from
// there. 600 is under the 900 kbps cap and the relay's budget.
export const VIDEO_START_BITRATE_KBPS = 600;

// Vanilla-ICE gathering cap for invite/ICE-restart offers: with
// iceTransportPolicy:relay gathering completes in ~0.3-1.5s (measured
// on a test network), so 3s comfortably bounds the wait without
// stalling call setup when a TURN leg is slow. On cap expiry the offer is
// sent with whatever gathered — trickle remains the supplement.
export const ICE_GATHERING_CAP_MS = 3000;
