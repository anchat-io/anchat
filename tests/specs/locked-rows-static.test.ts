/**
 * A vault's close and reopen draws no animation per row.
 *
 * On a Pixel the app stopped answering on open: every native event replayed the animation
 * library's props registry onto views already gone, and each failure was logged on the main
 * thread. What fed it from this app: a closed history drew each row of an open chat as a pulsing
 * skeleton, two animated views per row, all mounted and unmounted together at every close and
 * reopen; the cold-open skeleton pulsed a score of views and never stopped its pulse; and a tile
 * whose own copy waits for the vault spun a spinner each. A locked row is now still, the cold
 * skeleton is ONE animated view cancelled when it goes, an owed tile is drawn still, and the rows
 * the reader sees are opened first when the vault opens again.
 *
 * Rendered for real (react-dom's server renderer) over host stand-ins that name what they are:
 * an animated view and a plain one are told apart in the markup.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";

jest.mock("react-native", () => {
  const R = require("react");
  const host =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      R.createElement(tag, null, children);
  return {
    View: host("rn-view"),
    Text: host("rn-text"),
    Platform: { OS: "android", select: (o: Record<string, unknown>) => o.android ?? o.default },
    StyleSheet: { create: (s: unknown) => s },
  };
});
jest.mock("react-native-reanimated", () => {
  const R = require("react");
  const animated = ({ children }: { children?: React.ReactNode }) =>
    R.createElement("animated-view", null, children);
  return {
    __esModule: true,
    default: { View: animated },
    useSharedValue: (v: unknown) => ({ value: v }),
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useReducedMotion: () => false,
    withRepeat: (a: unknown) => a,
    withTiming: (v: unknown) => v,
    cancelAnimation: () => undefined,
    Easing: { inOut: (e: unknown) => e, ease: (t: number) => t },
  };
});

import { DecryptPlaceholder, decryptPlaceholderOf } from "@/ui/MessageBubble/DecryptPlaceholder";
import { messagesWithoutText } from "@/presentation/hooks/decryptedText";
import { rowsShownFirst, SHOWN_FIRST } from "@/presentation/hooks/messageWindow";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";

const { renderToStaticMarkup } = jest.requireActual("react-dom/server") as {
  renderToStaticMarkup(element: React.ReactElement): string;
};
const read = (file: string) => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
const count = (markup: string, tag: string) => markup.split(`<${tag}>`).length - 1;

/** A chat's rows as the bubble draws their text slot: a placeholder, or the text. */
function Chat({ rows }: { rows: DecryptedMessage[] }): React.ReactElement {
  return React.createElement(
    React.Fragment,
    null,
    rows.map(row => {
      const kind = decryptPlaceholderOf(row);
      return kind
        ? React.createElement(DecryptPlaceholder, { key: row.message_id, kind, tint: "#fff" })
        : React.createElement("rn-text", { key: row.message_id }, row.decrypted_content);
    }),
  );
}

const rows35 = Array.from(
  { length: 35 },
  (_, i) =>
    ({
      message_id: `m${i}`,
      conversation_id: "c",
      sender_id: i % 2 ? "alice" : "bob",
      content_type: "TEXT",
      encryption_version: 3,
      created_seq: i + 1,
      decrypted_content: `text ${i}`,
    }) as unknown as DecryptedMessage,
);

describe("a 35-row chat through a vault's close and reopen", () => {
  it("draws its locked rows still: no animated view, the same two bars each", () => {
    const open = renderToStaticMarkup(React.createElement(Chat, { rows: rows35 }));
    expect(count(open, "animated-view")).toBe(0);
    // The vault closes: every row's text is dropped and it is drawn locked.
    const closed = renderToStaticMarkup(
      React.createElement(Chat, { rows: messagesWithoutText(rows35) }),
    );
    // MUTATION: the pulse for a locked row too — 70 animated views mounted at once.
    expect(count(closed, "animated-view")).toBe(0);
    // Same look: a box and two bars per row.
    expect(count(closed, "rn-view")).toBe(35 * 3);
    // It opens again: the text, and still nothing animated.
    const reopened = renderToStaticMarkup(React.createElement(Chat, { rows: rows35 }));
    expect(count(reopened, "animated-view")).toBe(0);
    expect(count(reopened, "rn-text")).toBe(35);
  });

  it("a key still on its way pulses, as before; a row both pending and locked waits for its key", () => {
    expect(decryptPlaceholderOf({ decrypt_pending: true })).toBe("pending");
    expect(decryptPlaceholderOf({ decrypt_locked: true })).toBe("locked");
    expect(decryptPlaceholderOf({ decrypt_pending: true, decrypt_locked: true })).toBe("pending");
    expect(decryptPlaceholderOf({})).toBeNull();
    const pending = renderToStaticMarkup(
      React.createElement(DecryptPlaceholder, { kind: "pending", tint: "#fff" }),
    );
    expect(count(pending, "animated-view")).toBe(2);
  });

  it("the bubble draws its placeholder from that one decision", () => {
    const bubble = read("src/ui/MessageBubble/MessageBubble.tsx");
    expect(bubble).toMatch(/const placeholder = decryptPlaceholderOf\(message as any\);/);
    expect(bubble).toMatch(/<DecryptPlaceholder\s+kind=\{placeholder\}/);
    expect(bubble).not.toMatch(/function DecryptingSkeleton/);
  });
});

