/**
 * A phone store that cannot be opened is said by its screen, the root stays mounted, and a healthy
 * launch loses no time to the gate.
 *
 * The wallet SDK's provider runs its storage probe at mount and throws the probe's failure in
 * render; with the store refused every read failed, so the whole React root unmounted and the
 * refusal's screen never drew. The phone store's gate (`PhoneStoreGate`) mounts the account's tree
 * while the store opens, as with no gate, and what reads the store at launch starts at the open:
 * the wallet's storage answers only then (`afterPhoneStoreOpen`), so its probe never gets the
 * open's failure. A failure that reaches React anyway is caught by the gate's boundary.
 *
 * Rendered here as it is (react-dom/client over a container no host element is created in, as
 * gate-freeze-render.test.ts does), each case a fresh "launch": the REAL gate, the REAL verdict,
 * the REAL engine (`createPhoneStore`) over a platform in memory, the REAL SDK `WalletProvider`
 * with the REAL `walletStorage`, inside an error boundary, around a marker that stands for the
 * app's tree. The screens themselves (React Native views) are replaced by stand-ins that record
 * what the gate hands them; their words are store-refused-surface.test.ts's.
 *
 *   1. mounted while the store opens: the marker in the first commit, no background, no store read;
 *      the open re-renders the gate alone (one mount), and the wallet's probe runs then;
 *   2. each restore code and the two build codes, met after the first commit: the tree taken down,
 *      the screen with its code, nothing caught, no unhandled rejection, the wallet's storage
 *      never read, the splash taken down;
 *   3. the control: without the gate the boundary catches the store's refusal (the bug); a
 *      provider that reads the store with no wait is caught by the gate's boundary instead;
 *   4. the boundary throws on every other error, and on a store error once the store is open;
 *   5. Continue: the delete ran once, the account sweeps once (not again at the session gate's
 *      first open), the landing recorded, the marker mounted;
 *   6. no Continue: nothing deleted, the verdict not opened again, the screen as it was;
 *   7. a store that waits for the unlock: the background, nothing thrown; the next open after the
 *      foreground mounts the marker again;
 *   8. a store that waits for anything else: the background while it is opened again, then the
 *      failure screen with its code, nothing to press; the tree once it opens;
 *   9. a store open before the first render: the marker in the first commit, no background.
 */
import type * as ReactTypes from "react";

import type { PhoneStoreConnection } from "@/infrastructure/phoneStore/phoneStoreEngine";

/** The platform's state for the launch: what the key read does, and what was deleted. */
const mockPhone = {
  /** null: the key reads; an error: the key read throws it. */
  keyFails: null as Error | null,
  /** While set, the key read waits for it (a cold key read under way). */
  keyHold: null as Promise<void> | null,
  destroyed: 0,
  opens: 0,
  rows: new Map<string, string>(),
};

/** What the screen's stand-in was handed, each render. */
const mockScreen: Array<{ code: string; reset: () => Promise<unknown> }> = [];
/** What the failure screen's stand-in was handed, each render. */
const mockFailed: Array<Record<string, unknown>> = [];
/** Why the splash was taken down, each time it was asked. */
const mockSplash: string[] = [];
/** The background's renders. */
const mockBackground = { renders: 0 };
/** The app-state listeners the foreground wait registered. */
const mockForeground: Array<(state: string) => void> = [];
/** The account sweeps that ran, by name. */
const mockSweeps: string[] = [];
const mockLanding = jest.fn();

