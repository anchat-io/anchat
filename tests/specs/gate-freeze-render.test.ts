/**
 * F2b: the session gate keeps the app's tree mounted under a wait.
 *
 * The gate (`AuthProvider`) returned its cover INSTEAD of its children on every surface
 * but `app`, so each wait unmounted the expo-router Stack, and a replace to (tabs) issued
 * under the cover rebuilt the root layout and every provider under it. It now draws the
 * tree through `AuthGateTree`: one `<Freeze>` slot on every surface but a teardown,
 * `app` included, the cover beside it. Rendered here as it is (react-dom/client with a
 * container no host element is ever created in, as presence-lock-provider.test.ts does;
 * the components below render only `null`), with the real react-freeze:
 *
 *   1. a first mount under a wait renders nothing of the tree, and the cover;
 *   2. `app → loading → app` keeps the child mounted once, with its state;
 *   3. a state change made while frozen (a replace's new route) is not rendered until
 *      `app`, and is rendered then, on the same mount;
 *   4. a teardown unmounts the tree; the next `app` mounts it again;
 *   5. a sign-in from a signed-out tree keeps it; a wait for ANOTHER account than the one
 *      the tree was shown for unmounts it.
 */
import * as React from "react";

import { AuthGateTree } from "@/providers/AuthGateTree";
import type { AuthGateSurface } from "@/providers/authGateSurface";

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

/** What the tree's child did: its mounts, unmounts, and each route it rendered. */
const child = { mounts: 0, unmounts: 0, rendered: [] as string[] };
const cover = { mounts: 0, unmounts: 0 };
let setRoute: (route: string) => void = () => {
  throw new Error("the child never rendered");
};

/** Stands for the Stack: it holds its route as state, as the navigator holds its own. */
function Child(): null {
  const [route, set] = React.useState("login");
  setRoute = set;
  child.rendered.push(route);
  React.useEffect(() => {
    child.mounts += 1;
    return () => {
      child.unmounts += 1;
    };
  }, []);
  return null;
}

function Cover(): null {
  React.useEffect(() => {
    cover.mounts += 1;
    return () => {
      cover.unmounts += 1;
    };
  }, []);
  return null;
}

let root: { render(el: React.ReactElement): void; unmount(): void };

async function show(kind: AuthGateSurface["kind"], userId?: string): Promise<void> {
  await act(async () => {
    root.render(
      React.createElement(
        AuthGateTree,
        { kind, userId, cover: kind === "app" ? null : React.createElement(Cover) },
        React.createElement(Child),
      ),
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  child.mounts = 0;
  child.unmounts = 0;
  child.rendered = [];
  cover.mounts = 0;
  cover.unmounts = 0;
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("the gate keeps the tree under a wait", () => {
  it("renders nothing of a tree never shown while it waits, and the cover", async () => {
    await show("loading");
    expect(child.rendered).toEqual([]);
    expect(child.mounts).toBe(0);
    expect(cover.mounts).toBe(1);

    await show("app");
    expect(child.mounts).toBe(1);
    expect(cover.unmounts).toBe(1);
  });

  it("keeps the child mounted once through app → loading → app", async () => {
    await show("app");
    await show("loading");
    expect(cover.mounts).toBe(1);
    await show("app");
    await show("arriving");
    await show("infra_failed");
    await show("database_refused");
    await show("app");
    expect(child.mounts).toBe(1);
    expect(child.unmounts).toBe(0);
  });

  it("renders a route set while frozen only at app, on the same mount", async () => {
    await show("app");
    await show("loading");
    const before = child.rendered.length;
    await act(() => setRoute("(tabs)"));
    expect(child.rendered.length).toBe(before);

    await show("app");
    expect(child.rendered[child.rendered.length - 1]).toBe("(tabs)");
    expect(child.mounts).toBe(1);
    expect(child.unmounts).toBe(0);
  });
});

describe("a teardown or another account unmounts it", () => {
  it.each(["logging_out", "silent_teardown"] as const)("%s unmounts the tree", async kind => {
    await show("app", "u1");
    await show(kind, "u1");
    expect(child.unmounts).toBe(1);
    expect(cover.mounts).toBe(1);

    await show("app");
    expect(child.mounts).toBe(2);
    expect(child.rendered[child.rendered.length - 1]).toBe("login");
  });

  it("keeps the signed-out tree a sign-in completes from", async () => {
    await show("app");
    await show("arriving", "u-b");
    await show("loading", "u-b");
    await show("app", "u-b");
    expect(child.mounts).toBe(1);
    expect(child.unmounts).toBe(0);
  });

  it("keeps the tree through a wait of the same account", async () => {
    await show("app", "u-a");
    await show("loading", "u-a");
    await show("app", "u-a");
    expect(child.mounts).toBe(1);
  });

  it("unmounts the tree shown for A when B's stack is waited for", async () => {
    await show("app", "u-a");
    await show("loading", "u-b");
    expect(child.unmounts).toBe(1);
    expect(cover.mounts).toBe(1);

    // The tree is gone; the rest of B's wait freezes an empty slot, and B's app mounts fresh.
    await show("loading", "u-b");
    expect(child.mounts).toBe(1);
    expect(cover.mounts).toBe(1);
    await show("app", "u-b");
    expect(child.mounts).toBe(2);
  });
});
