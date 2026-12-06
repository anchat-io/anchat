/**
 * The identity bootstrap's rerun on the session's next refresh
 * (`rerunOnNextSession`, bootstrapDeviceIdentity.ts).
 *
 * When the session-key gate holds a pass up — a fresh key whose sign-in did not
 * land, an old key whose end at the gateway is owed (a locked wallet, no
 * network) — nothing else would run the pass again until the next launch. So
 * the pass arms ONE more pass on the session manager's next successful
 * refresh, which is when what it waited for can have changed. Its contract:
 *
 *   - armed for a refusal a refresh can move (a sign-in, a renewal, a
 *     retirement); never for a key another device took, which no refresh
 *     changes, and never for a pass that was not held up;
 *   - armed AFTER the pass, so the pass's own sign-in (inside the gate) never
 *     re-runs it: at most one pass per renewal, never a loop of sign-ins;
 *   - one-shot, and one listener however many passes were held up meanwhile;
 *   - armed again by a later pass once it has fired;
 *   - when the session manager cannot be reached, said by name and released,
 *     so a later pass can arm it.
 *
 * The REAL `bootstrapDeviceIdentityV2`; `ensureDeviceIdentity` is a recording
 * fake whose passes the test releases one at a time with the result it names,
 * and the session manager is an emitter the test drives.
 */

import { EventEmitter } from "node:events";

type Refusal =
  | { kind: "sign-in"; reason: "no-key" }
  | { kind: "renew"; reason: "unrecorded" }
  | { kind: "retire"; step: "end"; did: string }
  | { kind: "refuse"; takenBy: string };

interface Pass {
  userId: string;
  release: (sessionKey?: Refusal) => void;
}

function setup() {
  const passes: Pass[] = [];
  const logs: Array<{ event: string; fields: unknown }> = [];
  const state = { userId: "u1" };
  const manager = new EventEmitter();
  const reach = { fails: null as string | null };
  let waiter: (() => void) | null = null;

  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      info: () => undefined,
      warn: (event: string, fields: unknown) => logs.push({ event, fields }),
      error: () => undefined,
    },
  }));
  jest.doMock("@/infrastructure/auth", () => {
    if (reach.fails) throw new Error(reach.fails);
    return { getJwtSessionManager: () => manager };
  });
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    getLocalFirstInfra: () => ({ devicePrekeySecretRepo: {} }),
  }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => state },
  }));
  jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
    readDeviceInstallId: async () => null,
    mintDeviceInstallId: () => "ios-MINTED",
  }));
  jest.doMock("@/data/crypto/mnemonic/SeedStorage", () => ({
    SeedStorage: { loadSeed: async () => new Uint8Array(64).fill(1) },
  }));
  jest.doMock("@/data/crypto/v2/accountIdentity", () => ({
    deriveAccountIdentity: () => ({ publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) }),
  }));
  // The bootstrap signs with the account identity kept apart from the seed.
  jest.doMock("@/data/crypto/v2/accountIdentityStore", () => ({
    ...jest.requireActual("@/data/crypto/v2/accountIdentityStore"),
    loadAccountIdentity: async () => ({
      publicKey: new Uint8Array(32),
      secretKey: new Uint8Array(64),
    }),
  }));
  jest.doMock("@/data/crypto/v2/secretStore", () => ({
    getWrapKey: async () => new Uint8Array(32),
    // The bootstrap hands ensureDeviceIdentity a delivery-key store.
    keychainDeliveryKeyStore: () => ({}),
  }));
  jest.doMock("@/data/crypto/rng/healthCheck", () => ({ runRngHealthCheck: () => undefined }));
  jest.doMock("@/data/crypto/v2/deviceLabel", () => ({ thisDeviceLabel: () => "iPhone" }));
  jest.doMock("@/data/crypto/v2/selfAccountIdentity", () => ({
    getSelfAccountPublicKey: async () => new Uint8Array(32),
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/reviewOwnRoster", () => ({
    reviewOwnRoster: async () => ({ verdict: { kind: "current" }, added: [] }),
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/ensureDeviceIdentity", () => ({
    ensureDeviceIdentity: (input: { userId: string }) =>
      new Promise(resolve => {
        passes.push({
          userId: input.userId,
          release: sessionKey =>
            resolve({
              keysCreated: false,
              prekeyBatches: [],
              roster: "missing",
              unknownDevicesAdded: [],
              ...(sessionKey ? { sessionKey, error: "session key not ready" } : {}),
            }),
        });
        waiter?.();
      }),
  }));

  let mod!: typeof import("@/data/crypto/v2/bootstrapDeviceIdentity");
  jest.isolateModules(() => {
    mod = require("@/data/crypto/v2/bootstrapDeviceIdentity");
  });

  /** Resolves once the pass numbered `n` (1-based) has started. */
  const passStarted = async (n: number) => {
    while (passes.length < n) {
      await new Promise<void>(r => (waiter = r));
    }
    waiter = null;
  };
  /** Let the rerun's arming (a dynamic import, then a listener) settle. */
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise(r => setImmediate(r));
  };
  /** One pass, released with `sessionKey`, run to its end. */
  const pass = async (sessionKey?: Refusal) => {
    const n = passes.length + 1;
    const done = mod.bootstrapDeviceIdentityV2("u1", "r1");
    await passStarted(n);
    passes[n - 1].release(sessionKey);
    await done;
    await settle();
  };
  /** The session manager's refresh succeeded: what an armed rerun waits for. */
  const refreshed = async () => {
    manager.emit("refresh_succeeded", { jwt: "jwt", tier: 2 });
    await settle();
  };

  return { mod, passes, logs, manager, reach, passStarted, settle, pass, refreshed };
}