jest.mock("react-native", () => ({
  Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios ?? o.default },
  AppState: {
    currentState: "active",
    addEventListener: (_type: string, handler: (state: string) => void) => {
      mockForeground.push(handler);
      return { remove: () => void mockForeground.splice(mockForeground.indexOf(handler), 1) };
    },
  },
  View: () => {
    mockBackground.renders += 1;
    return null;
  },
  StyleSheet: { create: (s: unknown) => s },
}));
jest.mock("@/ui/theme", () => ({
  useTheme: () => ({ theme: { colors: { background: "#000000" } } }),
}));
jest.mock("@/providers/PhoneStoreRefusedScreen", () => ({
  PhoneStoreRefusedScreen: (props: { code: string; reset: () => Promise<unknown> }) => {
    mockScreen.push(props);
    return null;
  },
  PhoneStoreFailedScreen: (props: Record<string, unknown>) => {
    mockFailed.push(props);
    return null;
  },
}));
jest.mock("@/shared/splashHold", () => ({
  hideSplashScreen: async (reason: string) => void mockSplash.push(reason),
}));
jest.mock("@/providers/navigateAfterTeardown", () => ({
  holdGateLanding: (href: string) => mockLanding(href),
}));
jest.mock("@/features/settings/services/eraseAccountFiles", () => ({
  readAccountIdsOnDevice: async () => ({ userIds: [], rootIds: [] }),
  readAccountsOnDevice: async () => ({ solAddresses: [] }),
  sweepFilesOfUnknownAccounts: async () => void mockSweeps.push("files"),
  sweepPickerAvatarsOfUnknownAccounts: async () => void mockSweeps.push("avatars"),
}));
jest.mock("@/features/settings/services/walletArtifacts", () => ({
  sweepOrphanSeeds: async () => void mockSweeps.push("seeds"),
}));
jest.mock("@/data/crypto/keys/KeyStore", () => ({
  keyStore: { sweepKeysForUnknownAccounts: async () => void mockSweeps.push("keys") },
}));
jest.mock("@/infrastructure/auth/deviceSessionKey", () => ({
  sweepDeviceKeysOfUnknownAccounts: async () => void mockSweeps.push("device_keys"),
}));
jest.mock("@/infrastructure/sync/retiredSnapshotMarks", () => ({
  sweepRetiredSnapshotMarks: async () => undefined,
}));

/** A connection in memory: enough of SQLCipher's answers for the engine's open and its reads. */
function mockConnection(): PhoneStoreConnection {
  const marks = new Set<string>();
  return {
    runAsync: async (sql, params = []) => {
      if (sql.startsWith("INSERT INTO store_marks")) marks.add(params[0]);
      else if (sql.startsWith("INSERT INTO kv")) {
        for (let i = 0; i < params.length; i += 2) mockPhone.rows.set(params[i], params[i + 1]);
      } else if (sql.startsWith("DELETE FROM kv WHERE")) {
        for (const k of params) mockPhone.rows.delete(k);
      }
      return { changes: 0 };
    },
    getFirstAsync: async <T>(sql: string, params: string[] = []) => {
      if (sql === "PRAGMA cipher_version") return { cipher_version: "4.6.1" } as T;
      if (sql.startsWith("PRAGMA journal_mode")) return { journal_mode: "wal" } as T;
      if (sql.startsWith("SELECT count(*)")) return { n: mockPhone.rows.size } as T;
      if (sql.startsWith("SELECT v FROM kv")) {
        const v = mockPhone.rows.get(params[0]);
        return (v === undefined ? null : { v }) as T;
      }
      return null;
    },
    getAllAsync: async <T>(sql: string) => {
      if (sql.startsWith("SELECT k FROM store_marks")) return [...marks].map(k => ({ k })) as T[];
      return [] as T[];
    },
    closeAsync: async () => undefined,
  };
}

jest.mock("@/infrastructure/phoneStore/phoneStorage", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createPhoneStore } = require("@/infrastructure/phoneStore/phoneStoreEngine");
  return {
    __esModule: true,
    default: createPhoneStore({
      fileExists: async () => true,
      directoryExists: async () => true,
      ensureDirectory: async () => undefined,
      open: async () => {
        mockPhone.opens += 1;
        return mockConnection();
      },
      fileIsPlain: async () => false,
      keyHex: async () => {
        if (mockPhone.keyHold) await mockPhone.keyHold;
        if (mockPhone.keyFails) throw mockPhone.keyFails;
        return "ab".repeat(32);
      },
      keyExists: async () => true,
      noteKeptKey: async () => undefined,
      keptKeyNoted: async () => false,
      forgetKeptKeyNote: async () => undefined,
      destroy: async () => {
        mockPhone.destroyed += 1;
        // The key and the file are gone: the next open makes a new store.
        mockPhone.keyFails = null;
        mockPhone.rows.clear();
      },
      retired: async () => ({
        getAllKeys: async () => [],
        multiGet: async () => [],
        remove: async () => undefined,
      }),
    }),
  };
});

