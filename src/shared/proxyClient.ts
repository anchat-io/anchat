/**
 * Proxy Client Utility
 * Routes external HTTP requests through the Anyone network proxy.
 *
 * Every answer that crosses this module is a third party's claim, and every request a
 * wait on a network nobody here controls. So: a JSON answer reaches its caller
 * only through the caller's own validator (`proxyFetchJson`), an image only when it says
 * it is one and is of a bounded size (`proxyFetchImage`), the allowlist is matched by
 * host, and the direct IPFS-gateway requests have a deadline of their own.
 */

import { getClient } from "@/infrastructure/sdk/client";
import { getAuthToken } from "@/auth/getAuthToken";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import { ensureStorageReadSession } from "@/data/attachments/storageAuth";
import { Buffer } from "buffer";
import { logger } from "@/infrastructure/logger";
import { fetchWithin } from "@/infrastructure/sdk/boundedFetch";
import { noStoreFetch } from "@/infrastructure/sdk/noStoreFetch";
import { AttachmentReleasedError, isStorageNotFound } from "@/shared/storageAvailability";
import { AccountScopedMap } from "@/shared/accountScopedMap";
import { activeMediaAccount } from "@/shared/mediaPaths";

/**
 * The bound a proxied request (`/v1/proxy/anon`) is meant to have: the figure the
 * callers' own comments assume. NOT applied yet, and on purpose not imitated with a JS
 * race, which would leave the request running behind a caller told it failed. The SDK
 * takes `proxyAnon(request, { timeout, signal })` since 0.4.10 (an abort stops the
 * request at the socket); until the calls here pass it, a proxied request is bounded
 * by the SDK's own default timeout (60 s, `core/http.ts`).
 */
export const PROXY_DEADLINE_MS = 15_000;

/**
 * The bound of ONE direct IPFS-gateway request. React Native's fetch has none (OkHttp
 * is built with every timeout at 0), so a half-open gateway held the image for ever.
 * The whole direct path is at most this times the number of candidates (three).
 */
export const IPFS_GATEWAY_DEADLINE_MS = 10_000;

/** The largest image, decoded, this module turns into a data URI. */
export const PROXY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A proxied answer that is not what the caller accepts: not JSON, or refused by the
 * caller's validator. Names the host and which of the two, never the content (the
 * content is a third party's, and may be anything, an address included). A validator
 * that NAMES its refusal (an Error with a `refusal` code of ours, e.g. GeoJS's
 * "no-location") has that name kept in `refusal`, so a reader can tell "the third party
 * answered that it has nothing" from "the answer is malformed"; null otherwise.
 */
export class ProxyResponseInvalidError extends Error {
  constructor(
    readonly host: string,
    readonly reason: "not-json" | "rejected",
    readonly refusal: string | null = null,
  ) {
    super(
      reason === "not-json"
        ? `the answer proxied from ${host} is not JSON`
        : refusal !== null
          ? `the answer proxied from ${host} was refused by its reader: ${refusal}`
          : `the answer proxied from ${host} is not the shape its reader accepts`,
    );
    this.name = "ProxyResponseInvalidError";
  }
}

/** The name a validator gave its refusal: a short code of ours, never the answer's content. */
const REFUSAL_NAME = /^[a-z][a-z-]{0,39}$/;
function refusalNameOf(err: unknown): string | null {
  const refusal = (err as { refusal?: unknown } | null)?.refusal;
  return typeof refusal === "string" && REFUSAL_NAME.test(refusal) ? refusal : null;
}

/** An image answer refused: it does not say it is an image, or it is larger than the bound. */
export class ProxyImageRefusedError extends Error {
  constructor(
    readonly host: string,
    readonly reason: "not-image" | "too-large",
  ) {
    super(
      reason === "not-image"
        ? `the answer from ${host} is not an image`
        : `the image from ${host} is larger than ${PROXY_IMAGE_MAX_BYTES} bytes`,
    );
    this.name = "ProxyImageRefusedError";
  }
}

