/**
 * Why the gateway refused a WebSocket upgrade.
 *
 * The attestation policy refuses an upgrade with an HTTP 403 carrying its code
 * (Orama `attestationMiddleware`), and the platform's WebSocket hands over
 * neither the status nor the body: the socket just closes. The same middleware
 * judges a plain request to the same path with the same token, so the gateway
 * is asked again that way and its answer read.
 */

import type { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { isGatewayPolicyRefusal, type GatewayPolicyRefusal } from "./types";

/**
 * What a refused upgrade was refused FOR, when the gateway names it: the attestation policy's
 * code, or `DEVICE_REVOKED` — the token's device was revoked (a removed device; a recovering
 * phone whose recovery `recovery.cancel` stopped, which denies its session). The
 * revocation is a SUSPICION the session manager's refresh settles (its judge), never acted on
 * here; it is told apart only so the socket stops reconnecting on a token that is refused for
 * good and asks for that refresh, as a 4410 close does.
 */
export type UpgradeRefusal = GatewayPolicyRefusal | "DEVICE_REVOKED";

/**
 * Why the gateway refused this token at the socket's path, or null when it named neither
 * (anything else it answered, the socket's own close already said).
 */
export async function upgradeRefusalOf(
  wsUrl: string,
  token: string,
  fetchImpl: typeof noStoreFetch,
): Promise<UpgradeRefusal | null> {
  const url = wsUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status !== 403) return null;
  const text = await res.text();
  let code: unknown = null;
  try {
    code = (JSON.parse(text) as { code?: unknown }).code;
  } catch {
    return null;
  }
  // MUTATION: DEVICE_REVOKED read as null — a recovering phone whose recovery was stopped
  // reconnects on its refused token for ever, its screen saying "couldn't check" (ADM-009).
  if (code === "DEVICE_REVOKED") return "DEVICE_REVOKED";
  return isGatewayPolicyRefusal(code) ? code : null;
}