describe("the cold-open skeleton", () => {
  it("is ONE animated view however many rows it draws (source: no JSX transform here)", () => {
    const src = read("src/features/chats/components/ChatSkeleton/ChatSkeleton.tsx");
    // MUTATION: the pulse per row — 19 animated views at every cold open.
    expect(src.match(/<Animated\.View/g)).toHaveLength(1);
    // That one is the container the rows are drawn in, and it carries the pulse.
    expect(src).toMatch(
      /<Animated\.View\s+style=\{\[\s*styles\.container,[^]*?animatedStyle,\s*\]\}/,
    );
  });

  it("cancels its pulse when it goes", () => {
    const src = read("src/features/chats/components/ChatSkeleton/ChatSkeleton.tsx");
    // MUTATION: never cancelled — the pulse runs on past the skeleton.
    expect(src).toMatch(/return \(\) => cancelAnimation\(pulse\);\s*\}, \[pulse\]\);/);
  });
});

describe("a tile whose own copy waits for the vault is drawn still", () => {
  it("in a grid: the spinner only for a load under way", () => {
    const grid = read("src/ui/AttachmentGrid/AttachmentGrid.tsx");
    expect(grid).toMatch(/const spins = isLoading && tile\?\.kind === "loading";/);
    // MUTATION: a spinner for an owed tile too.
    expect(grid).toMatch(/\{spins \? <Spinner size=\{20\} tone="brand" \/> : null\}/);
    expect(grid).not.toMatch(/\n\s*<Spinner size=\{20\} tone="brand" \/>\n/);
  });

  it("alone: the spinner only for a load or an upload", () => {
    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(bubble).toMatch(/const spins = isLoading \|\| \(isFromUser && isUploading\);/);
    expect(bubble).toMatch(/\{spins \? <Spinner size=\{36\} tone="brand" \/> : null\}/);
  });
});

describe("the vault opening again opens the rows on screen first", () => {
  const seqs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ created_seq: (n - i) as number | null }));

  it("a live chat: its newest rows, an own send not placed yet first of all", () => {
    const rows = [...seqs(50), { created_seq: null }];
    const first = rowsShownFirst(rows, { kind: "live" });
    expect(first.size).toBe(SHOWN_FIRST);
    expect(first.has(50)).toBe(true);
    const firstSeqs = [...first].map(i => rows[i].created_seq).filter(s => s !== null);
    expect(Math.min(...(firstSeqs as number[]))).toBe(50 - SHOWN_FIRST + 2);
  });

  it("an anchored one: the rows around its position", () => {
    const rows = seqs(50);
    const first = rowsShownFirst(rows, { kind: "anchored", at: 10 });
    const firstSeqs = [...first].map(i => rows[i].created_seq as number);
    expect(Math.max(...firstSeqs.map(s => Math.abs(s - 10)))).toBeLessThanOrEqual(SHOWN_FIRST / 2);
  });

  it("the window's read on the opening draws those first, then the rest (source: the hook)", () => {
    const hook = read("src/presentation/hooks/useMessages.ts");
    const read1 = hook.slice(hook.indexOf("const fetchAndDecrypt = async"));
    const branch = read1.slice(read1.indexOf('coalescer.reason === "history-unlocked"'));
    const firstCommit = branch.indexOf("setDbMessages(");
    const rest = branch.indexOf("shown.map((row, i) => opened.get(i) ?? decodeRow(row");
    // MUTATION: the window opened as one — the screen waits for every row of it.
    expect(branch.indexOf("rowsShownFirst(shown, windowRef.current.view)")).toBeGreaterThan(-1);
    expect(firstCommit).toBeGreaterThan(-1);
    expect(firstCommit).toBeLessThan(rest);
  });
});