/**
 * The user JWT for a proxy call, minting a fresh one if the current one aged out.
 *
 * `getAuthToken()` deliberately returns null for an EXPIRED token so callers do
 * not burn a round-trip on a guaranteed 401 — its documented contract is that the
 * caller then triggers a refresh. The RPC clients honour it (authRpc,
 * WsRpcClient); this module did not, so once the JWT aged out EVERY proxy call
 * failed permanently — token logos and the fiat price stopped loading — while the
 * already-authenticated WebSocket kept working, because it authenticated at
 * connect time and the session persists.
 *
 * The gap is designed-in on the other side too: JwtSessionManager, when the JWT is
 * already past exp, explicitly declines to act ("Do NOT proactively refresh from
 * here — the reactive 401 path is the right path"). Nothing mints a token unless a
 * reactive caller asks, and this module was a reactive caller that never asked.
 *
 * `requestRefresh()` dedupes concurrent callers on its own `inFlight` promise, so a
 * batch of image fetches triggers ONE refresh, not one per image.
 *
 * Returns null only when a refresh could not produce a token either — a real auth
 * gap, which every call site still surfaces rather than swallowing.
 */
async function getProxyAuthToken(): Promise<string | null> {
  const existing = await getAuthToken();
  if (existing) return existing;
  try {
    const { getJwtSessionManager } = await import("@/infrastructure/auth");
    await getJwtSessionManager().requestRefresh();
  } catch (err) {
    console.warn("[ProxyClient] requestRefresh threw:", err);
    return null;
  }
  return await getAuthToken();
}

/**
 * Proxied GET answers (in memory): the body as text, before any reader validates it.
 * Every read validates again, so the cache holds no claim anyone has accepted.
 */
const responseCache = new Map<string, { body: string; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Hosts that are proxied through the Anyone network. A URL is allowed when its host
 * IS an entry or a subdomain of one (`gateway.ipfs.io` for `ipfs.io`); never by
 * substring, which let `ipfs.io.evil.example` and `notipfs.io` through.
 */
const PROXY_ALLOWLIST = [
  // Helius (Solana RPC) + Alchemy (EVM RPC) are no longer proxyFetched —
  // the wallet hooks route them through the JWT-gated rpc-solana/rpc-evm
  // serverless proxy (keys in namespace secrets). nftVerification still uses
  // Helius but via a direct fetch (pre-auth onboarding), which doesn't go
  // through this allowlist — so both RPC providers are dropped here.
  "crossmint.myfilebase.com",
  "ipfs.io",
  // GeoJS replaced ipapi.co for the header location: ipapi's
  // free per-IP quota was consumed collectively by the shared Anyone exit IP →
  // persistent 429s. Geolocating the EXIT node is intended behavior here
  // (the header shows the anonymized location, not the user's real one).
  "get.geojs.io",
  "api.ipify.org",
  "ip-api.com",
  // Bitcoin is not here: every Esplora read goes through rpc-btc-http.
];

type ProxyRequest = {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
};

type ProxyResponse = {
  status_code: number;
  headers: Record<string, string>;
  body: string;
  error?: string;
};

type NetworkProxyClient = {
  proxyAnon: (request: ProxyRequest) => Promise<ProxyResponse>;
};

function getNetworkProxyClient(client = getClient()): NetworkProxyClient {
  const network = client.network as unknown as Partial<NetworkProxyClient>;
  if (!network || typeof network.proxyAnon !== "function") {
    throw new Error("[ProxyClient] Network proxy is unavailable");
  }
  return network as NetworkProxyClient;
}

/** The URL's host, or null when it is no URL. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Whether `host` is an allowlisted host or a subdomain of one. */
function isAllowedHost(host: string): boolean {
  // MUTATION: `host.includes(entry)` again — `ipfs.io.evil.example` and `notipfs.io` are proxied.
  return PROXY_ALLOWLIST.some(entry => host === entry || host.endsWith(`.${entry}`));
}

/** The answer's headers, keyed lowercase. */
function lowercaseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.entries(headers || {}).reduce<Record<string, string>>((acc, [key, value]) => {
    acc[key.toLowerCase()] = value;
    return acc;
  }, {});
}

