/**
 * A reply always draws its quote, whatever range its original is in.
 *
 * The chat renders ONE held range, and the quote was looked up only in it
 * (`messagesById`): a reply to a message outside the window drew no quote at all,
 * like a message that is not a reply. Held here:
 *
 *   1. the reader (`QuotedMessageReader`, the hook's logic over fakes): an id is
 *      read once by id from the local database; a held text row is its opened
 *      text, a media row its label, a deleted row "deleted", a row that does not
 *      open "unopened" (said), a row not on the device "not held"; a failed read
 *      is said and read again on the next change, never taken for "not held";
 *      `messages_changed` with an id reads that one again, without one reads all;
 *      a later read wins over an earlier one;
 *   2. `replyQuoteFor` never answers "no quote" for an id: the window's own row,
 *      else what the reader knows, else the stub; `sameQuote` keeps the object
 *      while it shows the same thing (the rows are memoised);
 *   3. the second line: the opened text, never the stored ciphertext, and its own
 *      words for a stub, a deleted and an unopened original;
 *   4. the source: the bubble draws a quote for every reply and jumps by id;
 *      ChatScreen reads the quotes outside the window through the hook.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { Message } from "@/db/types";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { isHistoryLocked } from "@/presentation/hooks/historyLocked";
import {
  QuotedMessageReader,
  replyQuoteFor,
  sameQuote,
  type QuotedMessageDeps,
} from "@/presentation/hooks/quotedMessages";
import { quotePreviewText } from "@/ui/ReplyPreview/quotePreviewText";

const ROOT = join(__dirname, "..", "..");

const row = (id: string, over: Partial<Message> = {}): Message =>
  ({
    message_id: id,
    conversation_id: "c1",
    sender_id: "bob",
    content_type: "TEXT",
    encrypted_content: `CIPHERTEXT-${id}`,
    version_id: "v1",
    ...over,
  }) as Message;

function harness(
  rows: Record<string, Message | "throws">,
  opens: Record<string, string | "throws" | "locked">,
) {
  const reads: string[] = [];
  const failed: string[] = [];
  let changes = 0;
  const pending: Array<() => void> = [];
  let holdReads = false;
  const deps: QuotedMessageDeps = {
    read: async id => {
      reads.push(id);
      // What the database holds when the read is ASKED, answered when released.
      const r = rows[id];
      if (holdReads) await new Promise<void>(res => pending.push(res));
      if (r === "throws") throw new Error("read failed");
      return r ?? null;
    },
    open: async (id, r) => {
      const text = opens[`${id}@${r.version_id}`] ?? opens[id];
      if (text === "locked") throw new HistoryLockedError("own copy");
      if (text === undefined || text === "throws") throw new Error("does not open");
      return text;
    },
    isLocked: isHistoryLocked,
    onFailed: (id, stage) => void failed.push(`${stage}:${id}`),
  };
  const reader = new QuotedMessageReader(deps, () => void changes++);
  return {
    reader,
    reads,
    failed,
    changes: () => changes,
    hold: (v: boolean) => (holdReads = v),
    releaseFirst: () => pending.shift()?.(),
    releaseLast: () => pending.pop()?.(),
  };
}

const settle = () => new Promise(r => setTimeout(r, 0));

describe("the reader reads a quoted message by id from the local database", () => {
  it("answers each kind of what the device holds", async () => {
    const h = harness(
      {
        text: row("text"),
        photo: row("photo", { content_type: "IMAGE" }),
        gone: row("gone", { deleted_at: "2026-11-01T00:00:00Z" }),
        shut: row("shut"),
      },
      { text: "hello from before the window" },
    );
    h.reader.want(["text", "photo", "gone", "shut", "absent"]);
    await settle();
    const text = h.reader.get("text");
    expect(text?.kind).toBe("held");
    expect(
      text?.kind === "held" && (text.message as { decrypted_content?: string }).decrypted_content,
    ).toBe("hello from before the window");
    const photo = h.reader.get("photo");
    expect(photo?.kind === "held" && photo.message.content_type).toBe("IMAGE");
    expect(h.reader.get("gone")).toEqual({ kind: "deleted" });
    expect(h.reader.get("shut")?.kind).toBe("unopened");
    expect(h.reader.get("absent")).toEqual({ kind: "not_held" });
    // Two facts, two lines in the log: a row that does not open is said.
    expect(h.failed).toEqual(["open:shut"]);
  });

  it("a quote of a locked history is LOCKED, not unopened, and opens on the next read", async () => {
    const opens: Record<string, string> = { q: "locked" };
    const h = harness({ q: row("q") }, opens);
    h.reader.want(["q"]);
    await settle();
    const locked = h.reader.get("q");
    // MUTATION: locked folded into unopened — "Message can't be shown here" for a row that can.
    expect(locked?.kind).toBe("locked");
    // Not a failure: nothing said at warn.
    expect(h.failed).toEqual([]);
    const quote = replyQuoteFor("q", new Map(), locked);
    expect(quote.kind).toBe("locked");
    expect(quotePreviewText(quote)).toBe("Unlock to read");
    // The vault opened: the hook reads every quote again (`reader.changed()`).
    opens.q = "the text, after the unlock";
    h.reader.changed();
    await settle();
    const opened = h.reader.get("q");
    expect(opened?.kind).toBe("held");
    expect(
      opened?.kind === "held" &&
        (opened.message as { decrypted_content?: string }).decrypted_content,
    ).toBe("the text, after the unlock");
  });

  it("reads an id once, however often it is wanted", async () => {
    const h = harness({ a: row("a") }, { a: "x" });
    h.reader.want(["a"]);
    h.reader.want(["a", "a"]);
    await settle();
    h.reader.want(["a"]);
    expect(h.reads).toEqual(["a"]);
  });

  it("a read that fails is said, stays unknown (a stub), and is read again on the next change", async () => {
    const rows: Record<string, Message | "throws"> = { a: "throws" };
    const h = harness(rows, { a: "back" });
    h.reader.want(["a"]);
    await settle();
    // MUTATION: a failed read stored as "not held".
    expect(h.reader.get("a")).toBeUndefined();
    expect(h.failed).toEqual(["read:a"]);
    rows.a = row("a");
    h.reader.changed();
    await settle();
    expect(h.reader.get("a")?.kind).toBe("held");
  });

  it("a change naming a quoted message reads that one again, and no other", async () => {
    const h = harness({ a: row("a"), b: row("b") }, { a: "first", b: "b" });
    h.reader.want(["a", "b"]);
    await settle();
    h.reader.changed("a");
    h.reader.changed("not-quoted");
    await settle();
    // MUTATION: the emit not handled — the quote keeps its first text after an edit.
    expect(h.reads).toEqual(["a", "b", "a"]);
    h.reader.changed();
    await settle();
    expect(h.reads.slice(3).sort()).toEqual(["a", "b"]);
    expect(h.changes()).toBeGreaterThanOrEqual(5);
  });

  it("a later read wins over an earlier one still in flight", async () => {
    const rows: Record<string, Message | "throws"> = { a: row("a", { version_id: "v1" }) };
    const h = harness(rows, { "a@v1": "old", "a@v2": "new" });
    h.hold(true);
    h.reader.want(["a"]);
    rows.a = row("a", { version_id: "v2" }); // edited while the first read runs
    h.reader.changed("a");
    // The second read answers first, then the first one, late.
    h.releaseLast();
    await settle();
    h.releaseFirst();
    await settle();
    // MUTATION: the generation check dropped — the late first read lands "old".
    const a = h.reader.get("a");
    expect(
      a?.kind === "held" && (a.message as { decrypted_content?: string }).decrypted_content,
    ).toBe("new");
  });
});

describe("a reply is never without its quote", () => {
  const inWindow = new Map<string, Message>([["w", row("w")]]);

  it("is the window's own row when the window holds it", () => {
    const q = replyQuoteFor("w", inWindow, undefined);
    expect(q.kind === "message" && q.message).toBe(inWindow.get("w"));
  });

  it("is what the reader knows, and the stub while it knows nothing or the device holds nothing", () => {
    expect(replyQuoteFor("x", inWindow, undefined)).toEqual({ kind: "stub", messageId: "x" });
    expect(replyQuoteFor("x", inWindow, { kind: "not_held" })).toEqual({
      kind: "stub",
      messageId: "x",
    });
    expect(replyQuoteFor("x", inWindow, { kind: "deleted" })).toEqual({
      kind: "deleted",
      messageId: "x",
    });
    const held = row("x");
    expect(replyQuoteFor("x", inWindow, { kind: "held", message: held })).toEqual({
      kind: "message",
      messageId: "x",
      message: held,
    });
    expect(replyQuoteFor("x", inWindow, { kind: "unopened", message: held }).kind).toBe("unopened");
  });

  it("keeps the object while it shows the same thing", () => {
    const a = replyQuoteFor("w", inWindow, undefined);
    expect(sameQuote(a, replyQuoteFor("w", inWindow, undefined))).toBe(a);
    const stub = replyQuoteFor("x", inWindow, undefined);
    expect(sameQuote(stub, replyQuoteFor("x", inWindow, undefined))).toBe(stub);
    const changed = replyQuoteFor("w", new Map([["w", row("w")]]), undefined);
    expect(sameQuote(a, changed)).toBe(changed);
  });
});

describe("the quote's second line", () => {
  it("is the opened text, never the stored ciphertext", () => {
    const opened = { ...row("a"), decrypted_content: "the words" } as Message;
    expect(quotePreviewText({ kind: "message", messageId: "a", message: opened })).toBe(
      "the words",
    );
    // MUTATION: the old `decrypted_content || encrypted_content` — the ciphertext is drawn.
    expect(quotePreviewText({ kind: "message", messageId: "a", message: row("a") })).toBe(
      "Message",
    );
  });

  it("says a stub, a deleted and an unopened original in words of their own", () => {
    expect(quotePreviewText({ kind: "stub", messageId: "a" })).toBe("Original message");
    expect(quotePreviewText({ kind: "deleted", messageId: "a" })).toBe("Message deleted");
    expect(quotePreviewText({ kind: "unopened", messageId: "a", message: row("a") })).toBe(
      "Message can't be shown here",
    );
  });

  it("labels media", () => {
    const photo = { ...row("p", { content_type: "IMAGE" }), decrypted_content: "" } as Message;
    expect(quotePreviewText({ kind: "message", messageId: "p", message: photo })).toBe("📷 Image");
  });
});

describe("the bubble and the screen draw every reply's quote", () => {
  const bubble = readFileSync(join(ROOT, "src/ui/MessageBubble/MessageBubble.tsx"), "utf8");
  const screen = readFileSync(join(ROOT, "src/features/chats/screens/ChatScreen.tsx"), "utf8");

  it("the bubble draws a quote whenever the message is a reply, and jumps by id", () => {
    // MUTATION: a quote drawn only when the original row is in hand.
    expect(bubble).not.toMatch(/\{replyToMessage && \(/);
    expect(bubble.match(/\{replyQuote && \(/g)?.length).toBe(6);
    expect(bubble).toMatch(/onReplyPress\?\.\(replyQuote\.messageId\)/);
  });

  it("the screen reads the quotes outside the window through the hook", () => {
    expect(screen).toMatch(/useQuotedMessages\(\{/);
    expect(screen).toMatch(/replyQuoteFor\(quoted, messagesById, quotedOf\(quoted\)\)/);
    expect(screen).not.toMatch(/messagesById\.get\(message\.reply_to_message_id\)/);
  });
});
