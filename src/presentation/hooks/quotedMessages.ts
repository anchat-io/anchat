/**
 * The message a reply quotes, when the chat's window does not hold it.
 *
 * The chat renders ONE held range (the rule: "the chat renders one"), and
 * a reply's quote was looked up only in that window (`messagesById`): a reply to
 * a message outside it — older than the window, or in a range the device holds
 * apart — drew NO quote at all, the same as a message that is not a reply. The
 * quote is now read by id from the local database (any held row, whatever range
 * it is in), once per id, kept for the screen, and read again when that message
 * changes. A message this device does not hold is a quote all the same: a stub
 * that still jumps to it (`showAroundMessage` fetches it).
 *
 * Pure of React and of the infra: the hook (`useQuotedMessages`) hands it the
 * repository read and the decrypt, so a spec drives it over a fake.
 */

import type { Message } from "@/db/types";

/** A quoted row as the preview reads it: the text it opened to, never its ciphertext. */
export type QuotedRow = Message & { decrypted_content: string };

/** What the device holds of a quoted message. */
export type QuotedState =
  /** Held and opened: `message.decrypted_content` is its text (empty for media). */
  | { kind: "held"; message: Message }
  /** Held, and this device cannot open it (yet): drawn with its sender, not its text. */
  | { kind: "unopened"; message: Message }
  /**
   * Held, and the account's history is locked: it opens when the vault
   * does, which reads every quote again.
   */
  | { kind: "locked"; message: Message }
  /** Held as deleted. */
  | { kind: "deleted" }
  /** Not on this device. */
  | { kind: "not_held" };

export interface QuotedMessageDeps {
  /** One row by id, any held row (`MessageRepository.findById`). */
  read: (messageId: string) => Promise<Message | null>;
  /** The text of a held TEXT row (cache-first decrypt). Throws when it cannot be opened. */
  open: (messageId: string, row: Message) => Promise<string>;
  /**
   * Said when a read fails or a held row does not open: told apart from "not
   * held" in the log. A failed read leaves the quote a stub, read again on the
   * next change of the conversation; it is never taken for "not held".
   */
  onFailed: (messageId: string, stage: "read" | "open", err: unknown) => void;
  /** Whether an open failed only because the history is locked (`isHistoryLocked`). */
  isLocked: (err: unknown) => boolean;
}

export class QuotedMessageReader {
  private readonly states = new Map<string, QuotedState>();
  /** The read in flight per id, by generation: a later read wins over an earlier one. */
  private readonly generation = new Map<string, number>();

  constructor(
    private readonly deps: QuotedMessageDeps,
    private readonly onChange: () => void,
  ) {}

  /** What is known of `messageId`, or undefined while its first read runs. */
  get(messageId: string): QuotedState | undefined {
    return this.states.get(messageId);
  }

  /** Read every id not read yet. An id already known (or being read) is not read again. */
  want(messageIds: Iterable<string>): void {
    for (const id of messageIds) {
      if (!this.generation.has(id)) void this.load(id);
    }
  }

  /**
   * The decrypted text was dropped (the history vault closed, `decryptedText.ts`): every quote
   * that holds text is drawn as locked, its sender kept, and a read still in flight keeps nothing
   * (a later read answers). The vault's opening reads every quote again (`changed`).
   */
  dropText(): void {
    for (const id of Array.from(this.generation.keys())) {
      this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
    }
    let dropped = false;
    for (const [id, state] of this.states) {
      if (state.kind !== "held" || state.message.content_type !== "TEXT") continue;
      const { decrypted_content: _text, ...row } = state.message as QuotedRow;
      this.states.set(id, { kind: "locked", message: row as Message });
      dropped = true;
    }
    if (dropped) this.onChange();
  }

  /**
   * A message of the conversation changed (`messages_changed:<conv>`). With its
   * id: read that one again if it is quoted. Without (a synthetic emit): read
   * every quoted one again.
   */
  changed(messageId?: string): void {
    if (messageId !== undefined) {
      if (this.generation.has(messageId)) void this.load(messageId);
      return;
    }
    for (const id of Array.from(this.generation.keys())) void this.load(id);
  }

  private async load(messageId: string): Promise<void> {
    const mine = (this.generation.get(messageId) ?? 0) + 1;
    this.generation.set(messageId, mine);
    let row: Message | null;
    try {
      row = await this.deps.read(messageId);
    } catch (err) {
      this.deps.onFailed(messageId, "read", err);
      return;
    }
    const state = await this.stateOf(messageId, row);
    if (this.generation.get(messageId) !== mine) return; // a later read answers
    this.states.set(messageId, state);
    this.onChange();
  }

  private async stateOf(messageId: string, row: Message | null): Promise<QuotedState> {
    if (!row) return { kind: "not_held" };
    if (row.deleted_at) return { kind: "deleted" };
    // A media message's quote is its label (ReplyPreview), not its body.
    if (row.content_type !== "TEXT") {
      return { kind: "held", message: { ...row, decrypted_content: "" } as QuotedRow };
    }
    try {
      const text = await this.deps.open(messageId, row);
      return { kind: "held", message: { ...row, decrypted_content: text } as QuotedRow };
    } catch (err) {
      // Locked is not a failure: no warning, and the unlock reads it again.
      if (this.deps.isLocked(err)) return { kind: "locked", message: row };
      this.deps.onFailed(messageId, "open", err);
      return { kind: "unopened", message: row };
    }
  }
}

/** What a reply bubble draws above its own content. Never absent for a reply. */
export type ReplyQuote =
  | { kind: "message"; messageId: string; message: Message }
  | { kind: "unopened"; messageId: string; message: Message }
  /** The history is locked: drawn with its sender, its text after the unlock. */
  | { kind: "locked"; messageId: string; message: Message }
  | { kind: "deleted"; messageId: string }
  /** Not on this device, or its read still running: "Original message". */
  | { kind: "stub"; messageId: string };

/**
 * The quote for a reply to `messageId`: the window's row when it holds it (the
 * same object the list renders), else what the reader knows, else the stub.
 */
export function replyQuoteFor(
  messageId: string,
  inWindow: ReadonlyMap<string, Message>,
  quoted: QuotedState | undefined,
): ReplyQuote {
  const shown = inWindow.get(messageId);
  if (shown) return { kind: "message", messageId, message: shown };
  if (!quoted || quoted.kind === "not_held") return { kind: "stub", messageId };
  if (quoted.kind === "deleted") return { kind: "deleted", messageId };
  if (quoted.kind === "unopened") return { kind: "unopened", messageId, message: quoted.message };
  if (quoted.kind === "locked") return { kind: "locked", messageId, message: quoted.message };
  return { kind: "message", messageId, message: quoted.message };
}

/**
 * `next`, or `previous` when it shows the same thing (the same kind of the same
 * message, the same row object): the list's rows are memoised, and a new object
 * per render would draw every reply again on each new message.
 */
export function sameQuote(previous: ReplyQuote | undefined, next: ReplyQuote): ReplyQuote {
  if (!previous || previous.kind !== next.kind || previous.messageId !== next.messageId) {
    return next;
  }
  if ("message" in previous && "message" in next && previous.message !== next.message) return next;
  return previous;
}
