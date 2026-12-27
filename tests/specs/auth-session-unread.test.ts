/**
 * The session's restore when the phone store cannot be read.
 *
 * A read that failed is not "nobody signed in": a published sign-out stops this device's pushes
 * (the topic and the push token go) and lets the launch sweep erase the account's notification
 * files, for an account that is intact. So the status stays `loading`, nothing is published, and
 * the restore reads again with a backoff until it reads.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { AuthState } from "@/domain/auth";

type Stub = { __store: Map<string, string>; __failReads: (message: string | null) => void };

const KEY = "@anchat:auth_state";
const SIGNED_IN: AuthState = {
  status: "authenticated",
  userId: "user-1",
  rootId: "root-1",
  walletAddress: "So1Address",
  chainType: "solana",
};

type Store = typeof import("@/state/stores/authStore").authStore;

/** The phone store the auth store of the current "launch" reads (an in-memory stub). */
let stub: Stub;

/** A launch: a fresh auth store over a phone store holding `stored` (none: nothing stored). */
function freshAuthStore(stored?: string): { store: Store; published: AuthState[] } {
  let store!: Store;
  jest.isolateModules(() => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    stub = require("@/infrastructure/phoneStore/phoneStorage").default as Stub;
    warnSpy = jest
      .spyOn(require("@/infrastructure/logger").logger, "warn")
      .mockImplementation(() => undefined);
    foreground = [];
    jest
      .spyOn(require("react-native").AppState, "addEventListener")
      .mockImplementation((...args: unknown[]) => {
        const handler = args[1] as (state: string) => void;
        foreground.push(handler);
        return { remove: () => void foreground.splice(foreground.indexOf(handler), 1) };
      });
    store = require("@/state/stores/authStore").authStore;
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  if (stored !== undefined) stub.__store.set(KEY, stored);
  const published: AuthState[] = [];
  store.subscribe(state => void published.push(state));
  return { store, published };
}

/** The app-state handlers the launch's restore listens with, while it waits. */
let foreground: Array<(state: string) => void> = [];

/** A phone store read that fails with the store's own named refusal. */
function failWith(code: string): void {
  jest
    .spyOn(stub as unknown as { getItem: (k: string) => Promise<string | null> }, "getItem")
    .mockRejectedValue(Object.assign(new Error(`${code}: refused`), { code }));
}

/** What the launch's logger warned. */
let warnSpy: jest.SpyInstance;
const warned = () => warnSpy.mock.calls;

/** Lets the restore's awaits run without moving the clock. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("a restore whose read fails", () => {
  it("stays loading, publishes nothing, and publishes the session once a later read succeeds", async () => {
    const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
    stub.__failReads("phone_store.open_stalled: the open ran past 30000ms");

    let done = false;
    const restore = store.restoreSession().then(() => (done = true));
    await settle();
    // MUTATION: the failed read published as signed out — pushes stop, the sweep erases.
    expect(published).toEqual([]);
    expect(store.getState().status).toBe("loading");
    expect(done).toBe(false);
    expect(warned()).toContainEqual(["auth.session_unread", { code: "Error" }]);

    // Still failing: it waits longer and reads again, still publishing nothing.
    await jest.advanceTimersByTimeAsync(500);
    expect(published).toEqual([]);
    stub.__failReads(null);
    await jest.advanceTimersByTimeAsync(1_000);
    await restore;
    expect(published).toEqual([SIGNED_IN]);
    expect(store.getState()).toEqual(SIGNED_IN);
    // Nothing was removed on the way: the stored session is the one the person had.
    expect(stub.__store.get(KEY)).toBe(JSON.stringify(SIGNED_IN));
  });

  it("is one restore for the context: two callers share the reads", async () => {
    const { store, published } = freshAuthStore();
    stub.__failReads("busy");
    const a = store.restoreSession();
    const b = store.restoreSession();
    stub.__failReads(null);
    await jest.advanceTimersByTimeAsync(500);
    await Promise.all([a, b]);
    expect(published.map(s => s.status)).toEqual(["unauthenticated"]);
  });

  it("read once (a headless task) answers false and leaves the state as it was", async () => {
    const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
    expect(await store.restoreSession({ once: true })).toBe(true);
    expect(store.getState()).toEqual(SIGNED_IN);

    stub.__failReads("busy");
    // MUTATION: the failed read published as signed out — the running app is signed out by a task.
    expect(await store.restoreSession({ once: true })).toBe(false);
    expect(store.getState()).toEqual(SIGNED_IN);
    expect(published).toEqual([SIGNED_IN]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("a restore that reads", () => {
  it("publishes signed out when nothing is stored, and when what is stored is not a session", async () => {
    const empty = freshAuthStore();
    await empty.store.restoreSession();
    expect(empty.published.map(s => s.status)).toEqual(["unauthenticated"]);

    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const malformed = freshAuthStore("{not json");
    await malformed.store.restoreSession();
    // Read, and no retry makes it a session.
    expect(malformed.published.map(s => s.status)).toEqual(["unauthenticated"]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("a restore that waits", () => {
  it("reads again at once when the app comes to the foreground", async () => {
    const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
    stub.__failReads("User interaction is not allowed.");
    const restore = store.restoreSession();
    await settle();
    await jest.advanceTimersByTimeAsync(500 + 1_000 + 2_000);
    expect(published).toEqual([]);
    // The person unlocks the phone and opens the app: no wait for the 4 s still to run.
    stub.__failReads(null);
    // MUTATION: the foreground not listened to — the read waits out its backoff.
    expect(foreground).toHaveLength(1);
    foreground[0]("active");
    await settle();
    expect(published).toEqual([SIGNED_IN]);
    await restore;
    expect(foreground).toHaveLength(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("stops on a refusal no retry can pass, publishes that the store cannot be opened, and keeps the session", async () => {
    for (const code of [
      "phone_store.key_lost",
      "phone_store.key_wrong",
      "phone_store.key_malformed",
      "db.cipher_missing",
      "db.key_refused",
      "db.plaintext_refused",
    ]) {
      const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
      failWith(code);
      // MUTATION: retried for ever — a loading screen with no end, a warning every 30 s.
      expect(await store.restoreSession()).toBe(false);
      expect(published.map(s => s.status)).toEqual(["store_unopenable"]);
      expect(published[0].userId).toBeNull();
      expect(jest.getTimerCount()).toBe(0);
      // Not a sign-out: nothing stored is removed.
      expect(stub.__store.get(KEY)).toBe(JSON.stringify(SIGNED_IN));
    }
  });

  it("publishes the session once a later read succeeds", async () => {
    const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
    failWith("phone_store.key_lost");
    await store.restoreSession();
    jest.restoreAllMocks();
    expect(await store.restoreSession()).toBe(true);
    expect(published.map(s => s.status)).toEqual(["store_unopenable", "authenticated"]);
  });

  it("never retries the codes the phone store's own verdict never retries: one list", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { NEVER_PASSES } = require("@/infrastructure/phoneStore/phoneStoreEngine");
    const source = readFileSync(join(__dirname, "../../src/state/stores/authStore.ts"), "utf8");
    // MUTATION: a list of its own — the gate and the restore disagree on a code.
    expect(source).toContain(
      'import { NEVER_PASSES } from "@/infrastructure/phoneStore/phoneStoreEngine";',
    );
    expect(source).not.toMatch(/const NEVER_PASSES\b/);
    expect([...NEVER_PASSES].sort()).toEqual(
      [
        "phone_store.key_lost",
        "phone_store.key_wrong",
        "phone_store.key_malformed",
        "db.cipher_missing",
        "db.key_refused",
        "db.plaintext_refused",
      ].sort(),
    );
  });

  it("is not an answer the launch sweep acts on", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { sessionRestored } = require("@/features/settings/services/eraseAccountFiles") as {
      sessionRestored: (s: Store) => Promise<void>;
    };
    const { store } = freshAuthStore(JSON.stringify(SIGNED_IN));
    failWith("phone_store.key_wrong");
    let answered = false;
    void sessionRestored(store).then(() => (answered = true));
    await store.restoreSession();
    await settle();
    // MUTATION: an unopenable store taken as an answer — nobody is signed in, the sweep erases.
    expect(answered).toBe(false);
  });
});

describe("a listener that throws", () => {
  it("is said, does not stop the others, and never fails the restore or clears the session", async () => {
    const { store, published } = freshAuthStore(JSON.stringify(SIGNED_IN));
    store.subscribe(() => {
      throw new TypeError("a listener's own bug");
    });
    const after: AuthState[] = [];
    store.subscribe(state => void after.push(state));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { restoreAtLaunch } =
      require("@/providers/restoreAtLaunch") as typeof import("@/providers/restoreAtLaunch");
    const settled = jest.fn();
    // MUTATION: the listener's throw is the restore's — the launch's catch runs.
    await restoreAtLaunch({
      restoreSession: () => store.restoreSession(),
      getState: () => store.getState(),
      initializeEncryption: async () => true,
      onSignedIn: () => undefined,
      settle: settled,
      say: () => undefined,
      eraseReinstallLeftovers: async () => undefined,
      healEntry: async () => undefined,
    });
    expect(settled).toHaveBeenCalled();
    expect(published).toEqual([SIGNED_IN]);
    expect(after).toEqual([SIGNED_IN]);
    expect(warned()).toContainEqual(["auth.listener_failed", { error: "TypeError" }]);
    expect(stub.__store.get(KEY)).toBe(JSON.stringify(SIGNED_IN));
  });
});

describe("the launch's restore, as the gate waits for it", () => {
  const deps = (over: Partial<import("@/providers/restoreAtLaunch").RestoreAtLaunchDeps>) => ({
    restoreSession: async () => true,
    getState: () => SIGNED_IN,
    initializeEncryption: jest.fn(async () => true),
    onSignedIn: jest.fn(),
    settle: jest.fn(),
    say: jest.fn(),
    eraseReinstallLeftovers: jest.fn(async () => undefined),
    healEntry: jest.fn(async () => undefined),
    ...over,
  });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = () =>
    require("@/providers/restoreAtLaunch") as typeof import("@/providers/restoreAtLaunch");

  it("stays on loading when the store cannot be opened: nothing is set up, nobody signed out", async () => {
    const d = deps({
      getState: () => ({ ...SIGNED_IN, userId: null, status: "store_unopenable" }),
    });
    // MUTATION: settled — the gate leaves loading with nobody known, onto the login screen.
    await load().restoreAtLaunch(d);
    expect(d.settle).not.toHaveBeenCalled();
    expect(d.initializeEncryption).not.toHaveBeenCalled();
    // MUTATION: the reinstall rule run over a store that is not open — it reads nothing true.
    expect(d.eraseReinstallLeftovers).not.toHaveBeenCalled();
  });

  it("stays on loading when a step throws, and says so; the stored session is not touched", async () => {
    const d = deps({ restoreSession: async () => Promise.reject(new Error("a bug")) });
    await load().restoreAtLaunch(d);
    expect(d.say).toHaveBeenCalledWith("auth.restore_failed", expect.any(Error));
    expect(d.settle).not.toHaveBeenCalled();
    // Nothing that clears a session is within its reach.
    expect(
      require("node:fs").readFileSync(
        require("node:path").join(__dirname, "../../src/providers/restoreAtLaunch.ts"),
        "utf8",
      ),
    ).not.toMatch(/clearSession|removeItem|setState/);
  });

  it("signed in: the account's encryption is set up before the gate settles", async () => {
    const order: string[] = [];
    const d = deps({
      onSignedIn: jest.fn(() => void order.push("signed-in")),
      initializeEncryption: jest.fn(async () => (order.push("encryption"), true)),
      settle: jest.fn(() => void order.push("settle")),
    });
    await load().restoreAtLaunch(d);
    expect(d.settle).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["signed-in", "encryption", "settle"]);
  });

  it("heals the signed-in account's registry entry after the restore, without holding the gate", async () => {
    let release!: () => void;
    const d = deps({
      healEntry: jest.fn(() => new Promise<void>(r => (release = r))),
    });
    // MUTATION: not healed — a session whose entry was lost stays unlisted for good.
    await load().restoreAtLaunch(d);
    expect(d.settle).toHaveBeenCalledTimes(1);
    expect(d.healEntry).toHaveBeenCalledWith(SIGNED_IN);
    // MUTATION: waited for — the gate holds on a Keychain read.
    expect(d.settle).toHaveBeenCalled();
    release();
  });

  it("runs the reinstall rule after the session is read and before anything signs in or settles", async () => {
    const order: string[] = [];
    const d = deps({
      restoreSession: jest.fn(async () => void order.push("restore")),
      eraseReinstallLeftovers: jest.fn(async () => void order.push("reinstall")),
      onSignedIn: jest.fn(() => void order.push("signed-in")),
      settle: jest.fn(() => void order.push("settle")),
    });
    await load().restoreAtLaunch(d);
    expect(d.settle).toHaveBeenCalledTimes(1);
    // MUTATION: after the sign-in — the rule erases the account that is signing in.
    expect(order).toEqual(["restore", "reinstall", "signed-in", "settle"]);
  });
});

describe("a stored value that is not a session", () => {
  it("is cleared where it is read, and read as signed out", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const { store, published } = freshAuthStore("{not json");
    await store.restoreSession();
    expect(published.map(s => s.status)).toEqual(["unauthenticated"]);
    expect(stub.__store.has(KEY)).toBe(false);
  });
});