/** The media type of a Content-Type header, lowercase, without its parameters. */
function mediaType(contentType: string | null | undefined): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/** What a JSON request may carry. */
export interface ProxyJsonOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * One request through the Anyone network, its body as text. THROWS if the host is
 * not allowlisted or the proxy request fails — there is NO fallback to a direct
 * fetch (every external request goes through the proxy; a failure surfaces).
 */
async function proxyRequest(
  url: string,
  host: string,
  options: ProxyJsonOptions,
): Promise<{ status: number; body: string; remember: (() => void) | null }> {
  if (!isAllowedHost(host)) {
    throw new Error(
      `[ProxyClient] host not in allowlist: ${host}. All external requests must go through proxy.`,
    );
  }

  const method = (options.method || "GET").toUpperCase();
  const cacheKey = `${method}:${url}:${options.body ?? ""}`;
  if (method === "GET") {
    const cached = responseCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp <= CACHE_TTL) {
      return { status: 200, body: cached.body, remember: null };
    }
    if (cached) responseCache.delete(cacheKey);
  }

  const proxyClient = getNetworkProxyClient(getClient());
  // /v1/proxy/anon requires a resident USER JWT.
  // getAuthToken() reads ONLY the real JWT and briefly polls at boot, so a
  // request racing the auth flow WAITS for the JWT to land instead of firing
  // a doomed call with none.
  const jwt = await getProxyAuthToken();
  if (!jwt) {
    throw new Error("[ProxyClient] No user JWT available. Cannot make proxy request.");
  }

  const proxyReq: ProxyRequest = { url, method, headers: options.headers ?? {} };
  if (options.body !== undefined) proxyReq.body = options.body;
  // Bounded by the SDK's own default timeout, not by PROXY_DEADLINE_MS: see there.
  const proxyRes = await proxyClient.proxyAnon(proxyReq);

  // The gateway base64-encodes response bodies; a JSON answer is decoded here
  // (decoding base64 never throws: a body that is not base64 fails the parse).
  const contentType = lowercaseHeaders(proxyRes.headers)["content-type"] || "";
  const body =
    contentType.includes("application/json") && proxyRes.body
      ? Buffer.from(proxyRes.body, "base64").toString("utf-8")
      : proxyRes.body;

  // Not cached here: only an answer its reader ACCEPTED is kept, by the
  // reader, through `remember`. A body cached before its validator saw it was served for
  // five minutes to every retry of a lookup that had refused it, none of them asking again.
  const remember =
    method === "GET" && proxyRes.status_code === 200
      ? () => responseCache.set(cacheKey, { body, timestamp: Date.now() })
      : null;
  return { status: proxyRes.status_code, body, remember };
}

/**
 * A JSON request through the Anyone network, its answer accepted only by `parse`.
 * The validator is required and is the answer's type: there is no default and no
 * `any`. A body that is not JSON, or that `parse` throws on, is a
 * `ProxyResponseInvalidError` naming the host.
 */
