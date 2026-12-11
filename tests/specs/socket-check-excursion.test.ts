/**
 * Back from a photo picker, the socket is asked to prove itself; nothing else of a return runs.
 *
 * The socket's liveness check is cheap and the socket's own: on Android the OS may let a socket
 * go while the picker is up, and a zombie found only by the photo's send costs the send. So
 * `useSyncOnReconnect` checks on every raw `background → active`, a held excursion's included.
 * The return's work (the full sync and the rest) follows the app's standing, which a held
 * excursion never moves: the stack's full sync hears the standing's return
 * (`CompositionRoot`'s `unwireForegroundSync`), here its listener.
 *
 * The REAL hook (react-dom/client with a stub container) and excursion; AppState a switch, the
 * socket a fake.
 *
 * MUTATIONS, each fails a case below:
 *   - the check on the standing's return only (a socket lost during a picker is found out by the
 *     send);
 *   - the full sync on the raw edge (a photo picked syncs every topic).
 */
const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));
jest.mock(
  "@react-native-community/netinfo",
  () => ({
    __esModule: true,
    default: {
      fetch: async () => ({ isConnected: true, isInternetReachable: true }),
      addEventListener: () => () => undefined,
    },
  }),
  { virtual: true },
);
const mockRpc = {
  state: "connected",
  checkLiveness: jest.fn(),
  forceReconnect: jest.fn(),
};
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    rpc: {
      getConnectionState: () => mockRpc.state,
      checkLiveness: mockRpc.checkLiveness,
      forceReconnect: mockRpc.forceReconnect,
    },
    outboxFlusher: { kick: () => undefined },
  }),
}));
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => "bg-1",
  endBackgroundTime: () => undefined,
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as React from "react";
import { useSyncOnReconnect } from "@/shared/hooks/useSyncOnReconnect";
import {
  beginAppExcursion,
  endAppExcursion,
  onAppStanding,
} from "@/infrastructure/lifecycle/appExcursion";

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
function Probe(): null {
  useSyncOnReconnect();
  return null;
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
async function appGoes(next: "active" | "background"): Promise<void> {
  mockAppState.currentState = next;
  for (const fn of [...mockAppState.listeners]) fn(next);
  await flush();
}

let root: { render(el: React.ReactElement): void; unmount(): void };
let fullSyncs = 0;
let offFullSync: () => void;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockAppState.currentState = "active";
  mockRpc.state = "connected";
  mockRpc.checkLiveness.mockClear();
  mockRpc.forceReconnect.mockClear();
  fullSyncs = 0;
  // The stack's foreground full sync, as it is wired: on the standing's return.
  offFullSync = onAppStanding(edge => {
    if (edge === "return") fullSyncs += 1;
  });
  root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(Probe)));
});

afterEach(async () => {
  endAppExcursion("spec");
  await act(async () => root.unmount());
  offFullSync();
  await appGoes("active");
});

it("a picker's return with the socket connected: one liveness check, no full sync", async () => {
  beginAppExcursion("picker");
  await appGoes("background");
  await appGoes("active");
  expect(mockRpc.checkLiveness).toHaveBeenCalledTimes(1);
  expect(mockRpc.checkLiveness).toHaveBeenCalledWith("foreground");
  expect(mockRpc.forceReconnect).not.toHaveBeenCalled();
  expect(fullSyncs).toBe(0);
});

it("a real return: one liveness check and the full sync", async () => {
  await appGoes("background");
  await appGoes("active");
  expect(mockRpc.checkLiveness).toHaveBeenCalledTimes(1);
  expect(fullSyncs).toBe(1);
});
