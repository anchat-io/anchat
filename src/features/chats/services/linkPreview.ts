/**
 * Link preview, made on the sender's phone.
 *
 * The preview is generated SENDER-SIDE and travels E2EE inside the message (the
 * sender encrypts it; recipients decrypt and render it, and fetch nothing: not
 * the page, not its picture — `shared/linkPreviewShape.ts`).
 *
 * THE FETCH IS THE SENDER'S OWN. It used to be our
 * server's (`serverless/link-preview`, deleted): that read every URL a person
 * typed into an end-to-end encrypted chat, tied to the account, and was an open
 * fetcher on our gateway. Now no server of ours is involved: the phone
 * reads the page (`linkPreviewFetch.ts`, every bound there), parses its head
 * (`shared/linkPreviewParse.ts`), and makes the picture small itself
 * (`linkPreviewThumbnail.ts`). The link's origin sees the sender's address; the
 * Tor setting (not built) is what will route it.
 *
 * WHEN: while the text is composed, never at the send. The
 * composer asks for the preview of the draft's first link once the typing
 * settles (`requestLinkPreview`, through `useComposerLinkPreview`), and the card
 * is drawn above the field when it is ready. The send TAKES what is ready
 * (`takeReadyLinkPreview`, synchronous) and never waits: a preview still on its
 * way, or never asked for, is not sent, named `preview-not-ready`. The local
 * write of the message is therefore immediate, as every write is.
 *
 * A page that yields nothing is a named "no preview", a failure a named reason;
 * neither is an error the person sees, and no log line carries the URL.
 */

import { fetch as expoFetch } from "expo/fetch";