const refusal = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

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

/** One launch: a fresh module registry, so the verdict and the store are this launch's own. */
interface Launch {
  React: typeof ReactTypes;
  act: (fn: () => Promise<void> | void) => Promise<void>;
  root: Root;
  gate: typeof import("@/providers/PhoneStoreGate");
  verdict: typeof import("@/infrastructure/phoneStore/phoneStoreVerdict");
  store: typeof import("@/infrastructure/phoneStore/phoneStorage").default;
  launchSweeps: typeof import("@/providers/launchSweeps");
  accountSweeps: typeof import("@/providers/accountSweeps");
  WalletProvider: ReactTypes.ComponentType<{ config: unknown; children?: ReactTypes.ReactNode }>;
  walletStorage: unknown;
  logger: typeof import("@/infrastructure/logger").logger;
  /** What the error boundary caught. */
  caught: unknown[];
  /** The marker's mounts and unmounts, and the commit each was in. */
  marker: { mounts: number; unmounts: number; inCommit: number[] };
  commits: { count: number };
}

let launch: Launch;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

function newLaunch(): Launch {
  let l!: Launch;
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const React = require("react") as typeof ReactTypes;
    const { createRoot } = require("react-dom/client") as { createRoot(c: unknown): Root };
    const caught: unknown[] = [];
    l = {
      React,
      act: (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act,
      root: createRoot(fakeContainer()),
      gate: require("@/providers/PhoneStoreGate"),
      verdict: require("@/infrastructure/phoneStore/phoneStoreVerdict"),
      store: require("@/infrastructure/phoneStore/phoneStorage").default,
      launchSweeps: require("@/providers/launchSweeps"),
      accountSweeps: require("@/providers/accountSweeps"),
      WalletProvider: require("@rootwallet-io/root/react").WalletProvider,
      walletStorage: require("@/infrastructure/sdk/PrefixedWalletStorage").walletStorage,
      logger: require("@/infrastructure/logger").logger,
      caught,
      marker: { mounts: 0, unmounts: 0, inCommit: [] },
      commits: { count: 0 },
    };
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  return l;
}

/**
 * The tree: a boundary, the gate (or a pass-through), the wallet's provider over `storage` (the
 * app's `walletStorage` unless given), the marker.
 */
function tree(
  l: Launch,
  gated = true,
  storage: unknown = l.walletStorage,
): ReactTypes.ReactElement {
  const { React } = l;
  class Boundary extends React.Component<{ children?: ReactTypes.ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() {
      return { failed: true };
    }
    componentDidCatch(error: unknown) {
      l.caught.push(error);
    }
    render() {
      return this.state.failed ? null : this.props.children;
    }
  }
  function Marker(): null {
    React.useEffect(() => {
      l.marker.mounts += 1;
      l.marker.inCommit.push(l.commits.count);
      return () => {
        l.marker.unmounts += 1;
      };
    }, []);
    return null;
  }
  function Commits(): null {
    React.useEffect(() => {
      l.commits.count += 1;
    });
    return null;
  }
  const wallet = React.createElement(
    l.WalletProvider,
    {
      config: {
        chains: ["solana"],
        rpc: { solana: "https://rpc.invalid" },
        storage,
        autoLockTimeout: 0,
      },
    },
    React.createElement(Marker),
  );
  const inner = gated
    ? React.createElement(l.gate.PhoneStoreGate, null, wallet)
    : React.createElement(React.Fragment, null, wallet);
  return React.createElement(Boundary, null, React.createElement(Commits), inner);
}

/** Lets the open, the probe and their rejections settle. */
async function settle(l: Launch): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await l.act(async () => {
      await new Promise(r => setImmediate(r));
    });
  }
}

