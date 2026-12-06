/**
 * The replaced window's one scroll happens (follow-up of the review).
 *
 * `useChatMessageJump` scrolled a replaced window from an effect that cleared
 * `pending` and armed the scroll timer in the same run, with the timer's
 * cancellation as the effect's cleanup: the re-render that `setPending(null)`
 * caused ran the cleanup and cancelled the scroll. No scroll, no indicator, no
 * seen cursor (`onLanded`), and `isJumpingToMessage` left true. The timer now
 * lives in a ref, cleared only by a newer jump or the unmount.
 *
 * Rendered for real (react-dom/client over a stub container, as
 * presence-lock-provider.test.ts does: the probe renders `null`, so React never
 * creates a host element). The scroll itself is a recording fake.
 *
 * RULE FOR THIS FILE: every assertion traces to a rule stated in the source
 * (useChatMessageJump.ts `scrollTimerRef`, `supersede`), never to inferred
 * behaviour.
 */
import * as React from "react";
import { useChatMessageJump } from "@/features/chats/hooks/useChatMessageJump";
import { FollowHold } from "@/features/chats/followHold";
import type { Message } from "@/db/types";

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
const item = (id: string): Item => ({
  type: "message",
  key: id,
  data: { message_id: id } as unknown as Message,
});

type Hook = ReturnType<typeof useChatMessageJump>;
let hook: Hook;
let root: { render(el: React.ReactElement): void; unmount(): void };
let hold: FollowHold;
const scrolls: { messageId: string; onDone?: (o: "landed" | "failed") => void }[] = [];
let resolveWindow: ((outcome: "shown") => void) | null = null;
const markMentionsAsSeen = jest.fn();

function Probe({ items }: { items: Item[] }): null {
  hook = useChatMessageJump({
    messagesWithSeparators: items,
    showAroundMessage: () =>
      new Promise(resolve => {
        resolveWindow = resolve;
      }),
    scrollToMessage: (messageId, _items, _animated, _anchor, onDone) => {
      scrolls.push({ messageId, onDone });
    },
    holdFollow: () => hold.take(10_000),
    markReactionsAsSeen: () => undefined,
    markMentionsAsSeen,
  });
  return null;
}

const render = (items: Item[]) =>
  act(() => {
    root.render(React.createElement(Probe, { items }));
  });

beforeEach(() => {
  jest.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  scrolls.length = 0;
  resolveWindow = null;
  markMentionsAsSeen.mockReset();
  hold = new FollowHold();
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(() => root.unmount());
  jest.useRealTimers();
});

/** A mention pill for a message the window does not hold: the window is replaced. */
async function remoteJumpTo(id: string, shown: Item[]): Promise<void> {
  await act(() => {
    void hook.handleUnreadMentionPress([{ message_id: id, sent_at: "2026-11-24 10:00:00" }]);
  });
  expect(hook.isJumpingToMessage).toBe(true);
  await act(async () => {
    resolveWindow?.("shown");
    await Promise.resolve();
  });
  // The list remounted on the new window holds the target.
  await render(shown);
}

describe("the replaced window is scrolled to once", () => {
  it("scrolls after the effect cleared `pending`, lands, and ends the jump", async () => {
    await render([item("newest")]);
    await remoteJumpTo("far", [item("far"), item("older")]);
    // Re-renders before the timer fires are what used to cancel it.
    await render([item("far"), item("older"), item("oldest")]);
    expect(scrolls).toHaveLength(0);

    await act(() => {
      jest.advanceTimersByTime(250);
    });
    expect(scrolls.map(s => s.messageId)).toEqual(["far"]);
    expect(hook.isJumpingToMessage).toBe(false);
    expect(markMentionsAsSeen).toHaveBeenCalledTimes(1);
    // The hold was renewed at the scroll and is released by its landing.
    expect(hold.held).toBe(true);
    await act(() => {
      scrolls[0].onDone?.("landed");
      jest.advanceTimersByTime(750);
    });
    expect(hold.held).toBe(false);
  });

  it("a newer jump cancels the older one's waiting scroll", async () => {
    await render([item("newest")]);
    await remoteJumpTo("far", [item("far"), item("near")]);
    // Before the older scroll fires, a jump to a message the list shows.
    await act(() => {
      void hook.handleUnreadMentionPress([{ message_id: "near", sent_at: "2026-11-24 10:01:00" }]);
    });
    await act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(scrolls.map(s => s.messageId)).toEqual(["near"]);
    expect(hook.isJumpingToMessage).toBe(false);
  });

  it("a window that resolves after a newer jump began does not scroll", async () => {
    await render([item("newest"), item("near")]);
    await act(() => {
      void hook.handleUnreadMentionPress([{ message_id: "far", sent_at: "2026-11-24 10:00:00" }]);
    });
    const late = resolveWindow;
    await act(() => {
      void hook.handleUnreadMentionPress([{ message_id: "near", sent_at: "2026-11-24 10:01:00" }]);
    });
    await act(async () => {
      late?.("shown");
      await Promise.resolve();
    });
    await render([item("far"), item("near")]);
    await act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(scrolls.map(s => s.messageId)).toEqual(["near"]);
    expect(hook.isJumpingToMessage).toBe(false);
  });

  it("an unmount leaves no timer of the jump behind", async () => {
    await render([item("newest")]);
    await remoteJumpTo("far", [item("far")]);
    await act(() => root.unmount());
    root = createRoot(fakeContainer());
    hold.dispose();
    jest.advanceTimersByTime(1000);
    expect(scrolls).toHaveLength(0);
  });
});
