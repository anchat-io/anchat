/**
 * The identity bootstrap runs one pass at a time, and a call during a pass
 * gets another after it — for the LATEST caller's account.
 *
 * The bootstrap runs at launch and again whenever an admission step lands.
 * Two passes at once would both find no signed prekey and both publish one,
 * and both draw a full batch of one-time keys. A caller that arrives mid-pass
 * asked because something changed after that pass began, so it must be
 * answered by a pass that STARTS after it — never by the running one. And a
 * sign-out and sign-in during a pass leave the rerun asking for the account
 * signed in now: answering with the previous one would bootstrap an account
 * against infra that is no longer its own.
 *
 * This runs the REAL `bootstrapDeviceIdentityV2`; `ensureDeviceIdentity` is a
 * recording fake whose passes the test releases one at a time, and everything
 * native (seed storage, Keychain, the DI root) is a stub.
 */

interface Pass {
  userId: string;
  release: () => void;
}

function setup() {
  const passes: Pass[] = [];
  const seedsLoaded: string[] = [];
  const state = { userId: "u1" };
  let waiter: (() => void) | null = null;

  jest.doMock("@/infrastructure/logger", () => ({
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    getLocalFirstInfra: () => ({ devicePrekeySecretRepo: {} }),
  }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => state },
  }));
  jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
    readDeviceInstallId: async () => "ios-THIS",
    mintDeviceInstallId: () => "ios-MINTED",
  }));
  jest.doMock("@/data/crypto/mnemonic/SeedStorage", () => ({
    SeedStorage: {
      loadSeed: async (rootId: string) => {
        seedsLoaded.push(rootId);
        return new Uint8Array(64).fill(1);
      },
    },
  }));
  jest.doMock("@/data/crypto/v2/accountIdentity", () => ({
    deriveAccountIdentity: () => ({ publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) }),
  }));
  // The bootstrap signs with the account identity kept apart from the seed.
  jest.doMock("@/data/crypto/v2/accountIdentityStore", () => ({
    ...jest.requireActual("@/data/crypto/v2/accountIdentityStore"),
    loadAccountIdentity: async (rootId: string) => {
      seedsLoaded.push(rootId);
      return { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) };
    },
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
          release: () =>
            resolve({
              keysCreated: false,
              prekeyBatches: [],
              roster: "current",
              unknownDevicesAdded: [],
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

  return { mod, passes, seedsLoaded, state, passStarted };
}

afterEach(() => {
  jest.resetModules();
});

describe("bootstrapDeviceIdentityV2", () => {
  it("runs exactly one pass when nothing arrives during it", async () => {
    const s = setup();
    const done = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(1);
    s.passes[0].release();
    await done;
    expect(s.passes.map(p => p.userId)).toEqual(["u1"]);
  });

  it("answers calls made during a pass with exactly ONE more pass, started after them", async () => {
    // MUTATION: `while (bootstrapNext)` → `if (bootstrapNext)` answers the
    // joiners with the running pass: the second pass never starts.
    const s = setup();
    const first = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(1);

    const joiners = [
      s.mod.bootstrapDeviceIdentityV2("u1", "r1"),
      s.mod.bootstrapDeviceIdentityV2("u1", "r1"),
      s.mod.bootstrapDeviceIdentityV2("u1", "r1"),
    ];
    let joinersSettled = false;
    void Promise.all(joiners).then(() => (joinersSettled = true));

    s.passes[0].release();
    await s.passStarted(2);
    // The joiners are answered by the pass that started after them, not the
    // one that was running when they asked.
    await Promise.resolve();
    expect(joinersSettled).toBe(false);

    s.passes[1].release();
    await Promise.all([first, ...joiners]);
    expect(joinersSettled).toBe(true);
    expect(s.passes).toHaveLength(2);
  });

  it("runs the extra pass for the LATEST caller's account", async () => {
    // Signed out of u1 and into u3 (via u2) while u1's pass ran.
    // MUTATION: keeping the first joiner's args (`bootstrapNext ??= …`) runs
    // the rerun for u2, which is skipped as no longer signed in: u3, the
    // account signed in now, never gets its pass.
    const s = setup();
    const done = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(1);
    s.mod.bootstrapDeviceIdentityV2("u2", "r2");
    s.mod.bootstrapDeviceIdentityV2("u3", "r3");
    s.state.userId = "u3";

    s.passes[0].release();
    await s.passStarted(2);
    s.passes[1].release();
    await done;

    expect(s.passes.map(p => p.userId)).toEqual(["u1", "u3"]);
    expect(s.seedsLoaded).toEqual(["r1", "r3"]);
  });

  it("starts afresh for a call after the last pass finished", async () => {
    const s = setup();
    const a = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(1);
    s.passes[0].release();
    await a;

    const b = s.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await s.passStarted(2);
    s.passes[1].release();
    await b;
    expect(s.passes).toHaveLength(2);
  });
});
