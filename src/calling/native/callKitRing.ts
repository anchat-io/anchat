/**
 * Which ring a native call surface shows, and the CallKit UUID it shows it
 * under. Pure: no CallKit, no I/O.
 *
 * A 1:1 call rings once, and its CallKit UUID is its call id (one
 * identity across the AppDelegate, JS and CallKit). A GROUP call keeps its id
 * across re-invitations, and CallKit remembers a UUID the user declined: under
 * the call id, iOS refused every later ring of the same group call (the lock screen stayed dark while the app rang 30 s, even after a
 * force-quit). So each ring of a group call has a UUID of its own, derived from
 * the call id and the ring's id: the SEAT the person was rung onto
 * (a person added again is rung onto a new seat), named alike by the ring seal's
 * `ring_id` (opened in the PushKit / Android handler, handed to JS as the wake's
 * `startedAt`) and by the sealed `group.seat` the ring's deposit carries.
 *
 * The derivation is mirrored in the AppDelegate (`meshRingCallUUID`, written
 * by plugins/withPushKitAppDelegate.js), which reports a VoIP push to CallKit
 * before any JS runs. tests/vectors/callkit-mesh-ring-uuid.json holds both to
 * the same answers.
 */

import { sha256 } from "@/data/crypto/core";

/** A 1:1 call's ring, or one invitation into a group call. */
export type NativeRing = { kind: "direct" } | { kind: "mesh"; ringId: string };

export const DIRECT_RING: NativeRing = { kind: "direct" };

/** The domain label of the derivation: never changed, or a ring gets two names. */
export const MESH_RING_UUID_LABEL = "anchat-callkit-mesh-ring-v1";

/**
 * The CallKit UUID of the ring `ringId` of the group call `callId`: the first
 * 16 bytes of SHA-256(label || 0x00 || lower-case call id || 0x00 || ring id),
 * version 8 and the RFC 9562 variant set (the name-based SHA-256 layout of its
 * Appendix B.2), lower case. Never equal to a call id: those are version 4.
 */
export function meshRingUuid(callId: string, ringId: string): string {
  const enc = new TextEncoder();
  const parts = [
    enc.encode(MESH_RING_UUID_LABEL),
    enc.encode(callId.toLowerCase()),
    enc.encode(ringId),
  ];
  const input = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + parts.length - 1);
  let at = 0;
  parts.forEach((p, i) => {
    if (i > 0) input[at++] = 0;
    input.set(p, at);
    at += p.length;
  });
  const b = sha256(input).slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The CallKit UUID of `ring` of `callId`: the call id itself for a 1:1 call. */
export function callKitUuidOf(callId: string, ring: NativeRing): string {
  return ring.kind === "mesh" ? meshRingUuid(callId, ring.ringId) : callId;
}

/**
 * The ring a call push names: a group ring is `callKind: "mesh"`, its
 * invitation `startedAt` (the server's `invited_at`). A mesh push without one
 * breaks the contract and throws, naming the key: the decline route is chosen
 * from what the push said, and a guess would send it down the 1:1 path, which
 * the server refuses for a group call.
 */
export function ringOfPush(data: Record<string, unknown>): NativeRing {
  if (data.callKind !== "mesh") return DIRECT_RING;
  const ringId = data.startedAt;
  if (typeof ringId !== "string" || ringId === "") {
    throw new Error("group call push: startedAt (the invitation) is not a non-empty string");
  }
  return { kind: "mesh", ringId };
}

/**
 * The UUID the AppDelegate reported a VoIP push under, computed the way it
 * computes it: a mesh push with its invitation gets the ring's UUID, anything
 * else the call id. The AppDelegate must report every push to CallKit, so it
 * never refuses one; this mirrors it exactly, so JS can end what it reported.
 */
export function reportedUuidOfPush(data: Record<string, unknown>, callId: string): string {
  const ringId = data.startedAt;
  if (data.callKind === "mesh" && typeof ringId === "string" && ringId !== "") {
    return meshRingUuid(callId, ringId);
  }
  return callId;
}

/** A log's name for a ring: its invitation, or null for a 1:1 call. */
export function ringIdOf(ring: NativeRing): string | null {
  return ring.kind === "mesh" ? ring.ringId : null;
}

/**
 * The key a ring is remembered under when its end came before it: a 1:1 call's id
 * (it rings once), a group call's id AND the invitation (`ringId`), because a group call keeps its
 * id across re-invitations and each is a ring of its own. Mirrored in `RingMemory.kt`.
 */
export function ringMemoryKey(callId: string, ringId: string): string {
  return ringId === "" ? callId : `${callId}|${ringId}`;
}

/** The fields a log line adds for a ring: the invitation of a group ring, nothing for a 1:1 call's. */
export function ringFields(ring: NativeRing): { ringId?: string } {
  return ring.kind === "mesh" ? { ringId: ring.ringId } : {};
}
