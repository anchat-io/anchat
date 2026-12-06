/**
 * The link preview's page reader: bytes of an
 * HTML page in, the preview's text out. Pure — no I/O, no DOM, no script.
 *
 * It used to run on our server (`serverless/link-preview`, deleted), which read
 * every URL a person sent in an end-to-end encrypted chat. The sender's phone
 * fetches the page now (`features/chats/services/linkPreview.ts`) and hands the
 * bytes here. The rules are the server's, ported:
 *
 *   - title: og:title, then twitter:title, then <title>; description:
 *     og:description, twitter:description, then <meta name="description">;
 *     site: og:site_name. The first READABLE candidate wins.
 *   - each field is clipped to its byte cap, never inside a character.
 *   - character references are decoded once (`&amp;lt;` stays `&lt;`), a
 *     non-breaking space becomes a space.
 *   - a '>' inside a quoted attribute does not end the tag; a word inside
 *     another attribute's value is not an attribute.
 *
 * TEXT. The server was handed the page as a JSON string, so every byte
 * of a windows-1253 page that was not UTF-8 arrived as U+FFFD and no table could
 * bring it back: such a field was dropped and the answer said so. The phone has
 * the BYTES, so a page in a charset this file knows (UTF-8 and the single-byte
 * Latin, Greek and Cyrillic pages) is decoded and its Greek is readable. A
 * charset it does not know is read as UTF-8, and a field that does not survive
 * (holds U+FFFD) is still dropped and named — "this page has no metadata" and
 * "this page's text could not be read" stay two answers.
 */

import { punycodeEncode } from "./punycode";

/** Byte caps of the fields, as the server clipped them. */
export const LINK_PREVIEW_TITLE_MAX_BYTES = 300;
export const LINK_PREVIEW_DESCRIPTION_MAX_BYTES = 600;
export const LINK_PREVIEW_SITE_NAME_MAX_BYTES = 120;

/** Only the first this-many bytes are searched for a declared charset (as browsers do). */
const CHARSET_SCAN_BYTES = 1024;

/** What a page yields. `title === ""` is no preview; `lostFields` says why when text was lost. */
export interface PageFields {
  title: string;
  description: string;
  siteName: string;
  /**
   * og:image / twitter:image as the canonical href `parsePreviewUrl` made of it
   * (resolved against the page's final URL), or "" when the page names none or
   * names one the policy refuses (`imageRefusal` says why).
   */
  imageUrl: string;
  imageRefusal?: PreviewUrlRefusal;
  /** Fields whose text did not survive its charset (title, description, siteName). */
  lostFields: string[];
}

export interface DecodedPage {
  text: string;
  /** The charset the page declared (lowercased), or "" when it named none. */
  charset: string;
  /** Whether this file could decode that charset (false: read as UTF-8). */
  decoded: boolean;
}

// ---------------------------------------------------------------------------
// Charsets

/**
 * The upper half (0x80-0xFF) of each single-byte charset this file decodes;
 * the lower half is ASCII. A byte the charset does not define is U+FFFD, so a
 * field holding one is dropped as unreadable rather than shown wrong.
 * Generated from Python's codecs (cp1252, cp1253, iso8859_7, cp1251, koi8_r).
 */
