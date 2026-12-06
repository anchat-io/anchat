/**
 * `link.relay` over the gateway with NO session: the new phone
 * has none, and the existing one must not name its account to the relay. The
 * rendezvous secret from the QR is the credential; `open` is paid with a blind
 * link token. Every refusal is turned into the link's own name here
 * (`serverless/link-relay`), so the machines never read a server code.
 */

import { authRpcInvoke } from "@/auth/authRpc";
import {
  DeviceLinkError,
  LINK_SLOT_BYTES,
  LINK_SLOTS,
  type LinkSlot,
} from "@/data/crypto/v2/deviceLink";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import {
  LinkRelayTransientError,
  linkAbortReason,
  type LinkRelay,
  type LinkTokenWire,
} from "@/core/use-cases/deviceLink/linkRelay";

const LINK_RELAY_OP = "link.relay";
const CALL_MS = 15_000;

interface Refusal {
  code?: unknown;
  retryable?: unknown;
  details?: Record<string, unknown>;
  message?: unknown;
}

/**
 * The relay's refusal as the link names it. Transient: the transport, the
 * storage, a namespace not configured yet (retryable codes). Final: the rest,
 * each by its reason.
 */
export function linkRelayFailure(err: unknown): Error {
  const e = (typeof err === "object" && err !== null ? err : {}) as Refusal;
  const code = typeof e.code === "string" ? e.code : null;
  const reason = typeof e.details?.reason === "string" ? e.details.reason : null;
  const detail = `${code ?? "transport"}${reason ? ` ${reason}` : ""}`;
  if (code === null || e.retryable === true || code === "STORAGE_ERROR") {
    return new LinkRelayTransientError(detail);
  }
  switch (reason) {
    case "rendezvous_unknown":
    case "rendezvous_expired":
      return new DeviceLinkError("link-rendezvous-gone", null, detail);
    case "slot_taken":
      return new DeviceLinkError("link-slot-taken", null, detail);
    case "token_invalid":
    case "token_spent":
      return new DeviceLinkError("link-token-unavailable", null, detail);
    case "link_get_budget":
      return new DeviceLinkError("link-expired", null, detail);
    default:
      // slot_out_of_order, rendezvous_exists, a shape refusal: a defect of this
      // build or of the relay, never a state of the link. Said as it came.
      return new Error(`link.relay refused: ${detail}`);
  }
}

/** One relay call; the link's signal ends it in flight with the link's own reason. */
async function call<Res>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Res> {
  try {
    return await authRpcInvoke<Record<string, unknown>, Res>(LINK_RELAY_OP, payload, {
      withoutSession: true,
      timeoutMs: CALL_MS,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw linkAbortReason(signal);
    throw linkRelayFailure(err);
  }
}

function blobOf(text: unknown): Uint8Array {
  if (typeof text !== "string") throw new Error("link.relay: a slot without a blob");
  const bytes = fromBase64(text);
  if (bytes.length !== LINK_SLOT_BYTES || toBase64(bytes) !== text) {
    throw new Error("link.relay: a slot blob of the wrong size or spelling");
  }
  return bytes;
}

export const linkRelayRpc: LinkRelay = {
  async open({
    rvId,
    authHash,
    token,
    signal,
  }: {
    rvId: Uint8Array;
    authHash: Uint8Array;
    token: LinkTokenWire;
    signal?: AbortSignal;
  }) {
    const res = await call<{ expires_at_ms?: unknown }>(
      {
        action: "open",
        rv_id: toHex(rvId),
        auth_hash: toHex(authHash),
        token,
      },
      signal,
    );
    if (typeof res.expires_at_ms !== "number") throw new Error("link.relay open: no expires_at_ms");
    return { expiresAtMs: res.expires_at_ms };
  },
  async put({ rvId, auth, slot, blob, signal }) {
    if (blob.length !== LINK_SLOT_BYTES) throw new Error("link.relay put: a blob is 4096 bytes");
    await call<{ ok?: unknown }>(
      {
        action: "put",
        rv_id: toHex(rvId),
        auth: toHex(auth),
        slot,
        blob: toBase64(blob),
      },
      signal,
    );
  },
  async get({ rvId, auth, afterSlot, signal }) {
    const res = await call<{ slots?: unknown }>(
      {
        action: "get",
        rv_id: toHex(rvId),
        auth: toHex(auth),
        after_slot: afterSlot,
      },
      signal,
    );
    if (!Array.isArray(res.slots)) throw new Error("link.relay get: no slots");
    return res.slots.map((s: unknown) => {
      const row = s as { slot?: unknown; blob?: unknown };
      if (!(LINK_SLOTS as readonly unknown[]).includes(row.slot)) {
        throw new Error("link.relay get: a slot number out of range");
      }
      return { slot: row.slot as LinkSlot, blob: blobOf(row.blob) };
    });
  },
};