afterEach(() => {
  jest.resetModules();
});

const SIGN_IN: Refusal = { kind: "sign-in", reason: "no-key" };
const END_OWED: Refusal = { kind: "retire", step: "end", did: "did-kept" };

describe("rerunOnNextSession", () => {
  it("a pass the gate held up runs once more on the session's next refresh", async () => {
    for (const refusal of [SIGN_IN, END_OWED, { kind: "renew", reason: "unrecorded" } as const]) {
      const s = setup();
      await s.pass(refusal);
      expect(s.passes).toHaveLength(1);
      // MUTATION: not armed — a sign-in that lands later, or a network that
      // comes back, leaves the device without its identity until a relaunch.
      await s.refreshed();
      await s.passStarted(2);
      s.passes[1].release();
      await s.settle();
      expect(s.passes).toHaveLength(2);
      jest.resetModules();
    }
  });

  it("is not armed for a key another device took, nor for a pass that was not held up", async () => {
    const s = setup();
    // MUTATION: armed for every refusal — a refusal no refresh can change runs
    // a pass on every refresh of the session, for its whole life.
    await s.pass({ kind: "refuse", takenBy: "ios-other" });
    await s.pass();
    expect(s.manager.listenerCount("refresh_succeeded")).toBe(0);
    await s.refreshed();
    expect(s.passes).toHaveLength(2);
  });

  it("is armed after the pass: the pass's own sign-in does not run it again", async () => {
    const s = setup();
    const done = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(1);
    // The gate's sign-in, inside the pass, lands: a refresh while the pass runs.
    await s.refreshed();
    s.passes[0].release(SIGN_IN);
    await done;
    await s.settle();
    // MUTATION: armed before the pass — this refresh would run a second pass,
    // whose own sign-in runs a third: a loop of sign-ins.
    expect(s.passes).toHaveLength(1);
    await s.refreshed();
    await s.passStarted(2);
    expect(s.passes).toHaveLength(2);
  });

  it("is one-shot, with one listener however many passes were held up", async () => {
    const s = setup();
    await s.pass(SIGN_IN);
    await s.pass(SIGN_IN);
    await s.pass(END_OWED);
    // MUTATION: the armed guard dropped — three listeners, three passes per refresh.
    expect(s.manager.listenerCount("refresh_succeeded")).toBe(1);
    await s.refreshed();
    await s.passStarted(4);
    s.passes[3].release();
    await s.settle();
    // MUTATION: `on` for `once` — every later refresh runs a pass.
    await s.refreshed();
    await s.refreshed();
    expect(s.passes).toHaveLength(4);
  });

  it("once it fired, a later pass that is held up arms it again", async () => {
    const s = setup();
    await s.pass(SIGN_IN);
    await s.refreshed();
    await s.passStarted(2);
    // The rerun is held up too (the network went again).
    s.passes[1].release(END_OWED);
    await s.settle();
    // MUTATION: the guard not released when it fires — never armed again.
    expect(s.manager.listenerCount("refresh_succeeded")).toBe(1);
    await s.refreshed();
    await s.passStarted(3);
    expect(s.passes).toHaveLength(3);
  });

  it("when the session manager cannot be reached it is said, and released for a later pass", async () => {
    const s = setup();
    s.reach.fails = "the session manager did not load";
    await s.pass(SIGN_IN);
    expect(s.logs).toContainEqual({
      event: "cryptoV2.bootstrap_rerun_not_armed",
      fields: { userId: "u1", error: "the session manager did not load" },
    });
    // MUTATION: the guard kept on a failed arming — no pass ever re-arms it.
    s.reach.fails = null;
    await s.pass(SIGN_IN);
    expect(s.manager.listenerCount("refresh_succeeded")).toBe(1);
    await s.refreshed();
    await s.passStarted(3);
    expect(s.passes).toHaveLength(3);
  });
});
