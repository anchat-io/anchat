/**
 * Where a link really goes.
 *
 * The "Leave AnChat?" dialog used to say "this link will open outside AnChat"
 * and nothing about WHERE, so a lookalike host (`аррӏе.com` in Cyrillic,
 * `paypal.com@evil.example`) read as the real thing. This is the one place that
 * reads a link's destination, and it is strict on purpose: React Native's own
 * `URL` is a few regexes (no host validation, no IDN), so it is not used here.
 *
 *   - `web`: http or https. `host` is the ASCII form (punycode for an
 *     internationalized name), so a lookalike shows as `xn--...`. Any userinfo
 *     (`user@`) and port are dropped from `host`: they are not the destination.
 *   - `app`: one of `APP_URL_SCHEMES` (mailto:, tel:, tg:, ...), deliberately
 *     supported and handed to the OS as before.
 *   - `refused`: a link that cannot be parsed, or whose scheme is neither of the
 *     above. It is not opened, and the reason names what was wrong.
 */

import { punycodeEncode } from "@/shared/punycode";

// App URL schemes (non-http links like tel:, mailto:, etc.) that the OS hands to
// the app that registered them. Deliberately supported; any other scheme is refused.
export const APP_URL_SCHEMES = [
  "tg",
  "telegram",
  "mailto",
  "tel",
  "sms",
  "facetime",
  "maps",
  "comgooglemaps",
  "waze",
  "twitter",
  "fb",
  "instagram",
  "whatsapp",
  "viber",
  "line",
  "snapchat",
  "itms-apps",
  "itms-appss",
  "signal",
  "discord",
  "spotify",
  "vnd.youtube",
  "reddit",
  "linkedin",
  "pinterest",
  "tiktok",
  "zoom",
  "zoomus",
  "skype",
  "msteams",
];

export type LinkDestination =
  | { kind: "web"; url: string; host: string; internationalized: boolean }
  | { kind: "app"; url: string; scheme: string }
  | { kind: "refused"; reason: "unparseable" }
  | { kind: "refused"; reason: "scheme"; scheme: string };

// --- Host --------------------------------------------------------------------

const LABEL_SEPARATORS = /[.。．｡]/;
const ASCII_LABEL = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/;
const IPV6_LITERAL = /^\[[0-9a-f:.]+\]$/;

/** The ASCII form of a host, or null when it is not a host at all. */
function asciiHost(rawHost: string): { host: string; internationalized: boolean } | null {
  if (IPV6_LITERAL.test(rawHost.toLowerCase())) {
    return { host: rawHost.toLowerCase(), internationalized: false };
  }
  // No percent-escapes in a host, no empty host.
  if (rawHost === "" || rawHost.includes("%")) return null;
  const unicode = rawHost.normalize("NFKC").toLowerCase();
  const labels = unicode.split(LABEL_SEPARATORS);
  // One trailing dot is the root label: the same host.
  if (labels.length > 1 && labels[labels.length - 1] === "") labels.pop();
  let internationalized = false;
  const ascii: string[] = [];
  for (const label of labels) {
    if (label === "") return null;
    // eslint-disable-next-line no-control-regex -- the test is "is every char ASCII"
    const isAscii = /^[\x00-\x7f]*$/.test(label);
    const asciiLabel = isAscii ? label : `xn--${punycodeEncode(label)}`;
    if (!isAscii) internationalized = true;
    if (asciiLabel.length > 63 || !ASCII_LABEL.test(asciiLabel)) return null;
    ascii.push(asciiLabel);
  }
  const host = ascii.join(".");
  if (host.length > 253) return null;
  return { host, internationalized };
}

/** The host of an http(s) URL's authority, port and userinfo removed. */
function hostOfAuthority(authority: string): string | null {
  // A backslash is a slash to browsers: `https://good.example\@evil.example`.
  if (authority.includes("\\")) return null;
  const at = authority.lastIndexOf("@");
  const hostPort = at === -1 ? authority : authority.slice(at + 1);
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return null;
    const rest = hostPort.slice(close + 1);
    return rest === "" || /^:\d*$/.test(rest) ? hostPort.slice(0, close + 1) : null;
  }
  const colon = hostPort.indexOf(":");
  if (colon === -1) return hostPort;
  return /^\d*$/.test(hostPort.slice(colon + 1)) ? hostPort.slice(0, colon) : null;
}

// Whitespace and control characters, in any link, are never part of one.
// eslint-disable-next-line no-control-regex -- that is exactly the test
const UNSAFE_CHARS = /[\s\x00-\x1f\x7f]/;
const SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * Classify a link. `isBareDomain` says whether a scheme-less text is a bare
 * domain the app recognises (`isValidUrl`); it is passed in so this file stays
 * free of the proxy client.
 */
export function classifyLink(
  raw: string,
  isBareDomain: (text: string) => boolean,
): LinkDestination {
  const url = raw.trim();
  if (url === "" || UNSAFE_CHARS.test(url)) return { kind: "refused", reason: "unparseable" };

  const match = SCHEME.exec(url);
  if (!match) {
    return isBareDomain(url)
      ? classifyWeb(`https://${url}`)
      : { kind: "refused", reason: "unparseable" };
  }
  const scheme = match[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return classifyWeb(url);
  if (APP_URL_SCHEMES.includes(scheme)) return { kind: "app", url, scheme };
  return { kind: "refused", reason: "scheme", scheme: scheme.slice(0, 24) };
}

function classifyWeb(url: string): LinkDestination {
  const afterScheme = url.slice(url.indexOf(":") + 1);
  if (!afterScheme.startsWith("//")) return { kind: "refused", reason: "unparseable" };
  const rest = afterScheme.slice(2);
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const rawHost = hostOfAuthority(authority);
  const parsed = rawHost === null ? null : asciiHost(rawHost);
  if (!parsed) return { kind: "refused", reason: "unparseable" };
  return { kind: "web", url, host: parsed.host, internationalized: parsed.internationalized };
}

/** The words the dialog opens with for a web link. */
export function destinationLine(dest: Extract<LinkDestination, { kind: "web" }>): string {
  const line = `You are about to open ${dest.host}.`;
  return dest.internationalized
    ? `${line}\nThis address uses non-Latin characters; the form above is how the network reads it.`
    : line;
}

/** What the refusal tells the person, by name. */
export function refusalMessage(dest: Extract<LinkDestination, { kind: "refused" }>): string {
  return dest.reason === "scheme"
    ? `AnChat opens web links and a few app links only. This one uses "${dest.scheme}:", so it was not opened.`
    : "This link could not be read as an address, so it was not opened.";
}
