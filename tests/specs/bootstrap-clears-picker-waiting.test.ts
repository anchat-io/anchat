/**
 * The account picker's "waiting" label goes when the device becomes
 * a member. A sign-out from the admission screen writes it into the device
 * account registry; the identity bootstrap pass that finds this device listed
 * by its own account's roster (`roster: "current"`) clears it, and no other
 * pass does. A clear that fails is said, and the pass ends as it would have.
 *
 * The REAL `bootstrapDeviceIdentityV2`; `ensureDeviceIdentity` answers with the
 * verdict each case names, and the registry is a recording fake.
 */

function setup(roster: string, clearFails = false) {
  const cleared: Array<{ rootId: string; waiting: unknown }> = [];
  const warned: string[] = [];
  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      info: () => undefined,
      warn: (event: string) => void warned.push(event),
      error: () => undefined,
    },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    getLocalFirstInfra: () => ({ devicePrekeySecretRepo: {} }),
  }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => ({ userId: "u1" }) },
  }));
  jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
    readDeviceInstallId: async () => "ios-x",
    mintDeviceInstallId: () => "ios-MINTED",
  }));
  jest.doMock("@/data/crypto/mnemonic/SeedStorage", () => ({
    SeedStorage: {
      loadSeed: async () => new Uint8Array(64).fill(1),
      setDeviceAccountWaiting: async (rootId: string, waiting: unknown) => {
        if (clearFails) throw new Error("registry unreadable");
        cleared.push({ rootId, waiting });
      },
    },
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
  jest.doMock("@/core/use-cases/deviceIdentity/ensureDeviceIdentity", () => ({
    ensureDeviceIdentity: async () => ({
      keysCreated: false,
      prekeyBatches: [],
      roster,
      unknownDevicesAdded: [],
    }),
  }));
  let mod!: typeof import("@/data/crypto/v2/bootstrapDeviceIdentity");
  jest.isolateModules(() => {
    mod = require("@/data/crypto/v2/bootstrapDeviceIdentity");
  });
  return { mod, cleared, warned };
}

afterEach(() => jest.resetModules());

describe("the picker's waiting label after a bootstrap pass", () => {
  it("is cleared once the account's roster lists this device", async () => {
    const t = setup("current");
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    // MUTATION: never cleared — a member still shown "Recovery in progress".
    expect(t.cleared).toEqual([{ rootId: "r1", waiting: null }]);
  });

  it.each(["missing", "no-roster", "revoked"])("is left while the roster says %s", async r => {
    const t = setup(r);
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    // MUTATION: cleared on every pass — a waiting account loses its label at sign-in.
    expect(t.cleared).toEqual([]);
  });

  it("a clear that fails is said, and the pass still ends", async () => {
    const t = setup("current", true);
    await expect(t.mod.bootstrapDeviceIdentityV2("u1", "r1")).resolves.toBeUndefined();
    expect(t.warned).toContain("cryptoV2.picker_waiting_not_cleared");
  });
});
