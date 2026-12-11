/**
 * `usePlayerStatus`: a player's status is read after its listener is attached, so a player that
 * became ready between its creation and the screen listening to it is still seen loaded; and
 * the status answered is always the player's own, never a previous player's.
 */

import * as React from "react";

import {
  PLAYER_STATUS_EVENT,
  usePlayerStatus,
  type PlayerStatusSource,
} from "@/presentation/hooks/usePlayerStatus";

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

interface Status {
  id: string;
  isLoaded: boolean;
}

/** A player as the native one behaves: its state now, and an event at each transition. */
class FakePlayer implements PlayerStatusSource<Status> {
  private loaded = false;
  readonly listeners = new Set<(s: Status) => void>();
  reads = 0;
  readsAtSubscribe: number[] = [];
  constructor(readonly id: string) {}
  get currentStatus(): Status {
    this.reads += 1;
    return { id: this.id, isLoaded: this.loaded };
  }
  addListener(_event: typeof PLAYER_STATUS_EVENT, listener: (s: Status) => void) {
    this.readsAtSubscribe.push(this.reads);
    this.listeners.add(listener);
    return { remove: () => void this.listeners.delete(listener) };
  }
  /** Ready now: emitted to whoever listens at this moment. How many heard it. */
  becomeReady(): number {
    this.loaded = true;
    const status = { id: this.id, isLoaded: true };
    for (const l of this.listeners) l(status);
    return this.listeners.size;
  }
}

let root: { render(el: React.ReactElement): void; unmount(): void };
const renders: Array<{ asked: string; status: Status | null }> = [];
let heardAtReady: number | null = null;

/** The device's window: the player becomes ready after the render, before the hook's effect. */
function Probe(props: { player: FakePlayer; readyInLayout: boolean }): null {
  const { status } = usePlayerStatus<Status>(props.player);
  renders.push({ asked: props.player.id, status });
  React.useLayoutEffect(() => {
    if (props.readyInLayout) heardAtReady = props.player.becomeReady();
  }, [props.player, props.readyInLayout]);
  return null;
}

const show = (player: FakePlayer, readyInLayout = true) =>
  act(async () => root.render(React.createElement(Probe, { player, readyInLayout })));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  renders.length = 0;
  heardAtReady = null;
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("usePlayerStatus", () => {
  it("a player that became ready before the listener was attached is seen loaded", async () => {
    const player = new FakePlayer("a");
    await show(player);
    // Not vacuous: nobody listened when the player became ready.
    expect(heardAtReady).toBe(0);
    // MUTATION: the read after subscribing dropped — the status stays null; read while
    // rendering (expo's shape) — it stays not loaded.
    expect(renders.at(-1)!.status).toEqual({ id: "a", isLoaded: true });
  });

  it("a replaced player: never the previous player's status, and the previous one is let go", async () => {
    const a = new FakePlayer("a");
    await show(a, false);
    const b = new FakePlayer("b");
    await show(b);
    // MUTATION: answered without the player test — a render that asked for b shows a's status.
    for (const r of renders.filter(x => x.asked === "b")) {
      expect(r.status === null || r.status.id === "b").toBe(true);
    }
    expect(renders.at(-1)!.status).toEqual({ id: "b", isLoaded: true });
    expect(a.listeners.size).toBe(0);
  });

  it("listens first, reads second, and hears what comes after", async () => {
    const player = new FakePlayer("a");
    await show(player, false);
    // MUTATION: the read made before addListener — a read is counted at the subscription.
    expect(player.readsAtSubscribe).toEqual([0]);
    expect(player.reads).toBe(1);
    expect(renders.at(-1)!.status).toEqual({ id: "a", isLoaded: false });
    await act(async () => void player.becomeReady());
    expect(renders.at(-1)!.status).toEqual({ id: "a", isLoaded: true });
  });
});