async function mount(l: Launch, gated = true): Promise<void> {
  await l.act(async () => l.root.render(tree(l, gated)));
  await settle(l);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockPhone.keyFails = null;
  mockPhone.keyHold = null;
  mockPhone.destroyed = 0;
  mockPhone.opens = 0;
  mockPhone.rows.clear();
  mockScreen.length = 0;
  mockFailed.length = 0;
  mockSplash.length = 0;
  mockBackground.renders = 0;
  mockForeground.length = 0;
  mockSweeps.length = 0;
  mockLanding.mockReset();
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  launch = newLaunch();
});

afterEach(async () => {
  await launch.act(async () => launch.root.unmount());
  process.off("unhandledRejection", onUnhandled);
  jest.restoreAllMocks();
});

const RESTORE = [
  "phone_store.key_lost",
  "phone_store.key_wrong",
  "phone_store.key_malformed",
  "db.plaintext_refused",
];

/** Holds the key read until the returned function is called. */
function holdKeyRead(): () => void {
  let release!: () => void;
  mockPhone.keyHold = new Promise<void>(r => (release = r));
  return () => {
    mockPhone.keyHold = null;
    release();
  };
}

/** The lines the launch's logger said, by name. */
function said(l: Launch, name: string): unknown[] {
  return [...(l.logger.info as jest.Mock).mock.calls, ...(l.logger.warn as jest.Mock).mock.calls]
    .filter(([m]) => m === name)
    .map(([, f]) => f);
}

function spyLogger(l: Launch): void {
  jest.spyOn(l.logger, "info").mockImplementation(() => undefined);
  jest.spyOn(l.logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(l.logger, "error").mockImplementation(() => undefined);
}

describe("1. mounted while the store opens", () => {
  it("the tree in the first commit; the open re-renders the gate alone, and the probe runs then", async () => {
    const release = holdKeyRead();
    const reads = jest.spyOn(launch.store, "getItem");
    launch.verdict.startPhoneStoreVerdict();
    await launch.act(async () => launch.root.render(tree(launch)));
    // MUTATION: the tree only on `open` — every launch waits for the open before its first render.
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "opening" });
    expect(launch.marker.inCommit).toEqual([1]);
    expect(mockBackground.renders).toBe(0);
    await settle(launch);
    // The wallet's probe waits for the open: nothing of the store is read over one still opening.
    expect(reads).not.toHaveBeenCalled();
    release();
    await settle(launch);
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
    // The same mount: the open remounted nothing.
    expect(launch.marker).toMatchObject({ mounts: 1, unmounts: 0 });
    expect(reads).toHaveBeenCalled();
    expect(launch.caught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(mockSplash).toEqual([]);
  });
});

describe("2. a store that cannot be opened: its screen, and the root stays", () => {
  it.each([...RESTORE, "db.cipher_missing", "db.key_refused"])("%s", async code => {
    spyLogger(launch);
    const release = holdKeyRead();
    mockPhone.keyFails = refusal(code);
    const reads = jest.spyOn(launch.store, "getItem");
    launch.verdict.startPhoneStoreVerdict();
    await mount(launch);
    expect(launch.marker.mounts).toBe(1);
    release();
    await settle(launch);
    // MUTATION: the wallet's storage read at once — its probe throws and the boundary catches it.
    expect(launch.caught).toEqual([]);
    expect(unhandled).toEqual([]);
    // Taken down, and said.
    expect(launch.marker).toMatchObject({ mounts: 1, unmounts: 1 });
    expect(said(launch, "phoneStoreGate.tree_down")).toEqual([{ verdict: "refused", code }]);
    expect(mockScreen.at(-1)?.code).toBe(code);
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "refused", code });
    // Nothing of the account read the store: the wallet's storage never reached it.
    expect(reads).not.toHaveBeenCalled();
    // The open failed at its key: no connection was made, by it or by a reader beside it.
    expect(mockPhone.opens).toBe(0);
    expect(mockSplash).toEqual(["phone_store_screen"]);
  });
});

