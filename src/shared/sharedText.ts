/**
 * Text and links shared INTO the app: what the composer is given and
 * how it joins what the person has already typed. Pure.
 *
 * A shared link or text is never sent on its own: it goes into the chosen chat's
 * composer and the person edits it and taps send.
 */

/**
 * The one string a share of text or a link puts in the composer. The share
 * sheet reports a link as `webUrl` and the text it came with (Android: the
 * `EXTRA_TEXT`, which a browser fills with "Title\nhttps://…"; iOS: the URL
 * itself). When the text already holds the link it IS the share; otherwise the
 * link follows it, so the link is never lost and never written twice. Null when
 * nothing readable remains (blank text is no text).
 */
export function sharedTextOf(input: {
  text?: string | null;
  webUrl?: string | null;
}): string | null {
  const text = input.text?.trim() ?? "";
  const url = input.webUrl?.trim() ?? "";
  if (text && url && !text.includes(url)) return `${text}\n${url}`;
  return text || url || null;
}

/** The composer's text after a share lands in it: below what is already there, never over it. */
export function withSharedText(current: string, shared: string): string {
  return current.length > 0 ? `${current}\n${shared}` : shared;
}