import { logger } from "@/infrastructure/logger";
import { linkPreviewBytes } from "@/data/crypto/v2/messageBody";
import { WIRE_LINK_PREVIEW_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import {
  decodePage,
  clipUtf8,
  extractFirstUrl,
  parsePreviewUrl,
  readPageFields,
  LINK_PREVIEW_SITE_NAME_MAX_BYTES,
} from "@/shared/linkPreviewParse";
import type { LinkPreview } from "@/shared/linkPreviewShape";
import {
  LINK_PREVIEW_DEADLINE_MS,
  LinkPreviewRefusal,
  fetchBounded,
  type FetchLike,
  type LinkPreviewRefusalReason,
} from "./linkPreviewFetch";
import { linkPreviewsAllowed, subscribeLinkPreviewSetting } from "./linkPreviewSetting";
import { makeLinkPreviewThumb } from "./linkPreviewThumbnail";

export type { LinkPreview } from "@/shared/linkPreviewShape";

export { extractFirstUrl } from "@/shared/linkPreviewParse";

/**
 * The smallest room worth a picture: below this the steps of the thumbnail
 * cannot fit, so the picture is not even fetched.
 */
const MIN_THUMB_BASE64_CHARS = 1024;

/** The ports, for a spec; the phone uses expo/fetch (a streamed body, redirects by hand). */
export interface LinkPreviewDeps {
  fetch: FetchLike;
  makeThumb: typeof makeLinkPreviewThumb;
}

const phoneDeps: LinkPreviewDeps = {
  fetch: expoFetch as unknown as FetchLike,
  makeThumb: makeLinkPreviewThumb,
};

/**
 * What making a preview came to — three facts, kept apart. A preview; "none", the page answered and has no preview to make (or the
 * link is one no preview is made for) — an answer, kept for its draft; and
 * "failed", the fetch did not complete (offline, the deadline, a server error,
 * the person left the screen) — no answer, so nothing is kept and the composer
 * asks again. They used to be one `null`, kept ten minutes: one offline moment
 * and the link got no preview and no retry.
 */
export type LinkPreviewOutcome =
  | { kind: "preview"; preview: LinkPreview }
  | { kind: "none"; reason: string }
  | { kind: "failed"; reason: string };

/** The refusals that are the fetch not completing, never the page's answer. */
const FAILED_FETCH_REASONS: ReadonlySet<LinkPreviewRefusalReason> = new Set([
  "deadline",
  "network",
  "upstream_status",
  "no_body",
]);

/**
 * The preview of `url`, fetched by this phone (see `LinkPreviewOutcome`): a
 * refusal is logged by its reason. Anything else thrown is a defect and is
 * thrown on. `abandon` is the caller's: aborted when the
 * preview is nobody's any more (the composer left, the account changed, the
 * setting was turned off), it stops every request of the preview at once.
 */
export async function fetchLinkPreview(
  url: string,
  deps: LinkPreviewDeps = phoneDeps,
  abandon?: AbortSignal,
): Promise<LinkPreviewOutcome> {
  const controller = new AbortController();
  // Armed until every request of the preview has read its body to the end or
  // been aborted: `fetchBounded` returns only then.
  const deadline = setTimeout(() => controller.abort(), LINK_PREVIEW_DEADLINE_MS);
  const onAbandon = () => controller.abort();
  abandon?.addEventListener("abort", onAbandon);
  if (abandon?.aborted) controller.abort();
  try {
    return await buildPreview(url, deps, controller.signal);
  } catch (err) {
    if (!(err instanceof LinkPreviewRefusal)) throw err;
    if (abandon?.aborted) {
      logger.info("linkPreview.fetch: abandoned", { reason: err.reason });
      return { kind: "failed", reason: "abandoned" };
    }
    logger.info("linkPreview.fetch: no preview", { reason: err.reason, ...err.detail });
    return FAILED_FETCH_REASONS.has(err.reason)
      ? { kind: "failed", reason: err.reason }
      : { kind: "none", reason: err.reason };
  } finally {
    abandon?.removeEventListener("abort", onAbandon);
    clearTimeout(deadline);
  }
}

async function buildPreview(
  url: string,
  deps: LinkPreviewDeps,
  signal: AbortSignal,
): Promise<LinkPreviewOutcome> {
  const page = await fetchBounded(url, "page", { fetch: deps.fetch, signal });
  const decoded = decodePage(page.bytes, page.contentType);
  const fields = readPageFields(decoded.text, page.finalUrl);
  if (!fields.title) {
    // Two different answers: a title lost to its charset is metadata
    // this phone could not read; a page with none has none.
    const reason = fields.lostFields.includes("title") ? "unreadable_text" : "no_metadata";
    logger.info("linkPreview.fetch: no preview", {
      reason,
      charset: decoded.charset ? decoded.charset.slice(0, 40) : null,
      lostFields: fields.lostFields.length ? fields.lostFields : null,
      truncated: page.truncated,
    });
    return { kind: "none", reason };
  }
  if (fields.lostFields.length) {
    logger.info("linkPreview.fetch: preview without unreadable text", {
      charset: decoded.charset ? decoded.charset.slice(0, 40) : null,
      lostFields: fields.lostFields,
    });
  }
  const preview: LinkPreview = {
    url,
    title: fields.title,
    ...(fields.description ? { description: fields.description } : {}),
    siteName: fields.siteName || clipUtf8(hostOfLink(url), LINK_PREVIEW_SITE_NAME_MAX_BYTES),
  };
  // Past the bound the message ceiling counts (the URL is the person's, of
  // any length), the message goes without a preview — a send never fails for
  // it. Said by name, with the size.
  const textBytes = linkPreviewBytes(preview as unknown as Record<string, unknown>);
  if (textBytes > WIRE_LINK_PREVIEW_MAX_BYTES) {
    logger.info("linkPreview.fetch: no preview", {
      reason: "over_bound",
      bytes: textBytes,
      bound: WIRE_LINK_PREVIEW_MAX_BYTES,
    });
    return { kind: "none", reason: "over_bound" };
  }
  if (fields.imageRefusal) {
    logger.info("linkPreview.thumb: none", { reason: fields.imageRefusal });
  } else if (fields.imageUrl) {
    await addThumb(preview, fields.imageUrl, deps, signal);
  }
  return { kind: "preview", preview };
}

/** The host of the person's link, which `fetchBounded` already parsed and fetched. */
function hostOfLink(url: string): string {
  const parsed = parsePreviewUrl(url);
  if (!parsed.ok) throw new Error(`a fetched link failed its own parser: ${parsed.reason}`);
  return parsed.host;
}

/**
 * The picture, inside what the wire bound leaves after the text. Any failure
 * leaves the preview without it, named in the log.
 */
async function addThumb(
  preview: LinkPreview,
  imageUrl: string,
  deps: LinkPreviewDeps,
  signal: AbortSignal,
): Promise<void> {
  // What `thumb`, `thumbWidth` and `thumbHeight` cost as JSON beyond the base64.
  const frame = linkPreviewBytes({
    ...preview,
    thumb: "",
    thumbWidth: 999,
    thumbHeight: 999,
  } as unknown as Record<string, unknown>);
  const room = WIRE_LINK_PREVIEW_MAX_BYTES - frame;
  if (room < MIN_THUMB_BASE64_CHARS) {
    logger.info("linkPreview.thumb: none", { reason: "no_room", room });
    return;
  }
  let image;
  try {
    image = await fetchBounded(imageUrl, "image", { fetch: deps.fetch, signal });
  } catch (err) {
    if (!(err instanceof LinkPreviewRefusal)) throw err;
    logger.info("linkPreview.thumb: none", { reason: err.reason, ...err.detail });
    return;
  }
  let outcome;
  try {
    outcome = await deps.makeThumb(image.bytes, room);
  } catch (err) {
    // The decoder refused the page's picture: that, and only that, is undecodable.
    logger.warn("linkPreview.thumb: none", {
      reason: "undecodable",
      error: err instanceof Error ? err.name : typeof err,
    });
    return;
  }
  if (outcome.kind === "none") {
    logger.info("linkPreview.thumb: none", { reason: outcome.reason, bytes: image.bytes.length });
    return;
  }
  if (signal.aborted) {
    logger.info("linkPreview.thumb: none", { reason: "deadline" });
    return;
  }
  preview.thumb = outcome.thumb.base64;
  preview.thumbWidth = outcome.thumb.width;
  preview.thumbHeight = outcome.thumb.height;
}

// ---------------------------------------------------------------------------
// Asked for while composing, taken at the send
//
// WHOSE: a preview is the ACCOUNT's and the SCREEN's.
// What is held belongs to one account (`owner`): asked for by another, it is
// all let go first — every fetch on its way aborted, every answer dropped — and
// the account's teardown lets it go too (`abandonLinkPreviews`, CompositionRoot).
// A fetch is the composer's: it is aborted when the draft's link changes and
// when the composer unmounts (`abandonLinkPreview`), so nothing is fetched for
// a link the person has left. And it is the person's: with Settings → Link
// previews off nothing is fetched, nothing is held and no card is drawn
// (`linkPreviewSetting.ts`); turning it off lets everything go at once.

/** How long a preview made for a draft is kept for its send. */
export const LINK_PREVIEW_READY_TTL_MS = 10 * 60_000;
/** At most this many links' previews are held (a draft has one; a few drafts were edited). */
const LINK_PREVIEW_HELD_MAX = 4;

// The card's × is not held here: it is the draft's, kept by the composer
// (`useComposerLinkPreview`, `DraftPreviewDismissal`) and named to the send
// (`withoutLinkPreview`). Held here it lived by this cache's rules — ten
// minutes, four links, keyed by URL across chats — and a dismissed preview came
// back and was sent.
type Held =
  | { state: "pending"; at: number; controller: AbortController }
  | { state: "ready"; at: number; preview: LinkPreview | null };

/** What is held, and for which account. */
const holder: { owner: string | null; entries: Map<string, Held> } = {
  owner: null,
  entries: new Map(),
};
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/** Let go of one held link: its fetch aborted if it is on its way. */
function release(url: string): void {
  const h = holder.entries.get(url);
  if (!h) return;
  holder.entries.delete(url);
  if (h.state === "pending") h.controller.abort();
}

/**
 * Let go of everything held: every fetch on its way aborted, every answer
 * dropped. At the account's teardown, at a request for another account, and
 * when the setting is turned off.
 */
export function abandonLinkPreviews(): void {
  const had = holder.entries.size > 0;
  for (const url of [...holder.entries.keys()]) release(url);
  holder.owner = null;
  if (had) notify();
}

// Turned off: nothing more is fetched, and what is held or on its way is let go.
subscribeLinkPreviewSetting(() => {
  if (!linkPreviewsAllowed()) abandonLinkPreviews();
});

/** The held entry of `url` for `owner`, if it is theirs and fresh. */
function fresh(owner: string, url: string, now: number): Held | undefined {
  if (holder.owner !== owner) return undefined;
  const h = holder.entries.get(url);
  if (h && now - h.at > LINK_PREVIEW_READY_TTL_MS) {
    release(url);
    return undefined;
  }
  return h;
}

/**
 * Start making the preview of `url` for `owner` unless it is on its way or
 * ready. Called by the composer while the person types; nothing waits for it.
 * Nothing at all while the setting is off (or not read yet).
 */
export function requestLinkPreview(
  owner: string,
  url: string,
  deps: LinkPreviewDeps = phoneDeps,
): void {
  if (!linkPreviewsAllowed()) return;
  if (holder.owner !== owner) {
    abandonLinkPreviews();
    holder.owner = owner;
  }
  const now = Date.now();
  if (fresh(owner, url, now)) return;
  while (holder.entries.size >= LINK_PREVIEW_HELD_MAX) {
    release(holder.entries.keys().next().value as string);
  }
  const entry: Held = { state: "pending", at: now, controller: new AbortController() };
  holder.entries.set(url, entry);
  const settle = (outcome: LinkPreviewOutcome) => {
    // Let go of (or asked again) meanwhile: this answer is nobody's.
    if (holder.entries.get(url) !== entry) return;
    if (outcome.kind === "failed") {
      // No answer: nothing is kept, and the composer asks again.
      holder.entries.delete(url);
    } else {
      holder.entries.set(url, {
        state: "ready",
        at: Date.now(),
        preview: outcome.kind === "preview" ? outcome.preview : null,
      });
    }
    notify();
  };
  fetchLinkPreview(url, deps, entry.controller.signal).then(settle, (err: unknown) => {
    // A defect (`fetchLinkPreview` throws nothing else): said loudly, by its
    // kind; the draft shows no card and its send carries none.
    logger.error("linkPreview.prefetch: failed", {
      error: err instanceof Error ? err.name : typeof err,
    });
    settle({ kind: "none", reason: "defect" });
  });
}

/**
 * Let go of `url` for `owner`: a fetch on its way is aborted. The composer
 * calls it when the draft's link changes and when it unmounts; a ready answer
 * is let go too, it is the draft's and the draft is gone.
 */
export function abandonLinkPreview(owner: string, url: string): void {
  if (holder.owner !== owner || !holder.entries.has(url)) return;
  release(url);
  notify();
}

/**
 * Where the preview of `url` stands for `owner`: on its way, ready (a preview
 * or none), or not held — never asked, let go, or its fetch failed (to ask
 * again).
 */
export function linkPreviewState(owner: string, url: string): "pending" | "ready" | "absent" {
  return fresh(owner, url, Date.now())?.state ?? "absent";
}

/** The preview of `url` if it is ready (null: ready, none), or undefined while it is not. */
export function readyLinkPreview(owner: string, url: string): LinkPreview | null | undefined {
  if (!linkPreviewsAllowed()) return undefined;
  const h = fresh(owner, url, Date.now());
  return h?.state === "ready" ? h.preview : undefined;
}

/** Told whenever what is held changes (a preview ready, a fetch let go). */
export function subscribeLinkPreviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The preview the send of `text` by `owner` carries: the ready preview of its
 * first link, or null; none when the person removed the draft's card
 * (`dismissed`, the composer's word: `DraftPreviewDismissal`). Never waits: a preview still on its way, or never asked
 * for, is not sent, and the log says which (two facts, two names). With the
 * setting off nothing is sent, named `disabled`.
 */
export function takeReadyLinkPreview(
  owner: string | undefined,
  text: string,
  dismissed = false,
): LinkPreview | null {
  const url = extractFirstUrl(text);
  if (!url) return null;
  if (dismissed) {
    logger.info("linkPreview.send: no preview", { reason: "dismissed" });
    return null;
  }
  if (!linkPreviewsAllowed()) {
    logger.info("linkPreview.send: no preview", { reason: "disabled" });
    return null;
  }
  const h = owner ? fresh(owner, url, Date.now()) : undefined;
  if (h?.state === "ready") return h.preview;
  logger.info("linkPreview.send: no preview", {
    reason: "preview-not-ready",
    state: h ? "pending" : "not-requested",
  });
  return null;
}

/** For a spec: forget every held preview. */
export function clearHeldLinkPreviews(): void {
  abandonLinkPreviews();
}
