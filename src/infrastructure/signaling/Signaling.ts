/**
 * Signaling — ephemeral pub/sub channel riding the persistent WS rpc-router.
 *
 * Used for live, non-persistent messages that need fast fan-out: WebRTC
 * offer/answer, ICE candidates, mute toggles, ringing state, accept/reject,
 * timer sync, video-consent prompts. Payloads are sealed by the caller
 * (`CallSignaling` through `CallCrypto`) — this layer does not
 * encrypt; it only routes opaque blobs to topics.
 *
 * Wire path:
 *   - publish: invokes the `signaling.relay` server function, which publishes
 *     to the topic named — a 1:1 invite, to the callee's calls topic, and
 *     nothing else. We don't expose a raw "client publish" frame because the
 *     gateway needs an authn'd hop to decide whether the caller may post there.
 *   - sendToCall: invokes `signaling.relay` with the call, which delivers the
 *     frame to each CURRENT party of it but the sender, on their own inbox
 *     (`user/<uid>/call-signal`), deciding who they are when it is sent. There is no call topic to publish or subscribe to.
 *   - subscribe: forwards to `RpcClient.subscribe(topic, handler)` — the
 *     persistent WS already multiplexes pubsub events alongside RPCs.
 *
 * Design notes:
 *   - Ephemeral pub/sub for signaling,
 *     server-mediated. SFU-relayed signaling can layer on top later for
 *     in-call ICE without touching this surface.
 *   - For cross-device persistent state (call.start / call.end / call history)
 *     the use cases enqueue outbox rows; that is NOT this layer's concern.
 */

import type { RpcClient, WireEvent } from "@/infrastructure/sync/types";

interface SignalingPublishOptions {
  /** Per-publish RPC timeout (ms). Defaults to RpcClient default. */
  timeoutMs?: number;
}

/** A call frame's options: the publish's, and whom of the call it is for. */
interface CallFrameOptions extends SignalingPublishOptions {
  /**
   * One party of the call: the relay delivers the frame to
   * that party only, refused `not_a_party` when they are not a current party.
   * A mesh call's offer, answer and candidates are for one pair. Absent: every
   * current party but the sender, as a 1:1 call and a Space send.
   */
  to?: string;
}

export interface SignalingMessage<TData = unknown> {
  /** Logical signal type — caller-defined (e.g. "call.invite", "call.ice_candidate"). */
  type: string;
  /** Opaque payload — typically pre-encrypted by the caller. */
  data: TData;
  /** Author user id; the gateway stamps this if absent. */
  userId?: string;
  /** Optional conversation context (helps server-side auth/filtering). */
  conversationId?: string;
  /** Caller-generated unique id for deduplication on the receiver side. */
  eventId?: string;
  /** Wall-clock when the publisher generated the message. */
  timestamp?: number;
  /**
   * The call a frame on the call-signal inbox is of — written by
   * signaling-relay over anything the sender put there: the call it checked
   * the sender's partyhood in. Never sent by a client.
   */
  callId?: string;
}

/**
 * The shape `RpcClient.subscribe` hands back to a subscriber. We re-export it
 * so call-site code can type its handlers without importing sync internals.
 */
type SignalingEvent<TData = unknown> = WireEvent<TData>;

export interface ISignaling {
  publish<TData = unknown>(
    topic: string,
    message: SignalingMessage<TData>,
    opts?: SignalingPublishOptions,
  ): Promise<void>;
  /** A call's frame, to every current party of `callId` but this account (or to `opts.to`). */
  sendToCall<TData = unknown>(
    callId: string,
    message: SignalingMessage<TData>,
    opts?: CallFrameOptions,
  ): Promise<void>;
  subscribe<TData = unknown>(
    topic: string,
    handler: (event: SignalingEvent<TData>) => void,
  ): () => void;
}

export class Signaling implements ISignaling {
  constructor(private readonly rpc: RpcClient) {}

  async publish<TData = unknown>(
    topic: string,
    message: SignalingMessage<TData>,
    opts: SignalingPublishOptions = {},
  ): Promise<void> {
    await this.rpc.invoke<{ topic: string; message: SignalingMessage<TData> }, { ok: boolean }>(
      "signaling.relay",
      { topic, message },
      { timeoutMs: opts.timeoutMs },
    );
  }

  async sendToCall<TData = unknown>(
    callId: string,
    message: SignalingMessage<TData>,
    opts: CallFrameOptions = {},
  ): Promise<void> {
    await this.rpc.invoke<
      { call_id: string; message: SignalingMessage<TData>; to?: string },
      { ok: boolean; delivered: number }
    >(
      "signaling.relay",
      opts.to === undefined
        ? { call_id: callId, message }
        : { call_id: callId, to: opts.to, message },
      { timeoutMs: opts.timeoutMs },
    );
  }

  subscribe<TData = unknown>(
    topic: string,
    handler: (event: SignalingEvent<TData>) => void,
  ): () => void {
    return this.rpc.subscribe(topic, handler as (event: WireEvent) => void);
  }
}