const SINGLE_BYTE: Record<string, string> = {
  "windows-1252":
    "\u20ac\ufffd\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\ufffd\u017d\ufffd\ufffd\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\ufffd\u017e\u0178\u00a0\u00a1\u00a2\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\u00aa\u00ab\u00ac\u00ad\u00ae\u00af\u00b0\u00b1\u00b2\u00b3\u00b4\u00b5\u00b6\u00b7\u00b8\u00b9\u00ba\u00bb\u00bc\u00bd\u00be\u00bf\u00c0\u00c1\u00c2\u00c3\u00c4\u00c5\u00c6\u00c7\u00c8\u00c9\u00ca\u00cb\u00cc\u00cd\u00ce\u00cf\u00d0\u00d1\u00d2\u00d3\u00d4\u00d5\u00d6\u00d7\u00d8\u00d9\u00da\u00db\u00dc\u00dd\u00de\u00df\u00e0\u00e1\u00e2\u00e3\u00e4\u00e5\u00e6\u00e7\u00e8\u00e9\u00ea\u00eb\u00ec\u00ed\u00ee\u00ef\u00f0\u00f1\u00f2\u00f3\u00f4\u00f5\u00f6\u00f7\u00f8\u00f9\u00fa\u00fb\u00fc\u00fd\u00fe\u00ff",
  "windows-1253":
    "\u20ac\ufffd\u201a\u0192\u201e\u2026\u2020\u2021\ufffd\u2030\ufffd\u2039\ufffd\ufffd\ufffd\ufffd\ufffd\u2018\u2019\u201c\u201d\u2022\u2013\u2014\ufffd\u2122\ufffd\u203a\ufffd\ufffd\ufffd\ufffd\u00a0\u0385\u0386\u00a3\u00a4\u00a5\u00a6\u00a7\u00a8\u00a9\ufffd\u00ab\u00ac\u00ad\u00ae\u2015\u00b0\u00b1\u00b2\u00b3\u0384\u00b5\u00b6\u00b7\u0388\u0389\u038a\u00bb\u038c\u00bd\u038e\u038f\u0390\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u0398\u0399\u039a\u039b\u039c\u039d\u039e\u039f\u03a0\u03a1\ufffd\u03a3\u03a4\u03a5\u03a6\u03a7\u03a8\u03a9\u03aa\u03ab\u03ac\u03ad\u03ae\u03af\u03b0\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1\u03c2\u03c3\u03c4\u03c5\u03c6\u03c7\u03c8\u03c9\u03ca\u03cb\u03cc\u03cd\u03ce\ufffd",
  "iso-8859-7":
    "\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008a\u008b\u008c\u008d\u008e\u008f\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009a\u009b\u009c\u009d\u009e\u009f\u00a0\u2018\u2019\u00a3\u20ac\u20af\u00a6\u00a7\u00a8\u00a9\u037a\u00ab\u00ac\u00ad\ufffd\u2015\u00b0\u00b1\u00b2\u00b3\u0384\u0385\u0386\u00b7\u0388\u0389\u038a\u00bb\u038c\u00bd\u038e\u038f\u0390\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u0398\u0399\u039a\u039b\u039c\u039d\u039e\u039f\u03a0\u03a1\ufffd\u03a3\u03a4\u03a5\u03a6\u03a7\u03a8\u03a9\u03aa\u03ab\u03ac\u03ad\u03ae\u03af\u03b0\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1\u03c2\u03c3\u03c4\u03c5\u03c6\u03c7\u03c8\u03c9\u03ca\u03cb\u03cc\u03cd\u03ce\ufffd",
  "windows-1251":
    "\u0402\u0403\u201a\u0453\u201e\u2026\u2020\u2021\u20ac\u2030\u0409\u2039\u040a\u040c\u040b\u040f\u0452\u2018\u2019\u201c\u201d\u2022\u2013\u2014\ufffd\u2122\u0459\u203a\u045a\u045c\u045b\u045f\u00a0\u040e\u045e\u0408\u00a4\u0490\u00a6\u00a7\u0401\u00a9\u0404\u00ab\u00ac\u00ad\u00ae\u0407\u00b0\u00b1\u0406\u0456\u0491\u00b5\u00b6\u00b7\u0451\u2116\u0454\u00bb\u0458\u0405\u0455\u0457\u0410\u0411\u0412\u0413\u0414\u0415\u0416\u0417\u0418\u0419\u041a\u041b\u041c\u041d\u041e\u041f\u0420\u0421\u0422\u0423\u0424\u0425\u0426\u0427\u0428\u0429\u042a\u042b\u042c\u042d\u042e\u042f\u0430\u0431\u0432\u0433\u0434\u0435\u0436\u0437\u0438\u0439\u043a\u043b\u043c\u043d\u043e\u043f\u0440\u0441\u0442\u0443\u0444\u0445\u0446\u0447\u0448\u0449\u044a\u044b\u044c\u044d\u044e\u044f",
  "koi8-r":
    "\u2500\u2502\u250c\u2510\u2514\u2518\u251c\u2524\u252c\u2534\u253c\u2580\u2584\u2588\u258c\u2590\u2591\u2592\u2593\u2320\u25a0\u2219\u221a\u2248\u2264\u2265\u00a0\u2321\u00b0\u00b2\u00b7\u00f7\u2550\u2551\u2552\u0451\u2553\u2554\u2555\u2556\u2557\u2558\u2559\u255a\u255b\u255c\u255d\u255e\u255f\u2560\u2561\u0401\u2562\u2563\u2564\u2565\u2566\u2567\u2568\u2569\u256a\u256b\u256c\u00a9\u044e\u0430\u0431\u0446\u0434\u0435\u0444\u0433\u0445\u0438\u0439\u043a\u043b\u043c\u043d\u043e\u043f\u044f\u0440\u0441\u0442\u0443\u0436\u0432\u044c\u044b\u0437\u0448\u044d\u0449\u0447\u044a\u042e\u0410\u0411\u0426\u0414\u0415\u0424\u0413\u0425\u0418\u0419\u041a\u041b\u041c\u041d\u041e\u041f\u042f\u0420\u0421\u0422\u0423\u0416\u0412\u042c\u042b\u0417\u0428\u042d\u0429\u0427\u042a",
};

