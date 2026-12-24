/**
 * The chat's jump handlers keep their identity across the screen's renders.
 *
 * The chat screen hands `useChatMessageJump` a new `onJumpUnavailable` on every
 * render (an inline arrow). As a dependency of the hook's callbacks it gave
 * every one of them — each row's quote tap (`scrollToOriginalMessage`, the
 * bubble's `onReplyPress`) among them — a new identity on every render, so the
 * memoised bubble re-rendered every row whenever anything on the screen
 * changed. The hook now reads it when a jump cannot land, so the handlers move
 * only with a real dependency, and the newest callback is still the one called.
 *
 * Rendered for real (react-dom/client over a stub container, as
 * chat-message-jump-scroll.test.ts does). The screen cannot be rendered in this
 * suite, so the lines that wire the row to these handlers are pinned on their
 * source.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { useChatMessageJump } from "@/features/chats/hooks/useChatMessageJump";
import { FollowHold } from "@/features/chats/followHold";
import type { Message } from "@/db/types";
import type { JumpOutcome } from "@/presentation/hooks/useMessages.types";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

type Item = { type: "message"; key: string; data: Message };
const ITEMS: Item[] = [
  { type: "message", key: "m1", data: { message_id: "m1" } as unknown as Message },
];

type Hook = ReturnType<typeof useChatMessageJump>;
let hook: Hook;
let root: { render(el: React.ReactElement): void; unmount(): void };
let hold: FollowHold;
let windowOutcome: JumpOutcome = "missing";
// The screen's other inputs, stable as the screen's are.
const showAroundMessage = async (): Promise<JumpOutcome> => windowOutcome;
const scrollToMessage = () => undefined;
const holdFollow = () => hold.take(10_000);
const markReactionsAsSeen = () => undefined;
const markMentionsAsSeen = () => undefined;

// A memoised row that takes the quote tap, as the bubble does: counts its renders.
let rowRenders = 0;
const Row = React.memo(function Row(_props: { onReplyPress: (id: string) => void }): null {
  rowRenders += 1;
  return null;
});

/** The screen's shape: an inline `onJumpUnavailable`, a row handed the quote tap. */
function Screen({ said, unrelated }: { said: string[]; unrelated: number }) {
  hook = useChatMessageJump({
    messagesWithSeparators: ITEMS,
    showAroundMessage,
    onJumpUnavailable: outcome => {
      said.push(`${unrelated}:${outcome}`);
    },
    scrollToMessage,
    holdFollow,
    markReactionsAsSeen,
    markMentionsAsSeen,
  });
  return React.createElement(Row, { onReplyPress: hook.scrollToOriginalMessage });
}

const render = (said: string[], unrelated: number) =>
  act(() => {
    root.render(React.createElement(Screen, { said, unrelated }));
  });

beforeEach(() => {
  jest.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  rowRenders = 0;
  windowOutcome = "missing";
  hold = new FollowHold();
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(() => root.unmount());
  jest.useRealTimers();
});

describe("the jump handlers keep their identity", () => {
  it("a new inline onJumpUnavailable leaves every returned handler the same", async () => {
    const said: string[] = [];
    await render(said, 1);
    const first = hook;
    await render(said, 2);
    // MUTATION: `onJumpUnavailable` back as a dependency of `rewindow` — every
    // handler below it is new on each render.
    expect(hook.scrollToOriginalMessage).toBe(first.scrollToOriginalMessage);
    expect(hook.jumpToTargetMessage).toBe(first.jumpToTargetMessage);
    expect(hook.handleUnreadReactionPress).toBe(first.handleUnreadReactionPress);
    expect(hook.handleUnreadMentionPress).toBe(first.handleUnreadMentionPress);
    expect(hook.handleUnreachable).toBe(first.handleUnreachable);
    expect(hook.findMessageIndex).toBe(first.findMessageIndex);
  });

  it("the newest onJumpUnavailable is the one told, with the reason", async () => {
    const said: string[] = [];
    await render(said, 1);
    await render(said, 2);
    await act(async () => {
      hook.scrollToOriginalMessage("gone");
      await Promise.resolve();
    });
    windowOutcome = "failed";
    await render(said, 3);
    await act(async () => {
      hook.jumpToTargetMessage("unfetched");
      await Promise.resolve();
    });
    // MUTATION: the ref filled once (never updated) — the first callback is told.
    expect(said).toEqual(["2:missing", "3:failed"]);
    expect(hook.isJumpingToMessage).toBe(false);
    expect(hold.held).toBe(false);
  });
});

describe("a memoised row given the hook's quote tap does not re-render when the screen re-renders with a new inline callback", () => {
  it("a screen render for an unrelated change leaves the row alone", async () => {
    const said: string[] = [];
    await render(said, 1);
    expect(rowRenders).toBe(1);
    await render(said, 2);
    await render(said, 3);
    // MUTATION: `onJumpUnavailable` back as a dependency — the row renders on
    // every screen render.
    expect(rowRenders).toBe(1);
  });

  const ROOT = join(__dirname, "..", "..");
  const code = (rel: string) =>
    readFileSync(join(ROOT, rel), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("the bubble is the row, memoised on its props, and takes the hook's quote tap", () => {
    // The row above stands for the bubble: memoised on identity, with no
    // comparator of its own, and handed the hook's handler as it is.
    expect(code("src/ui/MessageBubble/MessageBubble.tsx")).toMatch(
      /export const MessageBubble = React\.memo\(MessageBubbleInner\);/,
    );
    const screen = code("src/features/chats/screens/ChatScreen.tsx");
    expect(screen).toMatch(/onReplyPress=\{scrollToOriginalMessage\}/);
    expect(screen).toMatch(/renderItem=\{renderListItem\}/);
  });
});
