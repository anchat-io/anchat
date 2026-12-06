/**
 * The bounded fetch of a link preview.
 *
 * The SENDER's phone fetches the page it is about to send a link to, and the
 * page's picture; no server of ours is involved (the old `link-preview`
 * function read every URL typed into an encrypted chat, and was an open fetcher
 * on our gateway). The origin sees the sender's address — until the Tor setting exists to route it.
 *
 * What a hostile page can make this do is bounded here, once:
 *   - every hop — the person's link, each redirect, the page's picture — is read
 *     by ONE parser (`parsePreviewUrl`) and held to one host policy: https on
 *     port 443 only, no IP literal in any notation, no single-label or local
 *     name, no userinfo, backslash or percent-encoded host; only the canonical
 *     href it returns is fetched;
 *   - at most `LINK_PREVIEW_MAX_REDIRECTS` redirects, followed by hand;
 *   - one deadline for the whole preview (the caller's signal), which reaches
 *     every request through that hop's own `AbortController`;
 *   - every exit of a hop that did not read the body to its end ABORTS the
 *     request. A stream cancel is not enough: expo/fetch's
 *     `cancelStreaming` does nothing before the stream is pulled, and until then
 *     the native side keeps appending the body to memory (`NativeResponse.kt`
 *     `pumpResponseBodyStream`, `NativeResponse.swift`). The abort is what stops
 *     the transfer: expo/fetch's abort listener calls `NativeRequest.cancel`,
 *     which is OkHttp's `Call.cancel()` on Android and `URLSessionTask.cancel()`
 *     on iOS (`expo/src/winter/fetch/fetch.ts`, `NativeRequest.kt`,
 *     `ExpoURLSessionTask.swift`);
 *   - the body is read as a stream and never past its bound: a page is cut at
 *     `LINK_PREVIEW_PAGE_MAX_BYTES` (its head is what is read), a picture past
 *     `LINK_PREVIEW_IMAGE_MAX_BYTES` is refused, and either is aborted there;
 *   - only the content type asked for; no cookies sent or kept, nothing put in
 *     the platform's HTTP cache; a User-Agent that does not name this app.
 *
 * Every refusal is a `LinkPreviewRefusal` with a reason a log can carry. No
 * reason, and no log line, carries the URL.
 */

import { parsePreviewUrl, type PreviewUrlRefusal } from "@/shared/linkPreviewParse";

/** The whole preview — the page, its redirects and its picture — within this. */
export const LINK_PREVIEW_DEADLINE_MS = 8_000;
export const LINK_PREVIEW_MAX_REDIRECTS = 3;
export const LINK_PREVIEW_PAGE_MAX_BYTES = 512 * 1024;
export const LINK_PREVIEW_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Not this app's name, and not a string only this app sends:
 * the reduced User-Agent every current Chrome on Android sends, so the origin
 * learns an address and a request, not that the address runs AnChat.
 */
const USER_AGENT =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";

export type LinkPreviewRefusalReason =
  | PreviewUrlRefusal
  | "too_many_redirects"
  | "redirect_without_location"
  | "upstream_status"
  | "not_html"
  | "not_image"
  | "too_large"
  | "no_body"
  | "deadline"
  | "network";

export class LinkPreviewRefusal extends Error {
  constructor(
    readonly reason: LinkPreviewRefusalReason,
    readonly detail: Record<string, string | number> = {},
  ) {
    super(`link preview refused: ${reason}`);
    this.name = "LinkPreviewRefusal";
  }
}

/** The part of a WinterTC `fetch` this uses (expo/fetch on the phone). */
export interface FetchRequest {
  method: "GET";
  headers: Record<string, string>;
  credentials: "omit";
  redirect: "manual";
  signal: AbortSignal;
}
export interface FetchBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}
export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  body: { getReader(): FetchBodyReader } | null;
}
export type FetchLike = (url: string, init: FetchRequest) => Promise<FetchResponseLike>;

export type FetchKind = "page" | "image";

export interface FetchedBody {
  finalUrl: string;
  /** The media type, lowercased, without parameters. */
  mediaType: string;
  /** The Content-Type header as sent (a page's charset is in it). */
  contentType: string | null;
  bytes: Uint8Array;
  /** A page cut at its bound (its head was read). */
  truncated: boolean;
}

const KINDS: Record<
  FetchKind,
  {
    accept: string;
    maxBytes: number;
    ok: (mediaType: string) => boolean;
    refused: "not_html" | "not_image";
  }
> = {
  page: {
    accept: "text/html,application/xhtml+xml",
    maxBytes: LINK_PREVIEW_PAGE_MAX_BYTES,
    ok: t => t === "text/html" || t === "application/xhtml+xml",
    refused: "not_html",
  },
  image: {
    accept: "image/*",
    maxBytes: LINK_PREVIEW_IMAGE_MAX_BYTES,
    ok: t => t.startsWith("image/"),
    refused: "not_image",
  },
};

const isRedirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

function mediaTypeOf(contentType: string | null): string {
  return (contentType ?? "").split(";")[0].trim().toLowerCase();
}

/**
 * GET `url` within the bounds above. Every hop, the first included, is parsed
 * and judged by `parsePreviewUrl`; a relative Location is resolved against the
 * hop that named it.
 */
export async function fetchBounded(
  url: string,
  kind: FetchKind,
  deps: { fetch: FetchLike; signal: AbortSignal },
): Promise<FetchedBody> {
  const spec = KINDS[kind];
  let target = parsePreviewUrl(url);
  for (let hop = 0; ; hop++) {
    if (!target.ok) throw new LinkPreviewRefusal(target.reason, { hop });
    const href = target.href;
    if (deps.signal.aborted) throw new LinkPreviewRefusal("deadline", { hop });
    // This hop's own request, aborted by the deadline and by every exit below
    // that leaves its body unread.
    const request = new AbortController();
    const onDeadline = () => request.abort();
    deps.signal.addEventListener("abort", onDeadline);
    let bodyReadToEnd = false;
    try {
      let res: FetchResponseLike;
      try {
        res = await deps.fetch(href, {
          method: "GET",
          headers: {
            "User-Agent": USER_AGENT,
            Accept: spec.accept,
            "Accept-Language": "en;q=0.9",
            // Not into the platform's HTTP disk cache: what a person linked is
            // content (as for every gateway answer, `noStoreFetch`).
            "Cache-Control": "no-store",
          },
          credentials: "omit",
          redirect: "manual",
          signal: request.signal,
        });
      } catch (err) {
        throw deps.signal.aborted
          ? new LinkPreviewRefusal("deadline", { hop })
          : new LinkPreviewRefusal("network", { hop, error: errorName(err) });
      }
      if (isRedirect(res.status)) {
        if (hop >= LINK_PREVIEW_MAX_REDIRECTS) {
          throw new LinkPreviewRefusal("too_many_redirects", { hops: hop + 1 });
        }
        const location = res.headers.get("location");
        if (!location) throw new LinkPreviewRefusal("redirect_without_location", { hop });
        target = parsePreviewUrl(location, href);
        continue; // the finally aborts this hop's unread body
      }
      if (res.status < 200 || res.status >= 300) {
        throw new LinkPreviewRefusal("upstream_status", { status: res.status });
      }
      const contentType = res.headers.get("content-type");
      const mediaType = mediaTypeOf(contentType);
      if (!spec.ok(mediaType)) {
        throw new LinkPreviewRefusal(spec.refused, { mediaType: mediaType.slice(0, 64) });
      }
      const declared = Number(res.headers.get("content-length"));
      if (kind === "image" && Number.isFinite(declared) && declared > spec.maxBytes) {
        throw new LinkPreviewRefusal("too_large", { declared, bound: spec.maxBytes });
      }
      if (!res.body) throw new LinkPreviewRefusal("no_body");
      const { bytes, truncated } = await readBounded(
        res.body.getReader(),
        spec.maxBytes,
        request.signal,
      );
      if (truncated && kind === "image") {
        throw new LinkPreviewRefusal("too_large", { bound: spec.maxBytes });
      }
      bodyReadToEnd = !truncated;
      return { finalUrl: href, mediaType, contentType, bytes, truncated };
    } finally {
      deps.signal.removeEventListener("abort", onDeadline);
      // MUTATION: this abort removed — a refused or cut body keeps downloading
      // into memory on the native side until the transfer ends.
      if (!bodyReadToEnd) request.abort();
    }
  }
}

/**
 * The stream read up to `maxBytes`. Each read is raced against the request's
 * abort, so the deadline holds even while a read waits on a server that drips.
 * Past the bound nothing more is read: the caller aborts the request.
 */
async function readBounded(
  reader: FetchBodyReader,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let rejectAborted: (err: LinkPreviewRefusal) => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAborted = reject;
  });
  const onAbort = () => rejectAborted(new LinkPreviewRefusal("deadline"));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort);
  // A rejection nobody raced against any more is not an unhandled one.
  aborted.catch(() => undefined);
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      if (!value || value.length === 0) continue;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch (err) {
    if (err instanceof LinkPreviewRefusal) throw err;
    throw signal.aborted
      ? new LinkPreviewRefusal("deadline")
      : new LinkPreviewRefusal("network", { error: errorName(err) });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { bytes, truncated };
}

/** A failure's kind, never its message (a native message can quote the URL). */
function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