/**
 * Labels for each charset (WHATWG Encoding: latin1 / iso-8859-1 / us-ascii are
 * windows-1252 on the web).
 */
const LABELS: Record<string, string> = {
  "utf-8": "utf-8",
  utf8: "utf-8",
  "unicode-1-1-utf-8": "utf-8",
  "windows-1252": "windows-1252",
  cp1252: "windows-1252",
  "x-cp1252": "windows-1252",
  "iso-8859-1": "windows-1252",
  iso8859_1: "windows-1252",
  "iso_8859-1": "windows-1252",
  latin1: "windows-1252",
  l1: "windows-1252",
  "us-ascii": "windows-1252",
  ascii: "windows-1252",
  "windows-1253": "windows-1253",
  cp1253: "windows-1253",
  "x-cp1253": "windows-1253",
  "iso-8859-7": "iso-8859-7",
  "iso_8859-7": "iso-8859-7",
  iso8859_7: "iso-8859-7",
  greek: "iso-8859-7",
  greek8: "iso-8859-7",
  elot_928: "iso-8859-7",
  "ecma-118": "iso-8859-7",
  "windows-1251": "windows-1251",
  cp1251: "windows-1251",
  "x-cp1251": "windows-1251",
  "koi8-r": "koi8-r",
  koi8: "koi8-r",
  koi8_r: "koi8-r",
};

const utf8Decoder = new TextDecoder("utf-8");

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function decodeSingleByte(bytes: Uint8Array, table: string): string {
  const parts: string[] = [];
  let run = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    run += b < 0x80 ? String.fromCharCode(b) : table[b - 0x80];
    if (run.length >= 8192) {
      parts.push(run);
      run = "";
    }
  }
  parts.push(run);
  return parts.join("");
}

/**
 * The charset the page names for itself, lowercased, or "": a byte-order mark,
 * then the Content-Type header, then a <meta charset> or <meta http-equiv=
 * "content-type"> in the first 1024 bytes — the order browsers use.
 */
export function declaredCharset(contentType: string | null, bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf-8";
  }
  const fromHeader = contentType ? charsetParam(contentType) : "";
  if (fromHeader) return fromHeader;
  // ASCII-compatible charsets only: the bytes of a <meta> are ASCII in all of them.
  const head = latin1(bytes.subarray(0, CHARSET_SCAN_BYTES));
  const lower = asciiLower(head);
  let i = 0;
  for (;;) {
    const m = lower.indexOf("<meta", i);
    if (m < 0) return "";
    const end = tagEnd(head, m);
    if (end < 0) return "";
    const tag = head.slice(m, end);
    i = end + 1;
    const cs = asciiLower(attrValue(tag, "charset").trim());
    if (cs) return cs;
    if (attrValue(tag, "http-equiv").trim().toLowerCase() === "content-type") {
      const fromMeta = charsetParam(attrValue(tag, "content"));
      if (fromMeta) return fromMeta;
    }
  }
}

