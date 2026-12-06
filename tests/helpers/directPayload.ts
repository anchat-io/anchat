/**
 * A fan-out of envelopes, one per device, carried as one string — a TEST VEHICLE.
 *
 * No production code has such a payload any more: the DM's `message.create`
 * fan-out (`{type: "direct", v: 5, suite, to}`) was deleted with its last writer
 * and reader, and every envelope travels alone (a deposit, a device
 * mail, a call frame's own entry). The two-party specs still hand a whole send to
 * the other side in one value, so this keeps the old shape for them, and
 * `openAddressed` picks this device's envelope out of it and opens it the one way
 * production opens an envelope (`openDirectEnvelope`).
 */
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import {
  openDirectEnvelope,
  type DecryptDirectMessageDeps,
  type DecryptDirectMessageResult,
} from "@/core/use-cases/messages/decryptDirectMessage";
import type { ReadVia } from "@/infrastructure/db";

export function directPayloadV5(payload: { envelopes: Map<string, Uint8Array> }): string {
  const to: Record<string, string> = {};
  for (const [deviceId, envelope] of payload.envelopes) to[deviceId] = toBase64(envelope);
  return JSON.stringify({ type: "direct", v: 5, suite: 1, to });
}

/** The envelopes of a `directPayloadV5` string. Throws on anything else. */
export function parseDirectPayload(json: string): { envelopes: Map<string, Uint8Array> } {
  const p = JSON.parse(json) as { type?: unknown; to?: Record<string, string> };
  if (p.type !== "direct" || typeof p.to !== "object" || p.to === null) {
    throw new Error("not a test fan-out");
  }
  return { envelopes: new Map(Object.entries(p.to).map(([d, e]) => [d, fromBase64(e)])) };
}

/** This device's envelope of a test fan-out, opened; the deleted wrapper's two refusals kept. */
export async function decryptDirectMessage(
  input: { payload: string; senderUserId: string; nowMs: number; via: ReadVia },
  deps: DecryptDirectMessageDeps,
): Promise<DecryptDirectMessageResult> {
  let envelope: Uint8Array | undefined;
  try {
    envelope = parseDirectPayload(input.payload).envelopes.get(deps.selfDeviceId);
  } catch (err) {
    return { ok: false, reason: "malformed", detail: err instanceof Error ? err.message : "" };
  }
  if (!envelope) return { ok: false, reason: "not-addressed-to-this-device" };
  const { payload: _p, ...origin } = input;
  return openDirectEnvelope(envelope, origin, deps);
}
