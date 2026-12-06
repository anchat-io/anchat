/**
 * Incoming Share Store
 *
 * Module-level hand-over between the share picker (which chose a chat and
 * staged the shared files, or took a shared link or text) and that chat's
 * composer (which owns the strip of pending attachments, its limit, and the
 * text, which a shared link or text joins below what is already typed). Same shape as
 * `pendingChatSearchOpen`: one writer sets it, the composer consumes it once.
 *
 * It is a hand-over and not a second list: the composer takes the attachments
 * out the moment it can, and from then on the strip is the only holder. One
 * share is held at a time; a later one replaces an earlier that nobody took,
 * and `setIncomingShare` returns the replaced one so its files are deleted by
 * the caller, never left behind.
 *
 * Keyed by account AND conversation: a share staged for one account is never
 * handed to another account's composer.
 */

import type { PendingAttachment } from "@/ui/ChatInput/MultiAttachmentPreview";

export interface IncomingShare {
  accountId: string;
  conversationId: string;
  attachments: PendingAttachment[];
  /** A shared link or text for the composer's text, unsent; null for a share of files. */
  text: string | null;
}

let held: IncomingShare | null = null;
const listeners = new Set<() => void>();

/** Hold `share` for its chat's composer. Returns the share it replaced, if one was never taken. */
export function setIncomingShare(share: IncomingShare): IncomingShare | null {
  const replaced = held;
  held = share;
  for (const listener of [...listeners]) listener();
  return replaced;
}

/**
 * Take the share held for this chat of this account — read and cleared in one
 * step, so two composers (the chat opened twice) cannot both attach it.
 */
export function takeIncomingShare(conversationId: string, accountId: string): IncomingShare | null {
  if (!held || held.conversationId !== conversationId || held.accountId !== accountId) return null;
  const taken = held;
  held = null;
  return taken;
}

/** Called after a share is set, so a composer that is already open takes it at once. Returns the unsubscribe. */
export function subscribeIncomingShare(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
