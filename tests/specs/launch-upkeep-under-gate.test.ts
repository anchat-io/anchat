/**
 * The launch's upkeep that reads the phone store runs only once it opened.
 *
 * The retries of an unfinished wipe (`usePendingPurgeRetry`: the purge, erase and self-revoke
 * ledgers) and of a duress Vanish (`usePendingVanishRetry`) were mounted in the root layout, above
 * every provider: over a store that cannot be opened they read it at launch, at every foreground
 * and at every network return, each read opening the store again. They run in `LaunchUpkeep`, at
 * the top of the account's providers, under the phone store's gate, and only once the store is
 * open: the account's tree mounts while the store is still opening. The sweep of decrypted media
 * reads files only and stays above the gate.
 *
 *   1. rendered under the real gate: not run while the verdict is refused, waiting or opening (the
 *      upkeep itself mounted then); run once it is open, in the same mount;
 *   2. where they are mounted: at the top of `AccountProviders`, under `PhoneStoreGate`, never in
 *      the root layout; the media sweep stays in the layout.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as ReactTypes from "react";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const mockRan: string[] = [];
const mockOpen: { answer: Error | null; pending: boolean; release: (() => void) | null } = {
  answer: null,
  pending: false,
  release: null,
};

jest.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  View: () => null,
}));
jest.mock("@/ui/theme", () => ({
  useTheme: () => ({ theme: { colors: { background: "#000" } } }),
}));
jest.mock("@/providers/PhoneStoreRefusedScreen", () => ({
  PhoneStoreRefusedScreen: () => null,
  PhoneStoreFailedScreen: () => null,
}));
jest.mock("@/shared/splashHold", () => ({ hideSplashScreen: async () => undefined }));
jest.mock("@/providers/navigateAfterTeardown", () => ({ holdGateLanding: () => undefined }));
jest.mock("@/providers/accountSweeps", () => ({ accountSweepsOnce: async () => undefined }));
jest.mock("@/features/settings/hooks/usePendingPurgeRetry", () => ({
  usePendingPurgeRetry: () => void mockRan.push("purge"),
}));
jest.mock("@/features/auth/appLock/usePendingVanishRetry", () => ({
  usePendingVanishRetry: () => void mockRan.push("vanish"),
}));
jest.mock("@/infrastructure/phoneStore/phoneStorage", () => ({
  __esModule: true,
  default: {
    ready: () =>
      mockOpen.pending
        ? new Promise<void>(r => (mockOpen.release = r))
        : mockOpen.answer
          ? Promise.reject(mockOpen.answer)
          : Promise.resolve(),
  },
}));

type Root = { render(el: ReactTypes.ReactElement): void; unmount(): void };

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

/** A launch: the gate over the upkeep, on a fresh module registry (the verdict is per process). */
async function launch(): Promise<{
  unmount: () => Promise<void>;
  settle: () => Promise<void>;
  mounts: { upkeep: number };
}> {
  let React!: typeof ReactTypes;
  let root!: Root;
  let gate!: typeof import("@/providers/PhoneStoreGate");
  let upkeep!: typeof import("@/providers/LaunchUpkeep");
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    React = require("react");
    root = (require("react-dom/client") as { createRoot(c: unknown): Root }).createRoot(
      fakeContainer(),
    );
    gate = require("@/providers/PhoneStoreGate");
    upkeep = require("@/providers/LaunchUpkeep");
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;
  const mounts = { upkeep: 0 };
  function Mounted(): null {
    React.useEffect(() => {
      mounts.upkeep += 1;
    }, []);
    return null;
  }
  await act(async () => {
    root.render(
      React.createElement(
        gate.PhoneStoreGate,
        null,
        React.createElement(Mounted),
        React.createElement(upkeep.LaunchUpkeep),
      ),
    );
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(async () => new Promise(r => setImmediate(r)));
  };
  await settle();
  return { unmount: () => act(async () => root.unmount()), settle, mounts };
}

beforeEach(() => {
  // The verdict of a store that waits opens again on a timer: fake, so none outlives the spec.
  jest.useFakeTimers({ doNotFake: ["setImmediate"] });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockRan.length = 0;
  mockOpen.answer = null;
  mockOpen.pending = false;
  mockOpen.release = null;
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("1. under the gate", () => {
  it.each([
    ["refused", Object.assign(new Error("lost"), { code: "phone_store.key_lost" })],
    [
      "waiting",
      Object.assign(new Error("User interaction is not allowed."), {
        code: "errSecInteractionNotAllowed",
      }),
    ],
  ])("a store %s: neither retry runs", async (_name, answer) => {
    mockOpen.answer = answer;
    const l = await launch();
    // MUTATION: the upkeep back above the gate — the ledgers read over a store that cannot open.
    expect(mockRan).toEqual([]);
    await l.unmount();
  });

  it("a store still opening: the upkeep is mounted, neither retry runs; at the open both run", async () => {
    mockOpen.pending = true;
    const l = await launch();
    expect(l.mounts.upkeep).toBe(1);
    // MUTATION: run while the store is opening — the ledgers read over a store that may not open.
    expect(mockRan).toEqual([]);
    mockOpen.release!();
    await l.settle();
    expect(mockRan).toEqual(expect.arrayContaining(["purge", "vanish"]));
    // The same mount: nothing above the upkeep was mounted again.
    expect(l.mounts.upkeep).toBe(1);
    await l.unmount();
  });

  it("an open store: both run", async () => {
    const l = await launch();
    expect(mockRan).toEqual(expect.arrayContaining(["purge", "vanish"]));
    await l.unmount();
  });
});

describe("2. where they are mounted", () => {
  it("at the top of the account's providers, which the layout mounts under the gate", () => {
    const providers = read("src/providers/AppProviders.tsx");
    const account = providers.slice(providers.indexOf("export function AccountProviders("));
    expect(account).toMatch(/return \(\s*<>\s*<LaunchUpkeep \/>\s*<BiometricAuthProvider>/);
    const shell = providers.slice(
      providers.indexOf("export function AppShell("),
      providers.indexOf("export function AccountProviders("),
    );
    // MUTATION: a store reader in the shell — it mounts over a store that cannot be opened.
    expect(shell).not.toMatch(/LaunchUpkeep|WalletProvider|BiometricAuthProvider|AuthProvider/);
    const layout = read("src/app/_layout.tsx");
    expect(layout).toMatch(/<AppShell>[\s\S]*<PhoneStoreGate>\s*<AccountProviders>/);
    expect(layout).toMatch(/<\/AccountProviders>\s*<\/PhoneStoreGate>\s*<\/AppShell>/);
  });

  it("not in the root layout; the media sweep, files only, stays there", () => {
    const layout = read("src/app/_layout.tsx");
    expect(layout).not.toMatch(/usePendingPurgeRetry|usePendingVanishRetry/);
    expect(layout).toMatch(/\n {2}usePlainMediaSweep\(\);/);
  });
});
