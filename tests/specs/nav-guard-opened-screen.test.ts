/**
 * The rapid-tap guard as a screen uses it: which screen pushes, and which screen the last
 * push opened.
 *
 * expo-router queues a push and dispatches it after the next render, so the pushed route is
 * not in the navigation store when `push` returns. The guard learns it when the state
 * commits. The fake navigation here does the same: a push is only recorded, and the spec
 * commits the route afterwards, firing the container's `state` event.
 *
 * Rendered with react-dom/client and no host element, as presence-lock-provider.test.ts
 * (`window` stubbed for the same reason).
 */
import * as React from "react";

type Route = { key: string; name: string; params?: object };

const mockPushed: string[] = [];
const mockNav: { current: Route | undefined; listeners: Set<() => void> } = {
  current: undefined,
  listeners: new Set(),
};
const mockRouter = {
  push: (href: string) => {
    mockPushed.push(href);
  },
  back: () => undefined,
};
const mockNavRef = {
  isReady: () => true,
  getCurrentRoute: () => mockNav.current,
  addListener: (type: string, cb: () => void) => {
    if (type === "state") mockNav.listeners.add(cb);
    return () => mockNav.listeners.delete(cb);
  },
};
jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
  useNavigationContainerRef: () => mockNavRef,
}));
jest.mock("@/infrastructure/logger", () => ({ logger: { info: () => undefined } }));

import { NavigationRouteContext } from "expo-router/react-navigation";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => void | Promise<void>): Promise<void> }).act;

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

/** The guarded router of a screen with this route, or of no screen at all. */
async function routerOf(screen: Route | undefined) {
  let router: ReturnType<typeof useGuardedRouter> | undefined;
  function Probe(): null {
    router = useGuardedRouter();
    return null;
  }
  const root = createRoot(fakeContainer());
  await act(() =>
    root.render(
      screen
        ? React.createElement(
            NavigationRouteContext.Provider,
            { value: screen as never },
            React.createElement(Probe),
          )
        : React.createElement(Probe),
    ),
  );
  roots.push(root);
  return router!;
}

/** The navigation dispatches the queued push: the route is focused, the state event fires. */
function commit(route: Route): void {
  mockNav.current = route;
  for (const cb of mockNav.listeners) cb();
}

const LIST: Route = { key: "list", name: "(tabs)/friends" };
const ADD: Route = { key: "add-1", name: "friend/add" };
const CHAT_A: Route = { key: "chat-a", name: "chat/[id]", params: { id: "A" } };
let roots: { unmount(): void }[] = [];
let now = 1_000_000;

beforeAll(() => {
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
});

afterAll(() => {
  delete (globalThis as { window?: unknown }).window;
});

beforeEach(async () => {
  mockPushed.length = 0;
  mockNav.current = LIST;
  now += 10_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  // The guard's window is module-wide; a back clears it.
  (await routerOf(undefined)).back();
});

afterEach(async () => {
  for (const root of roots) await act(() => root.unmount());
  roots = [];
  jest.restoreAllMocks();
});

it("lets the screen a push just opened push its own choice at once", async () => {
  const list = await routerOf(LIST);
  list.push("/friend/add");
  commit(ADD);
  now += 600;
  const add = await routerOf(ADD);
  add.push("/friend/qr");
  // MUTATION: the opened route read at push time only — expo-router has not dispatched yet,
  // the tap on "QR code" 600 ms after Add Friend opened is dropped as a stray list tap.
  expect(mockPushed).toEqual(["/friend/add", "/friend/qr"]);
});

it("lets the opened screen through once: a second choice right after is dropped", async () => {
  const list = await routerOf(LIST);
  list.push("/friend/add");
  commit(ADD);
  now += 300;
  const add = await routerOf(ADD);
  add.push("/friend/qr");
  now += 100;
  add.push("/friend/search");
  // MUTATION: the opened screen let through for the whole window — a double tap on Add
  //   Friend's two choices stacks two screens.
  expect(mockPushed).toEqual(["/friend/add", "/friend/qr"]);
});

it("still drops a second tap on the list while the first screen goes in", async () => {
  const list = await routerOf(LIST);
  list.push("/chat/A");
  commit(CHAT_A);
  now += 300;
  list.push("/chat/B");
  expect(mockPushed).toEqual(["/chat/A"]);
});

it("keeps the rule for a push from no screen", async () => {
  const list = await routerOf(LIST);
  list.push("/friend/add");
  commit(ADD);
  now += 300;
  const outside = await routerOf(undefined);
  outside.push("/friend/qr");
  expect(mockPushed).toEqual(["/friend/add"]);
});

it("lets a sibling through once the window has passed", async () => {
  const list = await routerOf(LIST);
  list.push("/chat/A");
  commit(CHAT_A);
  now += 900;
  list.push("/chat/B");
  expect(mockPushed).toEqual(["/chat/A", "/chat/B"]);
});