/** "charset=<label>" out of a Content-Type style value, lowercased, or "". */
export function charsetParam(v: string): string {
  const lower = asciiLower(v);
  const idx = lower.indexOf("charset");
  if (idx < 0) return "";
  let rest = lower.slice(idx + "charset".length).replace(/^[ \t]+/, "");
  if (!rest.startsWith("=")) return "";
  rest = rest.slice(1).replace(/^[ \t"']+/, "");
  const end = rest.search(/[ \t;"']/);
  return end >= 0 ? rest.slice(0, end) : rest;
}

/**
 * The page's text: decoded in the charset it declares when this file knows it,
 * else as UTF-8 (the web's default in practice, and what the server assumed).
 * A byte-order mark is not part of the text.
 */
export function decodePage(bytes: Uint8Array, contentType: string | null): DecodedPage {
  const charset = declaredCharset(contentType, bytes);
  const known = charset ? LABELS[charset] : "utf-8";
  if (known && known !== "utf-8") {
    return { text: decodeSingleByte(bytes, SINGLE_BYTE[known]), charset, decoded: true };
  }
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  return { text: utf8Decoder.decode(body), charset, decoded: known === "utf-8" };
}

// ---------------------------------------------------------------------------
// The head scan

/**
 * The preview's fields of a decoded page. `pageUrl` is the URL the page was
 * finally read from (after redirects): a relative og:image is resolved against it.
 */
export function readPageFields(page: string, pageUrl: string): PageFields {
  const p = parsePreview(page);
  const lostFields: string[] = [];
  const [title, titleLost] = firstReadable(p["og:title"], p["twitter:title"], p.__title__);
  if (titleLost) lostFields.push("title");
  const [description, descriptionLost] = firstReadable(
    p["og:description"],
    p["twitter:description"],
    p.description,
  );
  if (descriptionLost) lostFields.push("description");
  const [siteName, siteNameLost] = firstReadable(p["og:site_name"]);
  if (siteNameLost) lostFields.push("siteName");
  const imageRef = firstNonEmpty(p["og:image"], p["twitter:image"], p["twitter:image:src"]);
  const image = imageRef === "" ? null : parsePreviewUrl(imageRef, pageUrl);
  return {
    title: clipUtf8(cleanPreviewText(title), LINK_PREVIEW_TITLE_MAX_BYTES),
    description: clipUtf8(cleanPreviewText(description), LINK_PREVIEW_DESCRIPTION_MAX_BYTES),
    siteName: clipUtf8(cleanPreviewText(siteName), LINK_PREVIEW_SITE_NAME_MAX_BYTES),
    imageUrl: image?.ok ? image.href : "",
    ...(image && !image.ok ? { imageRefusal: image.reason } : {}),
    lostFields,
  };
}

/**
 * Every <meta> keyed by its property/name (lowercased) — og:*, twitter:*,
 * description — plus "__title__" for the <title> text. The first of a key wins.
 */
export function parsePreview(page: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lower = asciiLower(page);

  const ts = lower.indexOf("<title");
  if (ts >= 0) {
    const gt = page.indexOf(">", ts);
    if (gt >= 0) {
      const start = gt + 1;
      const end = lower.indexOf("</title>", start);
      if (end >= 0) out.__title__ = decodeEntities(page.slice(start, end).trim());
    }
  }

  let i = 0;
  for (;;) {
    const m = lower.indexOf("<meta", i);
    if (m < 0) break;
    const end = tagEnd(page, m);
    if (end < 0) break;
    const tag = page.slice(m, end);
    i = end + 1;
    let key = attrValue(tag, "property");
    if (!key) key = attrValue(tag, "name");
    if (!key) continue;
    key = asciiLower(key.trim());
    if (!(key.startsWith("og:") || key.startsWith("twitter:") || key === "description")) continue;
    const content = attrValue(tag, "content");
    if (!content) continue;
    if (!(key in out)) out[key] = decodeEntities(content.trim());
  }
  return out;
}

/**
 * The value of attribute `name` in a tag chunk (name matched case-insensitively),
 * or "". Read as attributes — name, optional `=`, quoted or bare value — so a
 * word inside ANOTHER attribute's quoted value is never taken for one.
 */
export function attrValue(tag: string, name: string): string {
  const want = asciiLower(name);
  let i = 0;
  while (i < tag.length && !isSpace(tag[i])) i++;
  while (i < tag.length) {
    while (i < tag.length && (isSpace(tag[i]) || tag[i] === "/")) i++;
    const start = i;
    while (i < tag.length && !isSpace(tag[i]) && tag[i] !== "=" && tag[i] !== "/") i++;
    const attr = asciiLower(tag.slice(start, i));
    while (i < tag.length && isSpace(tag[i])) i++;
    let value = "";
    if (i < tag.length && tag[i] === "=") {
      i++;
      while (i < tag.length && isSpace(tag[i])) i++;
      if (i < tag.length && (tag[i] === '"' || tag[i] === "'")) {
        const q = tag[i];
        i++;
        const end = tag.indexOf(q, i);
        if (end < 0) return "";
        value = tag.slice(i, end);
        i = end + 1;
      } else {
        const vs = i;
        while (i < tag.length && !isSpace(tag[i])) i++;
        value = tag.slice(vs, i);
      }
    }
    if (attr === want) return value;
    // An empty name (a stray '=' or quote) would never advance: step over it.
    if (i === start) i++;
  }
  return "";
}

function isSpace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
}

/** The index of the '>' closing the tag at `start`, or -1; a quoted '>' does not close it. */
function tagEnd(page: string, start: number): number {
  let quote = "";
  for (let i = start; i < page.length; i++) {
    const c = page[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Lowercases A-Z and nothing else, so every index found in the copy points to
 * the same character in the original (`toLowerCase` turns U+0130 into two).
 */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, m => m.toLowerCase());
}

function firstNonEmpty(...vals: (string | undefined)[]): string {
  for (const v of vals) if (v && v.trim() !== "") return v;
  return "";
}

/**
 * The first non-empty candidate whose text survived, and whether a non-empty
 * one had to be skipped because it did not (it holds U+FFFD).
 */
function firstReadable(...candidates: (string | undefined)[]): [string, boolean] {
  let skipped = false;
  for (const c of candidates) {
    if (!c || c.trim() === "") continue;
    if (c.includes("�")) {
      skipped = true;
      continue;
    }
    return [c, skipped];
  }
  return ["", skipped];
}

const utf8Encoder = new TextEncoder();

/** `s` cut to at most `maxBytes` of UTF-8, never inside a character. */
export function clipUtf8(s: string, maxBytes: number): string {
  if (utf8Encoder.encode(s).length <= maxBytes) return s;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const n = utf8Encoder.encode(ch).length;
    if (bytes + n > maxBytes) break;
    bytes += n;
    out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// URLs: ONE parser for every hop
//
// Not the platform's `URL`: React Native's is a few regexes
// (`react-native/Libraries/Blob/URL.js`: `hostname` is the text between `//`
// and the next `:/?#`, userinfo by a regex, no IPv4 or IPv6 parsing), while the
// Jest runtime's is WHATWG — a spec would hold a parser the phone does not run.
// So this file reads a link the same way everywhere, and refuses every shape
// on which two parsers could disagree instead of interpreting it: what is
// fetched is the CANONICAL string built here, never the text as written.
//
// The host policy (what a link the PAGE names — a redirect, its picture — and
// the person's own link may point at):
//   - https only, port 443 only;
//   - no userinfo (`a@b`), no backslash anywhere, no whitespace or control
//     character, no percent-escape in the host;
//   - no IP literal in any notation: a bracketed IPv6 (mapped, compatible, zone
//     included) and every host a WHATWG parser reads as IPv4 — its last label a
//     number in decimal, octal (leading 0) or hex (0x) — public or not;
//   - no single-label name (`router`, `printer`), no name under a local suffix
//     (`.local`, `.lan`, `.internal`, `.home.arpa` and all of `.arpa`,
//     `.localhost`, `.localdomain`, `.intranet`, `.corp`, `.home`);
//   - an internationalized name is converted to ASCII first (each non-ASCII
//     label NFKC, lower case, `xn--` + Punycode, `shared/punycode.ts`), and the
//     ASCII name is what every rule above judges, what is fetched and what the
//     card names: a lookalike (`аррӏе.com`) is shown as `xn--80ak6aa92e.com`,
//     never dressed up as the name it imitates.
// A public name that RESOLVES to a private address is not seen here: this
// phone does no DNS of its own (a known residual).

/** Why a link gets no preview, by name. */
export type PreviewUrlRefusal =
  | "not-a-string"
  | "too-long"
  | "ill-formed"
  | "unparseable"
  | "not-https"
  | "userinfo"
  | "backslash"
  | "percent-host"
  | "port"
  | "ip-literal"
  | "single-label"
  | "local-name";

export type PreviewUrl =
  | {
      ok: true;
      /** The canonical form: `https://<ascii host><path and query>`, no fragment, no port. */
      href: string;
      host: string;
    }
  | { ok: false; reason: PreviewUrlRefusal };

const LOCAL_SUFFIXES = [
  "local",
  "lan",
  "internal",
  "arpa",
  "localhost",
  "localdomain",
  "intranet",
  "corp",
  "home",
];
// eslint-disable-next-line no-control-regex -- that is exactly the test
const UNSAFE_URL_CHARS = /[\s\x00-\x1f\x7f]/;
const URL_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const HOST_LABEL_SEPARATORS = /[.。．｡]/;
const ASCII_HOST_LABEL = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/;
/** A label a WHATWG host parser reads as a number, which makes the host IPv4. */
const NUMERIC_LABEL = /^(0x[0-9a-f]*|[0-9]+)$/;

const refused = (reason: PreviewUrlRefusal): PreviewUrl => ({ ok: false, reason });

/**
 * The longest link the parser reads, in UTF-16 code units: twice the wire's
 * bound on a whole preview (`WIRE_LINK_PREVIEW_MAX_BYTES`), which the sender
 * judges on its own, after the fetch. Far above any real link; it bounds the
 * work of every step below on a string of the sender's choosing.
 */
export const PREVIEW_URL_MAX_CHARS = 16384;

/**
 * True when `s` is well-formed UTF-16: every high surrogate followed by a low
 * one, no low surrogate alone. A lone surrogate survives `JSON.parse` (a `\ud800`
 * escape), and `encodeURIComponent` throws `URIError` on it, so the
 * parser refuses it by name before anything encodes it.
 * (`String.prototype.isWellFormed` is ES2024; Hermes does not have it.)
 */
function isWellFormedUtf16(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c > 0xdbff) return false;
    const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    if (next < 0xdc00 || next > 0xdfff) return false;
    i++;
  }
  return true;
}

/** Non-ASCII in a path or query, percent-encoded as UTF-8; what is ASCII stays as written. */
function encodeNonAscii(s: string): string {
  // eslint-disable-next-line no-control-regex -- the test is "is every char ASCII"
  return /^[\x00-\x7f]*$/.test(s) ? s : s.replace(/[^\x00-\x7f]+/gu, c => encodeURIComponent(c));
}

/** The host of an authority judged by the policy above, or why not. */
function judgeHost(
  authority: string,
): { ok: true; host: string } | { ok: false; reason: PreviewUrlRefusal } {
  if (authority.includes("@")) return { ok: false, reason: "userinfo" };
  if (authority.startsWith("[")) return { ok: false, reason: "ip-literal" };
  let hostText = authority;
  const colon = authority.lastIndexOf(":");
  if (colon >= 0) {
    const port = authority.slice(colon + 1);
    if (!/^[0-9]+$/.test(port)) return { ok: false, reason: port === "" ? "unparseable" : "port" };
    if (Number(port) !== 443) return { ok: false, reason: "port" };
    hostText = authority.slice(0, colon);
  }
  if (hostText.includes(":")) return { ok: false, reason: "ip-literal" };
  if (hostText.includes("%")) return { ok: false, reason: "percent-host" };
  if (hostText === "") return { ok: false, reason: "unparseable" };
  const labels = hostText.normalize("NFKC").toLowerCase().split(HOST_LABEL_SEPARATORS);
  // One trailing dot is the root label: the same host.
  if (labels.length > 1 && labels[labels.length - 1] === "") labels.pop();
  if (labels.some(l => l === "")) return { ok: false, reason: "unparseable" };
  // An internationalized label in its ASCII form; every rule below judges that form.
  for (let i = 0; i < labels.length; i++) {
    // eslint-disable-next-line no-control-regex -- the test is "is every char ASCII"
    if (/^[\x00-\x7f]*$/.test(labels[i])) continue;
    // Over 126 code units is over 63 code points, whose Punycode is longer than
    // a label may be: refused before the (quadratic) encode runs on it.
    if (labels[i].length > 126) return { ok: false, reason: "unparseable" };
    labels[i] = `xn--${punycodeEncode(labels[i])}`;
  }
  if (NUMERIC_LABEL.test(labels[labels.length - 1])) return { ok: false, reason: "ip-literal" };
  if (labels.length < 2) return { ok: false, reason: "single-label" };
  if (labels.some(l => l.length > 63 || !ASCII_HOST_LABEL.test(l))) {
    return { ok: false, reason: "unparseable" };
  }
  if (LOCAL_SUFFIXES.includes(labels[labels.length - 1])) {
    return { ok: false, reason: "local-name" };
  }
  const host = labels.join(".");
  if (host.length > 253) return { ok: false, reason: "unparseable" };
  return { ok: true, host };
}

function parseAbsolute(url: string): PreviewUrl {
  const scheme = URL_SCHEME.exec(url);
  if (!scheme) return refused("unparseable");
  if (scheme[1].toLowerCase() !== "https") return refused("not-https");
  const rest = url.slice(scheme[0].length);
  // Exactly two slashes: `https:/x`, `https:x` and `https:///x` are each read
  // differently by different parsers.
  if (!rest.startsWith("//") || rest.startsWith("///")) return refused("unparseable");
  const afterSlashes = rest.slice(2);
  const end = afterSlashes.search(/[/?#]/);
  const authority = end < 0 ? afterSlashes : afterSlashes.slice(0, end);
  const host = judgeHost(authority);
  if (!host.ok) return refused(host.reason);
  let tail = end < 0 ? "" : afterSlashes.slice(end);
  const hash = tail.indexOf("#");
  if (hash >= 0) tail = tail.slice(0, hash);
  if (tail === "" || tail.startsWith("?")) tail = `/${tail}`;
  return { ok: true, host: host.host, href: `https://${host.host}${encodeNonAscii(tail)}` };
}

/**
 * `raw` read as a link a preview may fetch, resolved against `base` (a
 * canonical href this function returned) when it is relative. Every hop — the
 * person's link, each redirect's Location, the page's picture — goes through
 * here, and only the returned `href` is fetched.
 *
 * TOTAL: any value — not a string, a lone surrogate, a control
 * character, a megabyte of text — answers a `PreviewUrl`, never a throw. A
 * received preview's `url` is the sender's to choose, and it is read on the
 * render path of every recipient's chat.
 */
export function parsePreviewUrl(raw: unknown, base?: unknown): PreviewUrl {
  if (typeof raw !== "string") return refused("not-a-string");
  if (base !== undefined && typeof base !== "string") return refused("not-a-string");
  if (raw.length > PREVIEW_URL_MAX_CHARS) return refused("too-long");
  if (base !== undefined && base.length > PREVIEW_URL_MAX_CHARS) return refused("too-long");
  if (!isWellFormedUtf16(raw)) return refused("ill-formed");
  if (base !== undefined && !isWellFormedUtf16(base)) return refused("ill-formed");
  const ref = raw.trim();
  if (ref === "" || UNSAFE_URL_CHARS.test(ref)) return refused("unparseable");
  if (ref.includes("\\")) return refused("backslash");
  if (URL_SCHEME.test(ref)) return parseAbsolute(ref);
  if (base === undefined) return refused("unparseable");
  const b = parseAbsolute(base);
  if (!b.ok) return b;
  if (ref.startsWith("//")) return parseAbsolute(`https:${ref}`);
  const origin = `https://${b.host}`;
  const basePath = b.href.slice(origin.length);
  const path = basePath.split("?")[0];
  if (ref.startsWith("/")) return parseAbsolute(`${origin}${ref}`);
  if (ref.startsWith("?")) return parseAbsolute(`${origin}${path}${ref}`);
  if (ref.startsWith("#")) return parseAbsolute(b.href);
  const dir = path.slice(0, path.lastIndexOf("/") + 1) || "/";
  return parseAbsolute(`${origin}${dir}${ref}`);
}

// First http(s) URL in a text. Stops at whitespace / angle brackets / quotes.
const TEXT_URL = /\bhttps?:\/\/[^\s<>"'`]+/i;

/**
 * The first http(s) URL in `text`, trailing punctuation trimmed, or null. The
 * sender names its preview by it, and a recipient draws a preview only for it.
 */
export function extractFirstUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = TEXT_URL.exec(text);
  if (!m) return null;
  return m[0].replace(/[)\].,;!?]+$/, "");
}

// ---------------------------------------------------------------------------
// Text a card may draw (LP-5 d)

/**
 * Control characters (C0, C1) and the bidirectional controls (LRM, RLM, ALM,
 * the embeddings, overrides and isolates): a title must not reorder the card
 * around it or break onto lines of its own. Each becomes a space, runs collapse.
 */
// eslint-disable-next-line no-control-regex -- that is exactly the set
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;

export function cleanPreviewText(s: string): string {
  return s.replace(UNSAFE_TEXT, " ").replace(/ {2,}/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Character references

/**
 * The HTML 4 entity names (and `apos`), by code point. The pages a preview reads
 * write their text in these and in numbers; an unknown name stays as written.
 */
const LATIN1_NAMES =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const GREEK_UPPER =
  "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho _ Sigma Tau Upsilon Phi Chi Psi Omega";
const GREEK_LOWER =
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega";
const OTHER_NAMES: Record<string, number> = {
  quot: 34,
  amp: 38,
  apos: 39,
  lt: 60,
  gt: 62,
  OElig: 338,
  oelig: 339,
  Scaron: 352,
  scaron: 353,
  Yuml: 376,
  fnof: 402,
  circ: 710,
  tilde: 732,
  thetasym: 977,
  upsih: 978,
  piv: 982,
  ensp: 8194,
  emsp: 8195,
  thinsp: 8201,
  zwnj: 8204,
  zwj: 8205,
  lrm: 8206,
  rlm: 8207,
  ndash: 8211,
  mdash: 8212,
  lsquo: 8216,
  rsquo: 8217,
  sbquo: 8218,
  ldquo: 8220,
  rdquo: 8221,
  bdquo: 8222,
  dagger: 8224,
  Dagger: 8225,
  bull: 8226,
  hellip: 8230,
  permil: 8240,
  prime: 8242,
  Prime: 8243,
  lsaquo: 8249,
  rsaquo: 8250,
  oline: 8254,
  frasl: 8260,
  euro: 8364,
  image: 8465,
  weierp: 8472,
  real: 8476,
  trade: 8482,
  alefsym: 8501,
  larr: 8592,
  uarr: 8593,
  rarr: 8594,
  darr: 8595,
  harr: 8596,
  crarr: 8629,
  lArr: 8656,
  uArr: 8657,
  rArr: 8658,
  dArr: 8659,
  hArr: 8660,
  forall: 8704,
  part: 8706,
  exist: 8707,
  empty: 8709,
  nabla: 8711,
  isin: 8712,
  notin: 8713,
  ni: 8715,
  prod: 8719,
  sum: 8721,
  minus: 8722,
  lowast: 8727,
  radic: 8730,
  prop: 8733,
  infin: 8734,
  ang: 8736,
  and: 8743,
  or: 8744,
  cap: 8745,
  cup: 8746,
  int: 8747,
  there4: 8756,
  sim: 8764,
  cong: 8773,
  asymp: 8776,
  ne: 8800,
  equiv: 8801,
  le: 8804,
  ge: 8805,
  sub: 8834,
  sup: 8835,
  nsub: 8836,
  sube: 8838,
  supe: 8839,
  oplus: 8853,
  otimes: 8855,
  perp: 8869,
  sdot: 8901,
  lceil: 8968,
  rceil: 8969,
  lfloor: 8970,
  rfloor: 8971,
  lang: 10216,
  rang: 10217,
  loz: 9674,
  spades: 9824,
  clubs: 9827,
  hearts: 9829,
  diams: 9830,
};

const NAMED: Record<string, number> = (() => {
  const t: Record<string, number> = { ...OTHER_NAMES };
  LATIN1_NAMES.split(" ").forEach((n, i) => (t[n] = 160 + i));
  GREEK_UPPER.split(" ").forEach((n, i) => {
    if (n !== "_") t[n] = 913 + i;
  });
  GREEK_LOWER.split(" ").forEach((n, i) => (t[n] = 945 + i));
  return t;
})();

/** HTML5's remapping of the C1 numbers a page means as windows-1252. */
const C1_REMAP: Record<number, number> = {
  0x80: 0x20ac,
  0x82: 0x201a,
  0x83: 0x0192,
  0x84: 0x201e,
  0x85: 0x2026,
  0x86: 0x2020,
  0x87: 0x2021,
  0x88: 0x02c6,
  0x89: 0x2030,
  0x8a: 0x0160,
  0x8b: 0x2039,
  0x8c: 0x0152,
  0x8e: 0x017d,
  0x91: 0x2018,
  0x92: 0x2019,
  0x93: 0x201c,
  0x94: 0x201d,
  0x95: 0x2022,
  0x96: 0x2013,
  0x97: 0x2014,
  0x98: 0x02dc,
  0x99: 0x2122,
  0x9a: 0x0161,
  0x9b: 0x203a,
  0x9c: 0x0153,
  0x9e: 0x017e,
  0x9f: 0x0178,
};

function fromCodePoint(n: number): string {
  if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "�";
  return String.fromCodePoint(C1_REMAP[n] ?? n);
}

/**
 * Character references resolved in one pass (so "&amp;lt;" stays "&lt;"):
 * decimal, hex, and the named ones above; a non-breaking space is shown as an
 * ordinary one.
 */
export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s
    .replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*)(;?)/g, (whole, ref, semi) => {
      if (ref[0] === "#") {
        const n =
          ref[1] === "x" || ref[1] === "X"
            ? parseInt(ref.slice(2), 16)
            : parseInt(ref.slice(1), 10);
        return fromCodePoint(n);
      }
      const cp = semi ? NAMED[ref] : undefined;
      return cp === undefined ? whole : String.fromCodePoint(cp);
    })
    .replace(/\u00a0/g, " ");
}
