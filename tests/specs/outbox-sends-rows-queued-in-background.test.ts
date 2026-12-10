/**
 * A row queued AFTER the app left the screen is sent in background time, not
 * left for the next foreground.
 *
 * The drain at leaving (OutboxLifecycleGuard) took what was due then and gave
 * the time back. A row queued a moment later — a join request's answer arriving
 * after Home, and the profile grants it owes the group's admins — got no time:
 * React Native stops JS timers on Android once the app is behind, and iOS
 * suspends it, so the row waited for the app to be opened again.
 *
 * The real flusher and the real guard run here; the platform is the app state
 * and the background time. Node's timers never stop, so what is asserted is the
 * contract the platform needs: the row is sent while background time is held,
 * and when the OS gives none, no drain is started for it and the foreground
 * kicks the flusher as before.
 */
const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
  set(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = {
  /** Background time open now, by id. */
  held: new Set<string>(),
  begins: 0,
  /** Whether the OS gives time to the next ask; false: none left (`E_BG_DENIED`). */
  grants: true,
};

jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    mockBackground.begins += 1;
    if (!mockBackground.grants) throw new Error("E_BG_DENIED");
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => void mockBackground.held.delete(id),
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));

import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Until `done()` holds, or fail after `ms`. A drain polls every 100ms. */
async function until(done: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await sleep(10);
  }
}

/** The app goes to the background and its drain at leaving ends. */
async function goBehind(): Promise<void> {
  mockAppState.set("background");
  await until(() => mockBackground.begins === 1 && mockBackground.held.size === 0);
}

interface Sent {
  outboxId: string;
  appState: string;
  backgroundTime: boolean;
}

/** A flusher over an outbox whose rows leave it once sent, and a guard on it. */
async function setUp() {
  const rows: OutboxRow[] = [];
  const sent: Sent[] = [];
  const outbox = makeOutbox(rows);
  const listeners = new Map<string, Set<() => void>>();
  const { deps } = makeDeps(outbox, async (_op, payload) => {
    sent.push({
      outboxId: String(payload.id),
      appState: mockAppState.currentState,
      backgroundTime: mockBackground.held.size > 0,
    });
    return {};
  });
  const settle = (id: unknown) => {
    const at = rows.findIndex(r => r.outbox_id === id);
    if (at >= 0) rows.splice(at, 1);
    return Promise.resolve();
  };
  const liveness: string[] = [];
  const flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox: {
        ...outbox,
        peekDue: async () => [...rows],
        markSynced: (id: unknown) => settle(id),
        countDueOrInflight: async () => rows.length,
        countUnsettled: async () => rows.length,
      },
      rpc: { ...deps.rpc, checkLiveness: (hint: string) => void liveness.push(hint) },
      emitter: {
        ...deps.emitter,
        on: (topic: string, fn: () => void) => {
          const set = listeners.get(topic) ?? new Set();
          set.add(fn);
          listeners.set(topic, set);
          return () => set.delete(fn);
        },
      },
    } as never,
    { kickDebounceMs: 1 },
  );
  const guard = new OutboxLifecycleGuard(flusher, { backgroundTimeoutMs: 2000 });
  await flusher.start();
  guard.start();
  /** Queue a row the way a repository does: the row, then `outbox_changed`. */
  const enqueue = (outboxId: string) => {
    rows.push(
      makeRow({
        outbox_id: outboxId,
        idempotency_key: outboxId,
        conversation_id: null,
        payload: JSON.stringify({ id: outboxId }),
      }),
    );
    for (const fn of listeners.get("outbox_changed") ?? []) fn();
  };
  return { flusher, guard, enqueue, sent, rows, liveness };
}

let stopAll: (() => Promise<void>) | null = null;

beforeEach(() => {
  mockAppState.currentState = "active";
  mockAppState.listeners.clear();
  mockBackground.held.clear();
  mockBackground.begins = 0;
  mockBackground.grants = true;
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await stopAll?.();
  stopAll = null;
});

async function started() {
  const s = await setUp();
  stopAll = async () => {
    s.guard.stop();
    await s.flusher.stop();
  };
  return s;
}

describe("a row queued after the app went to the background", () => {
  it("is sent in background time of its own, without a foreground", async () => {
    const { enqueue, sent, rows, liveness } = await started();

    // Home: the drain at leaving finds nothing due and gives its time back.
    await goBehind();

    // The answer arrives behind, and the grants it owes are queued.
    enqueue("grant-1");
    enqueue("grant-2");
    await until(() => sent.length === 2 && mockBackground.held.size === 0);

    // MUTATION: no drain for a row queued behind — the rows are sent (if at all)
    // with no background time held, which on a phone means not until the app
    // is opened again.
    expect(sent.map(s => s.outboxId).sort()).toEqual(["grant-1", "grant-2"]);
    for (const s of sent) {
      expect(s.appState).toBe("background");
      expect(s.backgroundTime).toBe(true);
    }
    expect(rows).toHaveLength(0);
    // The socket is asked to prove itself before a drain spends its time on it.
    expect(liveness[0]).toBe("background_send");
    // Sent, then stopped: the time is given back, and nothing asks again
    // without a write queued — no drain runs on its own in the background.
    expect(mockBackground.held.size).toBe(0);
    const begins = mockBackground.begins;
    await sleep(300);
    expect(mockBackground.begins).toBe(begins);
    expect(mockBackground.held.size).toBe(0);
  });

  it("waits for the foreground when the OS has no background time left", async () => {
    const { flusher, enqueue, liveness } = await started();
    const drains = jest.spyOn(flusher, "drainDue");
    const kicks = jest.spyOn(flusher, "kick");

    await goBehind();
    expect(drains).toHaveBeenCalledTimes(1);

    // No time left to ask for: no drain is started, nothing is held.
    mockBackground.grants = false;
    enqueue("grant-1");
    await sleep(300);
    expect(mockBackground.begins).toBe(2);
    expect(drains).toHaveBeenCalledTimes(1);
    expect(mockBackground.held.size).toBe(0);
    expect(liveness).toEqual([]);

    // The foreground sends it, as it always did.
    kicks.mockClear();
    mockAppState.set("active");
    expect(kicks).toHaveBeenCalledTimes(1);
  });

  it("asks for no background time for a row queued in the foreground", async () => {
    const { enqueue, sent } = await started();
    enqueue("message-1");
    await sleep(50);
    expect(sent.map(s => s.outboxId)).toEqual(["message-1"]);
    expect(mockBackground.begins).toBe(0);
  });
});
