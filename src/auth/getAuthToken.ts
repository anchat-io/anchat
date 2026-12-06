/**
 * getAuthToken — shared helper for fetching the current wallet-session JWT.
 *
 * Reads ONLY the JWT (never falls back to the namespace API key, which
 * would be rejected as Bearer by the gateway). Drops tokens that have
 * already expired so callers don't waste a round-trip getting 401'd —
 * caller is expected to trigger a refresh when null is returned.
 *
 * Polls briefly when null on the very first call so boot-time RPCs that
 * race the auth flow wait instead of failing AUTH_REQUIRED permanently.
 */

import { isJwtExpired } from "./jwt";

const DEFAULT_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 100;

export async function getAuthToken(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string | null> {
  const fast = readSync("fast");
  if (fast) return fast;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    const t = readSync("poll");
    if (t) return t;
  }
  // Last-chance: storage read for the cold-start case where the SDK was
  // initialised but `auth.currentJwt` hasn't been refreshed yet. Returning
  // null here is the expected signal that callers should kick a refresh —
  // WsRpcClient and authRpc handle that path and log it, so we don't log
  // again here to avoid drowning the console.
  return await readAsync();
}

function readSync(stage: "fast" | "poll"): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@/infrastructure/sync/connection") as {
      getConnectionLayer: () => { getJwt: () => string | null };
    };
    const tok = mod.getConnectionLayer().getJwt();
    if (!tok) return null;
    // Expired tokens are useless — don't send them. Returning null
    // pushes the caller to either refresh or surface the auth gap.
    if (isJwtExpired(tok)) return null;
    return tok;
  } catch {
    return null;
  }
}

async function readAsync(): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@/infrastructure/sync/connection") as {
      getConnectionLayer: () => { getJwtAsync: () => Promise<string | null> };
    };
    const tok = await mod.getConnectionLayer().getJwtAsync();
    if (!tok) return null;
    if (isJwtExpired(tok)) return null;
    return tok;
  } catch {
    return null;
  }
}
