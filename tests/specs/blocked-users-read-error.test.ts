/**
 * A failed read of the block lists is a fact apart from "not read yet". The three group
 * pickers offer nobody until `useBlockedUsers().read` (fail closed); a read that failed used
 * to leave them on a spinner for ever. Now the hook says the
 * failure (`error`, logged `blocks.read_failed`), offers `retry`, and a retry that reads clears it.
 *
 * Rendered with its effects on react-dom/client and a stub container, as
 * presence-lock-provider.test.ts does: the probe renders `null`, so no host element is made.
 */
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { useBlockedUsers, type UseBlockedUsersReturn } from "@/presentation/hooks/useBlockedUsers";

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

let state: UseBlockedUsersReturn;
function Probe(): null {
  state = useBlockedUsers({ userId: "me", enableRealtime: true });
  return null;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

describe("The block lists that fail to read say so, with a retry", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  const reads = { fail: true, count: 0 };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    reads.fail = true;
    reads.count = 0;
    setLocalFirstInfra({
      blockRepo: {
        listBlockedUsers: async () => {
          reads.count += 1;
          if (reads.fail) throw new Error("disk I/O error");
          return [];
        },
        listWhoBlockedUser: async () => [],
      },
      emitter: { on: () => () => undefined, emit: () => undefined },
    } as never);
    root = createRoot(fakeContainer());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    setLocalFirstInfra(null);
  });

  it("a failed read is an error with a retry, never `read`; the retry that reads clears it", async () => {
    const said = jest.spyOn(logger, "error");
    await act(async () => root.render(React.createElement(Probe)));
    await settle();
    // Fail closed (nobody offered) AND said: not a spinner for ever.
    // MUTATION (error not set, or no retry): the pickers wait on `read` and spin for good.
    expect(state.read).toBe(false);
    expect(state.error?.message).toBe("disk I/O error");
    expect(said.mock.calls.some(c => c[0] === "blocks.read_failed")).toBe(true);

    reads.fail = false;
    await act(async () => state.retry());
    await settle();
    expect(reads.count).toBe(2);
    expect(state.read).toBe(true);
    // MUTATION (error not cleared when a read starts): the picker still shows the failure.
    expect(state.error).toBeNull();
  });
});
