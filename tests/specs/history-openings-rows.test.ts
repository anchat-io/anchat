/**
 * Attachment rows hear the history's opening from the list that owns them
 * (`historyOpenings.ts`): ONE listener on the emitter for the whole list, however many rows,
 * where every picture, grid and memo used to put a listener of its own on every opening.
 *
 * MUTATION caught: a row listening to the emitter itself under a list (a listener per row), or
 * a row not told at an opening (a lock-held load never tried again).
 *
 * The REAL hooks, rendered with their effects by react-dom/client into a stub container (the
 * components render only `null` and a context provider, as `presence-lock-provider.test.ts`
 * explains); the infra is the REAL singleton holding an emitter that counts its listeners. The
 * last section reads the rows' sources.
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);

import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { HISTORY_UNLOCKED_TOPIC } from "@/presentation/hooks/historyLocked";
import {
  HistoryOpeningsContext,
  useHistoryOpeningsOfList,
  useOnHistoryOpened,
} from "@/presentation/hooks/historyOpenings";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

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

const listeners = new Map<string, Set<() => void>>();
const emitter = {
  on(topic: string, fn: () => void) {
    const set = listeners.get(topic) ?? new Set();
    set.add(fn);
    listeners.set(topic, set);
    return () => set.delete(fn);
  },
  emit(topic: string) {
    for (const fn of [...(listeners.get(topic) ?? [])]) fn();
  },
};
const openingListeners = () => listeners.get(HISTORY_UNLOCKED_TOPIC)?.size ?? 0;

let heard: number[];

function Row({ n }: { n: number }): null {
  useOnHistoryOpened(() => heard.push(n));
  return null;
}

function List({ rows }: { rows: number }): React.ReactElement {
  const openings = useHistoryOpeningsOfList();
  return React.createElement(
    HistoryOpeningsContext.Provider,
    { value: openings },
    ...Array.from({ length: rows }, (_, n) => React.createElement(Row, { key: n, n })),
  );
}

let root: { render(el: React.ReactElement): void; unmount(): void };

beforeAll(() => {
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  heard = [];
  listeners.clear();
  setLocalFirstInfra({ emitter } as never);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  setLocalFirstInfra(null);
});

describe("the list hears the opening once, and tells its rows", () => {
  it("forty rows, one listener; each row told at an opening", async () => {
    await act(async () => root.render(React.createElement(List, { rows: 40 })));
    // MUTATION: a listener per row — forty on every opening.
    expect(openingListeners()).toBe(1);
    await act(async () => emitter.emit(HISTORY_UNLOCKED_TOPIC));
    expect(heard).toHaveLength(40);
    expect(new Set(heard).size).toBe(40);
  });

  it("a row gone from the list is told nothing more", async () => {
    await act(async () => root.render(React.createElement(List, { rows: 3 })));
    await act(async () => root.render(React.createElement(List, { rows: 1 })));
    await act(async () => emitter.emit(HISTORY_UNLOCKED_TOPIC));
    expect(heard).toEqual([0]);
  });

  it("a row with no list above it listens on its own", async () => {
    await act(async () => root.render(React.createElement(Row, { n: 7 })));
    expect(openingListeners()).toBe(1);
    await act(async () => emitter.emit(HISTORY_UNLOCKED_TOPIC));
    expect(heard).toEqual([7]);
  });
});

describe("the rows take the opening from their list (sources)", () => {
  const src = (p: string) => readFileSync(join(__dirname, "../../src", p), "utf8");

  it("no attachment row subscribes to the opening itself", () => {
    for (const row of [
      "ui/AttachmentBubble/AttachmentBubble.tsx",
      "ui/AttachmentGrid/AttachmentGrid.tsx",
      "features/chats/hooks/useMemoAudioPlayer.ts",
    ]) {
      const text = src(row);
      expect(text).not.toMatch(/HISTORY_UNLOCKED_TOPIC/);
      expect(text).toMatch(/useOnHistoryOpened\(/);
    }
  });

  it("the chat's list provides it around its rows", () => {
    const screen = src("features/chats/screens/ChatScreen.tsx");
    expect(screen).toMatch(/const historyOpenings = useHistoryOpeningsOfList\(\);/);
    expect(screen).toMatch(
      /<HistoryOpeningsContext\.Provider value=\{historyOpenings\}>\s*\{renderMessageContent\(\)\}/,
    );
  });
});