describe("3. the control: without the gate, and a reader that does not wait", () => {
  it("without the gate the wallet's provider throws the store's refusal into React", async () => {
    mockPhone.keyFails = refusal("phone_store.key_lost");
    const raw = rawStorage(launch);
    await mount(launch, false);
    await launch.act(async () => launch.root.render(tree(launch, false, raw)));
    await settle(launch);
    // What this spec guards against: the root's boundary is where a device's root died.
    expect(launch.caught).toHaveLength(1);
    expect((launch.caught[0] as { code?: string }).code).toBe("phone_store.key_lost");
  });

  it("under the gate, a provider that meets the store's failure first is caught by the gate's boundary", async () => {
    spyLogger(launch);
    // The store's open is still under way; a provider's own read meets its failure before the
    // verdict does (the order React does not promise).
    const release = holdKeyRead();
    mockPhone.keyFails = refusal("phone_store.key_lost");
    launch.verdict.startPhoneStoreVerdict();
    const fails = async () => Promise.reject(refusal("phone_store.key_lost"));
    const failing = {
      ...(rawStorage(launch) as Record<string, unknown>),
      getItem: fails,
      hasItem: fails,
      getAllKeys: fails,
    };
    await launch.act(async () => launch.root.render(tree(launch, true, failing)));
    await settle(launch);
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "opening" });
    // MUTATION: the gate's boundary removed — the outer boundary catches, the root is gone.
    expect(launch.caught).toEqual([]);
    expect(mockBackground.renders).toBeGreaterThan(0);
    expect(said(launch, "phoneStoreGate.tree_caught")).toEqual([{ error: "phone_store.key_lost" }]);
    release();
    await settle(launch);
    expect(launch.caught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(mockScreen.at(-1)?.code).toBe("phone_store.key_lost");
  });
});

/** A storage for the wallet's provider that reads the store at once, with no wait for its open. */
function rawStorage(l: Launch): unknown {
  return {
    getItem: (k: string) => l.store.getItem(k),
    setItem: (k: string, v: string) => l.store.setItem(k, v),
    removeItem: (k: string) => l.store.removeItem(k),
    hasItem: async (k: string) => (await l.store.getItem(k)) !== null,
    getAllKeys: async () => [...(await l.store.getAllKeys())],
    clear: async () => undefined,
    checkHealth: async () => ({ isAvailable: true, biometricAvailable: false }),
  };
}

