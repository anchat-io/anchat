/**
 * The in-house Portal (`@/ui/Portal`) that replaced `@gorhom/portal`.
 *
 * What the app relied on: a portal's children render at the provider's host, a
 * LATER SIBLING of the provider's own children (why LockAwarePortal exists), in
 * the order the portals mounted; a change of children replaces them in place; an
 * unmount removes them; a portal outside the provider is an error.
 *
 * Rendered with react-dom/client into a stub container (as
 * presence-lock-provider.test.ts does): every component here renders only `null`
 * or fragments, so React never creates a host element. The probes record each
 * render in a log, which is how the test sees what the host holds and in what
 * order.
 */
import * as React from "react";
// The Portal itself is under test, not a use of it.
// eslint-disable-next-line no-restricted-imports
import { Portal, PortalProvider } from "@/ui/Portal";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(
    container: unknown,
    options?: { onUncaughtError?(error: unknown): void },
  ): { render(el: React.ReactElement): void; unmount(): void };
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

const h = React.createElement;
let log: string[];
const Where = React.createContext("outside");

/** What the host holds mounted now (a render log cannot see an element React reuses). */
const mounted = new Set<string>();

function Probe({ label }: { label: string }): null {
  log.push(`${label}@${React.useContext(Where)}`);
  React.useEffect(() => {
    mounted.add(label);
    return () => {
      mounted.delete(label);
    };
  }, [label]);
  return null;
}

let root: { render(el: React.ReactElement): void; unmount(): void };

async function render(el: React.ReactElement): Promise<void> {
  log = [];
  await act(async () => {
    root.render(el);
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mounted.clear();
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  delete (globalThis as { window?: unknown }).window;
});

/** The app's shape: the provider inside a context, a portal deep inside another. */
function tree(portals: Array<{ key: string; label: string }>): React.ReactElement {
  return h(
    Where.Provider,
    { value: "above-provider" },
    h(
      PortalProvider,
      null,
      h(Probe, { label: "tree" }),
      h(
        Where.Provider,
        { value: "between" },
        ...portals.map(({ key, label }) => h(Portal, { key }, h(Probe, { label }))),
      ),
    ),
  );
}

describe("@/ui/Portal", () => {
  it("renders a portal's children at the host, after the provider's own children, under the provider's contexts", async () => {
    await render(tree([{ key: "a", label: "menu" }]));
    // The tree renders first; the portal's content renders at the host, which sees the
    // context above the provider, not the one between the provider and the Portal.
    expect(log).toEqual(["tree@above-provider", "menu@above-provider"]);
  });

  it("keeps mount order, replaces changed children in place and removes an unmounted portal", async () => {
    await render(
      tree([
        { key: "a", label: "first" },
        { key: "b", label: "second" },
      ]),
    );
    expect(log.filter(l => l !== "tree@above-provider")).toEqual([
      "first@above-provider",
      "second@above-provider",
    ]);

    // The first portal's children change and a third mounts: the first stays first.
    await render(
      tree([
        { key: "a", label: "first-changed" },
        { key: "b", label: "second" },
        { key: "c", label: "third" },
      ]),
    );
    expect(log.filter(l => l !== "tree@above-provider")).toEqual([
      "first-changed@above-provider",
      "second@above-provider",
      "third@above-provider",
    ]);

    // MUTATION: an unmount that does not remove its entry leaves "second" rendered.
    await render(
      tree([
        { key: "a", label: "first-changed" },
        { key: "c", label: "third" },
      ]),
    );
    expect([...mounted].sort()).toEqual(["first-changed", "third", "tree"]);
  });

  it("refuses a Portal outside the provider", async () => {
    // React 19 hands a render error to the root's handler, and act() may rethrow it:
    // either way is the refusal.
    let caught: unknown;
    const orphanRoot = createRoot(fakeContainer(), {
      onUncaughtError: e => {
        caught = e;
      },
    });
    try {
      await act(async () => {
        orphanRoot.render(h(Portal, null, h(Probe, { label: "orphan" })));
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("Portal rendered outside PortalProvider");
    await act(async () => orphanRoot.unmount());
  });
});
