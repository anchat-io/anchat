/**
 * The link preview as a message carries it.
 *
 * The SENDER's phone builds it (`features/chats/services/linkPreview.ts`) and it
 * travels inside the one encrypted body (`messageBody`, `link_preview`). A
 * recipient renders exactly what arrived and fetches NOTHING: no page, no
 * picture, no proxy. The picture is a small JPEG the sender made, carried as
 * base64 in `thumb` with its size, so the card is laid out on its first frame.
 *
 * An older message may carry `image` (the og:image URL the server used to
 * return), which recipients once fetched through the gateway proxy — the
 * gateway saw which account drew which URL, and the URL was the sender's to
 * choose. That field is dropped here: such a card is drawn without a picture.
 */

import {
  LINK_PREVIEW_DESCRIPTION_MAX_BYTES,
  LINK_PREVIEW_SITE_NAME_MAX_BYTES,
  LINK_PREVIEW_TITLE_MAX_BYTES,
  cleanPreviewText,
  extractFirstUrl,
  parsePreviewUrl,
} from "@/shared/linkPreviewParse";
import { readImageHeader } from "@/shared/linkPreviewImageHeader";

/** What the card shows. Every field came from the sender, inside the encrypted body. */
export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  /** The picture: a JPEG, base64, made on the sender's phone. With its size in pixels. */
  thumb?: string;
  thumbWidth?: number;
  thumbHeight?: number;
}

/** The thumbnail's longest edge, in pixels: the sender never makes a larger one. */
export const LINK_PREVIEW_THUMB_MAX_DIMENSION = 320;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** A JPEG starts FF D8 FF, which is "/9j/" in base64. */
const JPEG_BASE64_MAGIC = "/9j/";

const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).length;

/** A part of a received preview the card does not draw, and why — by name. */
export interface LinkPreviewDrop {
  part: "preview" | "url" | "title" | "description" | "siteName" | "thumb";
  reason: string;
}

export interface ReadLinkPreview {
  /** What the card may show, or null: no card. */
  preview: LinkPreview | null;
  /** Each part left out, named; empty when the message carried no preview at all. */
  dropped: LinkPreviewDrop[];
}

/** The text field `v` cleaned of control and bidi characters, or why it is not drawn. */
function readText(v: unknown, maxBytes: number): { text: string } | { reason: string } | null {
  if (v === undefined) return null;
  if (typeof v !== "string") return { reason: "not-a-string" };
  if (utf8Bytes(v) > maxBytes) return { reason: "over-bound" };
  const text = cleanPreviewText(v);
  return text === "" ? null : { text };
}

/** Bytes of a base64 string the regex above accepted. */
function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Why a thumbnail is not drawn, or null when it may be. */
function thumbRefusal(
  thumb: unknown,
  width: unknown,
  height: unknown,
  maxBytes: number,
): string | null {
  if (typeof thumb !== "string") return "not-a-string";
  if (thumb.length > maxBytes) return "over-bound";
  if (!thumb.startsWith(JPEG_BASE64_MAGIC) || thumb.length % 4 !== 0 || !BASE64.test(thumb)) {
    return "not-base64-jpeg";
  }
  const edge = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= LINK_PREVIEW_THUMB_MAX_DIMENSION;
  if (!edge(width) || !edge(height)) return "declared-size";
  // The JPEG's own header, not the sender's claim, is what a decoder allocates.
  const header = readImageHeader(base64Bytes(thumb));
  if (!header || header.mediaType !== "image/jpeg") return "no-jpeg-header";
  if (header.width !== width || header.height !== height) return "size-not-the-header";
  return null;
}

/**
 * The preview a message body carries, as the card may show it.
 * Everything in it is the sender's claim, so each part is checked before the
 * card draws it, and a part that fails is left out by name:
 *   - the preview is for the message's own first link (`url` equal to
 *     `extractFirstUrl(messageText)`), and that link passes `parsePreviewUrl`
 *     (https, the host policy); else no card (the card cannot be for another
 *     site than the link it sits under);
 *   - the title, description and site name are strings within the sender's
 *     byte caps, cleaned of control and bidi characters; no title, no card;
 *   - the thumbnail is base64 within the wire bound, a JPEG whose OWN header
 *     names a size of at most 320 px a side, equal to the size declared beside
 *     it; else the card is drawn without a picture.
 * The old `image` URL is never passed on (a recipient fetches nothing).
 */
export function readLinkPreview(
  raw: unknown,
  check: { messageText: string; maxBytes: number },
): ReadLinkPreview {
  if (raw === undefined || raw === null) return { preview: null, dropped: [] };
  const none = (part: LinkPreviewDrop["part"], reason: string): ReadLinkPreview => ({
    preview: null,
    dropped: [{ part, reason }],
  });
  if (typeof raw !== "object") return none("preview", "not-an-object");
  const r = raw as Record<string, unknown>;
  if (typeof r.url !== "string") return none("url", "not-a-string");
  if (utf8Bytes(r.url) > check.maxBytes) return none("url", "over-bound");
  const parsed = parsePreviewUrl(r.url);
  if (!parsed.ok) return none("url", parsed.reason);
  if (r.url !== extractFirstUrl(check.messageText)) return none("url", "not-the-text-link");
  const title = readText(r.title, LINK_PREVIEW_TITLE_MAX_BYTES);
  if (!title) return none("title", "missing");
  if ("reason" in title) return none("title", title.reason);
  const dropped: LinkPreviewDrop[] = [];
  const preview: LinkPreview = { url: r.url, title: title.text };
  const description = readText(r.description, LINK_PREVIEW_DESCRIPTION_MAX_BYTES);
  if (description && "text" in description) preview.description = description.text;
  else if (description) dropped.push({ part: "description", reason: description.reason });
  const siteName = readText(r.siteName, LINK_PREVIEW_SITE_NAME_MAX_BYTES);
  if (siteName && "text" in siteName) preview.siteName = siteName.text;
  else if (siteName) dropped.push({ part: "siteName", reason: siteName.reason });
  if (r.thumb !== undefined) {
    const refusal = thumbRefusal(r.thumb, r.thumbWidth, r.thumbHeight, check.maxBytes);
    if (refusal) {
      dropped.push({ part: "thumb", reason: refusal });
    } else {
      preview.thumb = r.thumb as string;
      preview.thumbWidth = r.thumbWidth as number;
      preview.thumbHeight = r.thumbHeight as number;
    }
  }
  return { preview, dropped };
}

/**
 * The site label the card draws: the host of the link itself, never the
 * sender's free text (`siteName`), so the card names the site the link goes to.
 */
export function previewSiteLabel(preview: LinkPreview): string {
  const parsed = parsePreviewUrl(preview.url);
  return parsed.ok ? parsed.host : "";
}

/** The thumbnail as an image source: bytes from the message, never a network address. */
export function thumbDataUri(preview: LinkPreview): string | null {
  return preview.thumb ? `data:image/jpeg;base64,${preview.thumb}` : null;
}