describe("4. the boundary throws on what is not the store's failure to open", () => {
  function Throws({ error }: { error: unknown }): null {
    throw error;
  }
  const Fallback = (): null => null;
  const fallback = () => launch.React.createElement(Fallback);

  it.each([
    ["a bug of the tree's own, before the store opened", new TypeError("a bug"), false],
    ["the store's error once it is open", refusal("phone_store.key_lost"), true],
  ])("%s", async (_name, error, open) => {
    const { React } = launch;
    class Outer extends React.Component<{ children?: ReactTypes.ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch(e: unknown) {
        launch.caught.push(e);
      }
      render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    await launch.act(async () =>
      launch.root.render(
        React.createElement(
          Outer,
          null,
          React.createElement(
            launch.gate.PhoneStoreBoundary,
            { fallback: fallback(), open },
            React.createElement(Throws, { error }),
          ),
        ),
      ),
    );
    // MUTATION: every error caught — a bug of the tree's own is drawn as the store's background.
    expect(launch.caught).toEqual([error]);
  });

  it("the store's failure to open before it opened is the gate's, not the root's", async () => {
    const { React } = launch;
    const error = refusal("phone_store.key_wrong");
    await launch.act(async () =>
      launch.root.render(
        React.createElement(
          launch.gate.PhoneStoreBoundary,
          { fallback: fallback(), open: false },
          React.createElement(Throws, { error }),
        ),
      ),
    );
    expect(launch.caught).toEqual([]);
    expect(launch.gate.isStoreOpenFailure(error, { kind: "opening" })).toBe(true);
    expect(launch.gate.isStoreOpenFailure(new TypeError("x"), { kind: "opening" })).toBe(false);
    // A failure the verdict named, whatever its class (a disk full, a journal that is not WAL).
    const disk = Object.assign(new Error("disk I/O"), { code: "SQLITE_FULL" });
    expect(
      launch.gate.isStoreOpenFailure(disk, {
        kind: "waits",
        code: "SQLITE_FULL",
        forUnlock: false,
      }),
    ).toBe(true);
  });
});

describe("5. Continue on the screen", () => {
  it("deletes once, sweeps once, records the landing, and mounts the tree", async () => {
    mockPhone.keyFails = refusal("phone_store.key_lost");
    launch.verdict.startPhoneStoreVerdict();
    await mount(launch);
    const { reset } = mockScreen.at(-1)!;
    const mountsBefore = launch.marker.mounts;
    let outcome: unknown;
    await launch.act(async () => {
      outcome = await reset();
    });
    await settle(launch);
    expect(outcome).toBe("reset");
    expect(mockPhone.destroyed).toBe(1);
    expect(mockSweeps).toEqual(["files", "avatars", "seeds", "keys", "device_keys"]);
    expect(mockLanding).toHaveBeenCalledWith("/login?open=words");
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
    expect(launch.marker.mounts).toBe(mountsBefore + 1);
    expect(launch.marker.unmounts).toBe(mountsBefore);
    expect(launch.caught).toEqual([]);
    expect(unhandled).toEqual([]);
    // The session gate's start at the open runs the launch's sweeps: the account chain ran already.
    // MUTATION: run again — the orphan-seed sweep beside a sign-in that is starting.
    await launch.launchSweeps.runLaunchSweeps(launch.accountSweeps.accountSweepsOnce);
    expect(mockSweeps).toHaveLength(5);
  });

  it("a launch with no reset still runs the account sweeps at the session gate", async () => {
    await launch.launchSweeps.runLaunchSweeps(launch.accountSweeps.accountSweepsOnce);
    // MUTATION: the once-flag set at load — a normal launch sweeps nothing.
    expect(mockSweeps).toEqual(["files", "avatars", "seeds", "keys", "device_keys"]);
  });

  it("the launch's sweeps start once the store opened, once per process, never over a refusal", async () => {
    const release = holdKeyRead();
    mockPhone.keyFails = refusal("phone_store.key_lost");
    launch.verdict.startPhoneStoreVerdict();
    const started: string[] = [];
    const cancelFirst = launch.launchSweeps.startLaunchSweepsAtOpen(() => started.push("first"));
    release();
    await settle(launch);
    // MUTATION: the once-flag taken at mount — the reset's open finds the sweeps "started".
    expect(started).toEqual([]);
    // The tree mounted over the open was taken down: its start removed with it.
    cancelFirst();
    mockPhone.keyFails = null;
    launch.launchSweeps.startLaunchSweepsAtOpen(() => started.push("second"));
    await launch.verdict.recheckPhoneStore();
    expect(started).toEqual(["second"]);
    launch.launchSweeps.startLaunchSweepsAtOpen(() => started.push("third"));
    expect(started).toEqual(["second"]);
  });
});

describe("6. no Continue", () => {
  it("deletes nothing, opens no more, and keeps the screen", async () => {
    mockPhone.keyFails = refusal("phone_store.key_wrong");
    launch.verdict.startPhoneStoreVerdict();
    await mount(launch);
    const opensAfterLaunch = mockPhone.opens;
    // The foreground and time pass: a refusal is not retried.
    for (const h of [...mockForeground]) h("active");
    await settle(launch);
    expect(mockPhone.destroyed).toBe(0);
    expect(mockPhone.opens).toBe(opensAfterLaunch);
    expect(mockScreen.at(-1)?.code).toBe("phone_store.key_wrong");
    expect(launch.marker.mounts).toBe(launch.marker.unmounts);
  });
});

describe("7. a store that waits for the phone's unlock", () => {
  it("draws the background, throws nothing, and mounts the tree once it opens", async () => {
    const release = holdKeyRead();
    mockPhone.keyFails = Object.assign(new Error("User interaction is not allowed."), {
      code: "errSecInteractionNotAllowed",
    });
    launch.verdict.startPhoneStoreVerdict();
    await mount(launch);
    release();
    await settle(launch);
    expect(launch.verdict.getPhoneStoreVerdict()).toMatchObject({ kind: "waits", forUnlock: true });
    expect(mockBackground.renders).toBeGreaterThan(0);
    expect(mockScreen).toEqual([]);
    expect(launch.marker).toMatchObject({ mounts: 1, unmounts: 1 });
    expect(launch.caught).toEqual([]);
    // Nothing to read on a locked phone: the splash stays until the app is ready.
    expect(mockSplash).toEqual([]);
    // The person unlocks the phone and opens the app.
    mockPhone.keyFails = null;
    expect(mockForeground).toHaveLength(1);
    await launch.act(async () => mockForeground[0]("active"));
    await settle(launch);
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
    expect(launch.marker).toMatchObject({ mounts: 2, unmounts: 1 });
    expect(launch.caught).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe("8. a store that waits for anything else", () => {
  afterEach(() => jest.useRealTimers());

  it.each(["phone_store.carry_mismatch", "phone_store.carry_refused", "SQLITE_FULL"])(
    "%s: the background while it is opened again, then its screen, nothing to press",
    async code => {
      jest.useFakeTimers({ doNotFake: ["setImmediate"] });
      spyLogger(launch);
      mockPhone.keyFails = refusal(code);
      launch.verdict.startPhoneStoreVerdict();
      await mount(launch);
      expect(launch.verdict.getPhoneStoreVerdict()).toEqual({
        kind: "waits",
        code,
        forUnlock: false,
      });
      const opensBefore = mockPhone.opens;
      await launch.act(async () => {
        await jest.advanceTimersByTimeAsync(launch.gate.STORE_FAILED_SHOWN_AFTER_MS - 1);
      });
      // MUTATION: drawn at once — a stall that passes in a second shows a failure screen.
      expect(mockFailed).toEqual([]);
      expect(mockBackground.renders).toBeGreaterThan(0);
      await launch.act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      // MUTATION: the background for ever — a store that never opens is a blank screen.
      expect(mockFailed.at(-1)).toEqual({ code });
      expect(mockScreen).toEqual([]);
      expect(mockSplash).toEqual(["phone_store_screen"]);
      expect(launch.caught).toEqual([]);
      // Opened again all along, and once it opens the tree mounts.
      mockPhone.keyFails = null;
      await launch.act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
      await settle(launch);
      expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
      expect(launch.marker.mounts).toBe(launch.marker.unmounts + 1);
      expect(mockPhone.opens).toBeGreaterThanOrEqual(opensBefore);
    },
  );

  it("a store that waits for the unlock keeps the background past the wait", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    mockPhone.keyFails = Object.assign(new Error("User interaction is not allowed."), {
      code: "errSecInteractionNotAllowed",
    });
    launch.verdict.startPhoneStoreVerdict();
    await mount(launch);
    await launch.act(async () => {
      await jest.advanceTimersByTimeAsync(launch.gate.STORE_FAILED_SHOWN_AFTER_MS * 2);
    });
    // MUTATION: the lock read as a failure — a phone woken before its unlock shows an error.
    expect(mockFailed).toEqual([]);
    expect(mockScreen).toEqual([]);
  });
});

describe("9. a store open before the first render", () => {
  it("mounts the tree in the first commit, with no background before it", async () => {
    launch.verdict.startPhoneStoreVerdict();
    await settle(launch);
    expect(launch.verdict.getPhoneStoreVerdict()).toEqual({ kind: "open" });
    await launch.act(async () => launch.root.render(tree(launch)));
    // MUTATION: the verdict read in an effect — a blank frame before every healthy launch.
    expect(launch.marker.mounts).toBe(1);
    expect(launch.commits.count).toBe(1);
    expect(mockBackground.renders).toBe(0);
    await settle(launch);
    expect(launch.caught).toEqual([]);
  });
});
