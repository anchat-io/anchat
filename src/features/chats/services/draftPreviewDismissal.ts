/**
 * The card's × on ONE draft: the link the person removed the
 * preview of, for the account that typed it. It belongs to the composer, not to
 * the shared preview cache, so it lives exactly as long as the draft keeps that
 * link: no ten-minute expiry, no eviction by other links, nothing carried into
 * another chat's draft of the same URL. The send of the draft asks it
 * (`covers`) and carries no preview.
 */

import { extractFirstUrl } from "@/shared/linkPreviewParse";

export class DraftPreviewDismissal {
  private dismissed: { owner: string; url: string } | null = null;

  /** The person removed the card of `url`, asked for under `owner`. */
  dismiss(owner: string, url: string): void {
    this.dismissed = { owner, url };
  }

  /**
   * The draft's text changed: a draft that left the dismissed link (another
   * link, none, another account) ends the dismissal — the same link typed again
   * afterwards is asked for as usual. True while the dismissal still stands for
   * the draft's link, so nothing is asked for it.
   */
  onDraftText(owner: string | null, text: string): boolean {
    const d = this.dismissed;
    if (!d) return false;
    if (d.owner === owner && extractFirstUrl(text) === d.url) return true;
    this.dismissed = null;
    return false;
  }

  /** Whether the send of `text` by `owner` is the dismissed draft's: it carries no preview. */
  covers(owner: string | null | undefined, text: string): boolean {
    const d = this.dismissed;
    return d !== null && d.owner === owner && extractFirstUrl(text) === d.url;
  }
}
