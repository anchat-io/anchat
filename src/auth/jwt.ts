/**
 * JWT helpers — claim-read only, no signature verification.
 *
 * The orama gateway issues short-lived (15 min) wallet-session JWTs.
 * We need a cheap local check to know if our cached token is dead so
 * we can refresh BEFORE sending it and getting 401'd.
 *
 * We DO NOT verify the signature here — that's the gateway's job. We
 * only read the `exp` claim to detect expiry locally.
 */

import { Buffer } from "buffer";

interface JwtPayload {
  sub?: string;
  exp?: number; // seconds since epoch
  iat?: number;
  namespace?: string;
  /**
   * Namespace app custom claims resolved by the gateway's auth-claims-provider.
   * The AnChat account identity lives at `custom.account_id` (NESTED — NOT a
   * top-level field; reading it top-level returns undefined for EVERYONE, which
   * would gate out every registration = total push brick). Empty/absent for a
   * signup JWT minted before the wallets row exists.
   */
  custom?: Record<string, string>;
}

function base64UrlDecode(input: string): string {
  // Convert base64url → base64
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = padded.length % 4;
  const fullyPadded = padding ? padded + "=".repeat(4 - padding) : padded;
  // React Native global `atob` works on strings; for base64 → utf8 we
  // need a UTF-8 decode for non-ASCII content (rare in JWT claims).
  // eslint-disable-next-line no-undef
  if (typeof atob === "function") return atob(fullyPadded);
  // Fallback: Buffer, imported (a headless task has no global one
  // unless the boot installed it, and the source never relies on that).
  return Buffer.from(fullyPadded, "base64").toString("utf-8");
}

/**
 * Decode the JWT payload. Returns null if the input doesn't look like a
 * JWT. Does NOT verify the signature.
 */
export function decodeJwtPayload(jwt: string): JwtPayload | null {
  if (!jwt || typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = base64UrlDecode(parts[1]);
    return JSON.parse(json) as JwtPayload;
  } catch {
    return null;
  }
}

/**
 * Return the `exp` claim in milliseconds since epoch, or null if the
 * JWT is malformed or has no `exp`.
 */
export function parseJwtExp(jwt: string): number | null {
  const payload = decodeJwtPayload(jwt);
  if (!payload || typeof payload.exp !== "number") return null;
  return payload.exp * 1000;
}

/**
 * True if the JWT will expire within `marginMs` of now (default 60s).
 * `null`/malformed JWTs count as expired so the caller treats them as
 * "needs refresh".
 */
export function isJwtExpired(jwt: string, marginMs = 60_000): boolean {
  const expMs = parseJwtExp(jwt);
  if (expMs === null) return true;
  return Date.now() + marginMs >= expMs;
}

/**
 * The AnChat account identity from the JWT's NESTED `custom.account_id` claim,
 * or null when absent (a signup JWT minted before the wallets row exists).
 * The SFU join requires it to EQUAL the active userId, so a session
 * of another account (or one minted before the wallets row) is never used.
 */
export function getJwtAccountId(jwt: string | null | undefined): string | null {
  if (!jwt) return null;
  const payload = decodeJwtPayload(jwt);
  const accountId = payload?.custom?.account_id;
  return typeof accountId === "string" && accountId.length > 0 ? accountId : null;
}
