/**
 * The media side of a mesh call's pairs: the WebRTC
 * manager's per-peer events handed to the mesh handler, each party's remote
 * stream, and who is speaking (`SpeakingDetector`, one connection per person).
 * The picture-in-picture follows whoever speaks: CallManager's
 * PipVideoSource hears the speaking event, and hands the window a stream only
 * while that person's camera is on.
 */

import { logger } from "@/infrastructure/logger";
import { SpeakingDetector, type StatsLike } from "@/calling/media/speakingDetector";
import type { WebRTCManager } from "@/calling/managers/WebRTCManager";

/** What the media side tells the mesh handler. */
export interface MeshMediaEvents {
  /** A local candidate for one pair, to be sent to that party alone. */
  candidate(peerId: string, candidate: string): Promise<void>;
  connectionState(peerId: string, state: string): void;
  negotiationNeeded(peerId: string): Promise<void>;
  /** A remote stream arrived (its video track, when it has one, proves the camera on). */
  remoteStream(peerId: string, stream: MediaStream): void;
  speaking(peerId: string, isSpeaking: boolean, audioLevel: number): void;
  error(error: Error): void;
}

export class MeshMedia {
  private speaking: SpeakingDetector | null = null;

  constructor(private readonly events: MeshMediaEvents) {}

  /** Listen to `webrtc`'s pairs, and start reading who speaks on `peers()`. */
  attach(webrtc: WebRTCManager, peers: () => string[]): void {
    webrtc.on("ice:candidate", ({ peerId, candidate }) => {
      void this.events
        .candidate(peerId, JSON.stringify(candidate.toJSON()))
        .catch(err => logger.warn("call.mesh.ice_send_failed", { error: String(err) }));
    });
    webrtc.on("connection:state_changed", ({ peerId, state }) => {
      this.events.connectionState(peerId, state);
    });
    webrtc.on("negotiation:needed", ({ peerId }) => {
      void this.events
        .negotiationNeeded(peerId)
        .catch(err => logger.warn("call.mesh.renegotiation_failed", { error: String(err) }));
    });
    webrtc.on("track:added", ({ peerId, stream }) => {
      this.events.remoteStream(peerId, stream);
    });
    webrtc.on("error", ({ error }) => this.events.error(error));
    this.speaking?.stop();
    this.speaking = new SpeakingDetector(
      peers,
      peerId => webrtc.getConnectionStats(peerId) as Promise<StatsLike | null>,
      (peerId, isSpeaking, level) => this.events.speaking(peerId, isSpeaking, level),
    );
    this.speaking.start();
  }

  detach(): void {
    this.speaking?.stop();
    this.speaking = null;
  }
}