export async function proxyFetchJson<T>(
  url: string,
  parse: (raw: unknown) => T,
  options: ProxyJsonOptions = {},
): Promise<T> {
  const host = hostOf(url);
  if (host === null) throw new Error("[ProxyClient] not a URL");
  const response = await proxyRequest(url, host, {
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  if (response.status < 200 || response.status > 299) {
    throw new Error(`HTTP ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(response.body);
  } catch {
    throw new ProxyResponseInvalidError(host, "not-json");
  }
  let accepted: T;
  try {
    accepted = parse(raw);
  } catch (err) {
    // MUTATION: the validator's refusal passed through as the caller's data, or with
    // its message (which may quote the content) — the error names the host only, and
    // the refusal's own name when the validator gave one.
    throw new ProxyResponseInvalidError(host, "rejected", refusalNameOf(err));
  }
  // MUTATION: the body cached before the validator — a refused answer is re-read by every
  // retry for five minutes without asking.
  response.remember?.();
  return accepted;
}

/** The IPFS gateways whose URLs are fetched directly, in the order tried after the original. */
const ALTERNATE_IPFS_GATEWAYS = ["https://dweb.link/ipfs/", "https://gateway.pinata.cloud/ipfs/"];

/** A direct gateway request with a deadline: past it, `RequestDeadlineError` by name. */
const gatewayFetch = fetchWithin(noStoreFetch, IPFS_GATEWAY_DEADLINE_MS);

/**
 * An image as a base64 data URI, for React Native's Image. IPFS URLs are read from
 * storage, public IPFS-gateway URLs directly, anything else through the proxy. An
 * answer that does not say it is an image, or is larger than `PROXY_IMAGE_MAX_BYTES`
 * decoded, is a `ProxyImageRefusedError`; a stored image the network no longer holds is an
 * `AttachmentReleasedError`, asked for once per process.
 */
export async function proxyFetchImage(url: string): Promise<string> {
  // Read from storage, and said by its own line: one failure, one line.
  // MUTATION: inside the try below — a failed storage read is logged twice at ERROR.
  if (url.startsWith("ipfs://")) return fetchStoredImage(url.replace("ipfs://", ""));
  try {
    const client = getClient();

    // Public-CDN images go DIRECT — the gateway proxy at /v1/proxy/anon
    // is currently slow/unstable on devnet (15s timeouts) and the content
    // is publicly addressable anyway, so there's nothing to protect by
    // proxying. IPFS gateway URLs land here.
    if (
      url.startsWith("https://crossmint.myfilebase.com/") ||
      url.startsWith("https://ipfs.io/") ||
      url.startsWith("https://cf-ipfs.com/") ||
      url.startsWith("https://gateway.ipfs.io/")
    ) {
      // Gateway candidates, tried in order. The public ipfs.io gateway 403s the
      // Android okhttp/RN client (works on iOS) — but IPFS content is content-
      // addressed, so the SAME CID resolves from alternate gateways. Trying them
      // is correct resilience, NOT an error-hiding fallback: every candidate
      // serves byte-identical content for the CID. Original first so iOS keeps
      // its working path. Each has its own deadline, so a hung gateway moves on
      // to the next and the whole path is bounded.
      const candidates: string[] = [url];
      const ipfsIdx = url.indexOf("/ipfs/");
      if (ipfsIdx !== -1) {
        const rest = url.slice(ipfsIdx + "/ipfs/".length); // <cid>[/path][?query]
        for (const host of ALTERNATE_IPFS_GATEWAYS) {
          const candidate = host + rest;
          if (!candidates.includes(candidate)) candidates.push(candidate);
        }
      }
      let lastErr: Error | null = null;
      for (const candidate of candidates) {
        const host = hostOf(candidate) ?? "ipfs-gateway";
        try {
          const direct = await gatewayFetch(candidate, { headers: { Accept: "image/*" } });
          if (!direct.ok) {
            lastErr = new Error(`HTTP ${direct.status}`);
            continue;
          }
          const type = mediaType(direct.headers.get("content-type"));
          if (!type.startsWith("image/")) {
            // A gateway's error page served as 200: another gateway may serve the CID.
            lastErr = new ProxyImageRefusedError(host, "not-image");
            continue;
          }
          const declared = Number(direct.headers.get("content-length"));
          if (Number.isFinite(declared) && declared > PROXY_IMAGE_MAX_BYTES) {
            // Content-addressed: every gateway serves the same bytes, so none is asked.
            throw new ProxyImageRefusedError(host, "too-large");
          }
          const blob = await direct.arrayBuffer();
          if (blob.byteLength > PROXY_IMAGE_MAX_BYTES) {
            throw new ProxyImageRefusedError(host, "too-large");
          }
          return `data:${type};base64,${Buffer.from(new Uint8Array(blob)).toString("base64")}`;
        } catch (e) {
          if (e instanceof ProxyImageRefusedError && e.reason === "too-large") throw e;
          lastErr = e as Error;
        }
      }
      throw lastErr ?? new Error("IPFS image fetch failed");
    }

    // Handle external URLs via proxy. /v1/proxy/anon needs a resident USER JWT — gate on the real JWT here (NOT the api-key-fallback
    // getToken()), scoped to the proxy branch so the ipfs:// + public-CDN paths
    // above stay unaffected.
    const jwt = await getProxyAuthToken();
    if (!jwt) {
      throw new Error("[ProxyClient] No user JWT available. Cannot fetch image via proxy.");
    }
    const proxyClient = getNetworkProxyClient(client);

    // Bounded by the SDK's own default timeout, not by PROXY_DEADLINE_MS: see there.
    const proxyRes: ProxyResponse = await proxyClient.proxyAnon({
      url,
      method: "GET",
      headers: {
        Accept: "image/*",
      },
    });

    if (proxyRes.status_code !== 200) {
      throw new Error(`HTTP ${proxyRes.status_code}`);
    }

    if (!proxyRes.body || proxyRes.body.length === 0) {
      throw new Error("Proxy response body is empty");
    }

    const host = hostOf(url) ?? "proxy";
    const type = mediaType(lowercaseHeaders(proxyRes.headers)["content-type"]);
    // MUTATION: the type check removed — an HTML page (or anything) becomes a data URI.
    if (!type.startsWith("image/")) throw new ProxyImageRefusedError(host, "not-image");
    // The gateway base64-encodes binary bodies: the decoded size, read without decoding.
    // MUTATION: the bound removed — a 6 MiB answer is held in memory as a data URI.
    if (Buffer.byteLength(proxyRes.body, "base64") > PROXY_IMAGE_MAX_BYTES) {
      throw new ProxyImageRefusedError(host, "too-large");
    }
    return `data:${type};base64,${proxyRes.body}`;
  } catch (error) {
    logger.error("proxy.image_fetch_failed", error, { url });
    // Re-throw the error instead of falling back
    // This ensures all external images MUST go through the proxy
    throw error;
  }
}

/**
 * Stored images the storage answered are gone (its final 404, `isStorageNotFound`), by content
 * id, kept for the open account and dropped with its other in-memory stores when it is released.
 * Not a failure of the read and not one that changes: said once, at info, and not asked for again
 * (an avatar's every mount would ask once more). With no account open nothing is kept.
 */
const goneStoredImages = new AccountScopedMap<true>();

/** An image read from storage by its content id, as a data URI (`proxyFetchImage`'s `ipfs://`). */
async function fetchStoredImage(cid: string): Promise<string> {
  if (goneStoredImages.has(cid)) throw new AttachmentReleasedError();
  // The account the read is for: an answer that lands after a switch is not the next one's.
  const account = activeMediaAccount();
  try {
    const client = getClient();
    // Bind the resident user's real JWT before the read: /v1/storage/get is
    // JWT-gated, and with no session it throws instead of sending.
    await ensureStorageReadSession();

    // Use httpClient directly to avoid streaming issues in React Native
    // StorageClient.get() in the SDK tries to use response.body which is null in RN
    const response = await (client.storage as any).httpClient.getBinary(`/v1/storage/get/${cid}`);

    if (!response || !response.ok) {
      throw new Error(`Download failed with status ${response?.status || "unknown"}`);
    }

    const data: ArrayBuffer = await response.arrayBuffer();
    if (data.byteLength > PROXY_IMAGE_MAX_BYTES) {
      throw new ProxyImageRefusedError("storage", "too-large");
    }
    // Storage answers no media type: the bytes are drawn as PNG, as before.
    return `data:image/png;base64,${Buffer.from(new Uint8Array(data)).toString("base64")}`;
  } catch (error) {
    // No session to read with is not a failed fetch: nothing was sent, and
    // the caller waits for a sign-in rather than retrying.
    if (error instanceof StorageSessionMissingError) throw error;
    // MUTATION: logged as a failure — every contact's reclaimed avatar is an ERROR, every mount.
    if (isStorageNotFound(error)) {
      goneStoredImages.setIn(account, cid, true);
      logger.info("proxy.ipfs_image_gone", { cid });
      throw new AttachmentReleasedError();
    }
    // logger, not console: serializeError digs the real code/status/body out
    // of an SDKError whose own message is the opaque "[object Object]".
    logger.error("proxy.ipfs_fetch_failed", error, { cid });
    throw error;
  }
}

// =============================================================================
// ANYONE BROWSER - Proxy functions for native WebView
// =============================================================================

/**
 * Patterns indicating limited/blocked content that won't work through proxy
 * These sites may load partially but key functionality won't work
 */
const LIMITED_CONTENT_PATTERNS = [
  // Cloudflare challenge - specific patterns
  "checking your browser before accessing",
  "cf-browser-verification",
  "_cf_chl",
  "challenge-platform",
  "cf-challenge",
  // Access denied / blocked - specific phrases
  "access denied",
  "403 forbidden",
  "you have been blocked",
  "your access has been blocked",
  // Captcha / verification - specific phrases
  "complete the captcha",
  "verify you are human",
  "are you a robot",
  "i'm not a robot",
  "human verification required",
  // Rate limiting - specific phrases
  "too many requests",
  "rate limit exceeded",
];

/**
 * Detect if HTML content indicates limited/blocked content
 * Returns true if the page appears to be a challenge, captcha, or access denied page
 */
function detectLimitedContent(html: string, mimeType: string, statusCode: number): boolean {
  // Only check HTML responses
  if (!mimeType.includes("html") && !mimeType.includes("text/plain")) {
    return false;
  }

  // Don't flag error pages (they have their own handling)
  if (statusCode >= 500) {
    return false;
  }

  const htmlLower = html.toLowerCase();

  // Check for known patterns
  for (const pattern of LIMITED_CONTENT_PATTERNS) {
    if (htmlLower.includes(pattern)) {
      // Avoid false positives - make sure it's not just mentioned in content
      // Check if the page is actually short (challenge pages are typically small)
      if (html.length < 50000) {
        console.log(
          `[BrowserProxy] Limited content detected: "${pattern}" in ${html.length} bytes`,
        );
        return true;
      }
    }
  }

  // Note: Removed small HTML size check as it causes false positives
  // for legitimate embedded content, iframes, and simple pages

  return false;
}

/**
 * Check if a string is a valid URL
 * Supports both full URLs (https://...) and bare domains (anchat.io)
 */
export function isValidUrl(text: string): boolean {
  // First, try parsing as a full URL
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    // Not a full URL, check if it's a bare domain with a common TLD
    const bareDomainRegex = new RegExp(
      `^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\\.)+(?:${COMMON_TLDS})(?:\\/.*)?$`,
      "i",
    );
    return bareDomainRegex.test(text);
  }
}

// Common TLDs for bare domain detection
const COMMON_TLDS =
  "com|org|net|io|co|app|dev|me|info|biz|xyz|tech|online|site|ai|gg|tv|cc|ws|fm|to|ly|im|us|uk|eu|de|fr|es|it|ru|cn|jp|kr|br|au|ca|nl|gr|be|ch|at|se|no|pl|pt";

/**
 * Normalize a URL by adding https:// if no protocol is present
 */
export function normalizeUrl(url: string): string {
  if (url.includes("://")) {
    return url;
  }
  return `https://${url}`;
}

/**
 * Extract all URLs from a text string
 * Supports both full URLs (https://...) and bare domains (anchat.io)
 */
export function extractUrls(text: string): string[] {
  // Match full URLs with protocols OR bare domains with common TLDs
  const urlRegex = new RegExp(
    `https?:\\/\\/[^\\s<>"{}|\\\\^\\x60\\[\\]]+|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\\.)+(?:${COMMON_TLDS})(?:\\/[^\\s<>"{}|\\\\^\\x60\\[\\]]*)?`,
    "gi",
  );
  const matches = text.match(urlRegex) || [];
  // Remove trailing punctuation and normalize URLs
  return matches.map(url => {
    const cleanUrl = url.replace(/[.,;:!?)]+$/, "");
    // Add https:// if no protocol (bare domain)
    return cleanUrl.includes("://") ? cleanUrl : `https://${cleanUrl}`;
  });
}
