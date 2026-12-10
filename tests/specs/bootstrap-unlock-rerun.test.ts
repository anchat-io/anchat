/**
 * The identity bootstrap's rerun at the unlock (`rerunAtUnlock`, bootstrapDeviceIdentity.ts).
 *
 * A pass that met the lock arms one more pass on the stack's `HISTORY_UNLOCKED`. The latch was
 * module-global and the stack was asked with `getLocalFirstInfra()` from inside the catch:
 *   - a stack torn down while the pass ran threw out of the catch;
 *   - the latch stayed set on a stack that was gone (its emitter never fires again), so the next
 *     account, or the same one on a rebuilt stack, never got its rerun.
 * Now the stack is asked with `tryGetLocalFirstInfra()`, and the latch is per stack and account.
 *
 * The REAL `bootstrapDeviceIdentityV2`; the account identity is locked, and the stack is a fake
 * with a real emitter the test swaps.
 */
import { EventEmitter } from "node:events";

const HISTORY_UNLOCKED = "history_unlocked";

function setup() {
  const state = { userId: "u1" as string };
  const infos: Array<{ event: string; fields: unknown }> = [];
  const warns: Array<{ event: string; fields: unknown }> = [];
  const loads: string[] = [];
  // The identity opens; a later step (the wrap key) meets the lock instead.
  const later = { locked: false };
  const stack = {
    current: null as { emitter: { on: (topic: string, cb: () => void) => () => void } } | null,
  };

  const makeStack = () => {
    const ee = new EventEmitter();
    return {
      emitter: {
        on: (topic: string, cb: () => void) => {
          ee.on(topic, cb);
          return () => ee.off(topic, cb);
        },
      },
      fire: () => ee.emit(HISTORY_UNLOCKED),
      listeners: () => ee.listenerCount(HISTORY_UNLOCKED),
    };
  };

  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      info: (event: string, fields: unknown) => infos.push({ event, fields }),
      warn: (event: string, fields: unknown) => warns.push({ event, fields }),
      error: () => undefined,
    },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    tryGetLocalFirstInfra: () => stack.current,
    getLocalFirstInfra: () => {
      if (!stack.current) throw new Error("LocalFirstInfra not initialised");
      return stack.current;
    },
  }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => state },
  }));
  jest.doMock("@/data/crypto/rng/healthCheck", () => ({ runRngHealthCheck: () => undefined }));
  // Never reached past the locked identity; mocked so the module loads under Node.
  jest.doMock("@/infrastructure/auth", () => ({ getJwtSessionManager: () => new EventEmitter() }));
  jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
    readDeviceInstallId: async () => null,
    mintDeviceInstallId: () => "ios-MINTED",
  }));
  jest.doMock("@/data/crypto/mnemonic/SeedStorage", () => ({ SeedStorage: {} }));
  jest.doMock("@/data/crypto/v2/secretStore", () => ({
    // A key under the history key, held back by the lock (`HistoryLockedError`'s code).
    getWrapKey: async () => {
      throw Object.assign(new Error("HISTORY_LOCKED: the key waits"), { code: "HISTORY_LOCKED" });
    },
    keychainDeliveryKeyStore: () => ({}),
  }));
  jest.doMock("@/data/crypto/v2/deviceLabel", () => ({ thisDeviceLabel: () => "Pixel" }));
  jest.doMock("@/data/crypto/v2/selfAccountIdentity", () => ({
    getSelfAccountPublicKey: async () => new Uint8Array(32),
    signOwnRenewal: async () => undefined,
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/reviewOwnRoster", () => ({
    reviewOwnRoster: async () => ({ verdict: { kind: "current" }, added: [] }),
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/ensureDeviceIdentity", () => ({
    ensureDeviceIdentity: async () => {
      throw new Error("not reached: the identity is locked");
    },
  }));
  jest.doMock("@/data/crypto/v2/accountIdentityStore", () => {
    const actual = jest.requireActual("@/data/crypto/v2/accountIdentityStore");
    return {
      ...actual,
      loadAccountIdentity: async (rootId: string) => {
        loads.push(rootId);
        if (later.locked) return { publicKey: new Uint8Array(32), secretKey: new Uint8Array(64) };
        throw new actual.AccountIdentityLockedError();
      },
    };
  });

  let mod!: typeof import("@/data/crypto/v2/bootstrapDeviceIdentity");
  jest.isolateModules(() => {
    mod = require("@/data/crypto/v2/bootstrapDeviceIdentity");
  });
  return { mod, state, infos, warns, loads, stack, makeStack, later };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
};

afterEach(() => {
  jest.resetModules();
});

describe("the bootstrap's rerun at the unlock", () => {
  it("a pass that met the lock runs again at the unlock, once", async () => {
    const t = setup();
    const a = t.makeStack();
    t.stack.current = a;
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    expect(a.listeners()).toBe(1);
    a.fire();
    await settle();
    expect(t.loads).toEqual(["r1", "r1", "r1"]);
  });

  it("no stack up: nothing thrown out of the catch, said by name", async () => {
    const t = setup();
    // MUTATION: `getLocalFirstInfra()` in the catch — the pass rejects instead of waiting.
    await expect(t.mod.bootstrapDeviceIdentityV2("u1", "r1")).resolves.toBeUndefined();
    expect(t.infos.map(i => i.event)).toContain("cryptoV2.unlock_rerun_unarmed");
    expect(t.warns).toEqual([]);
  });

  it("a rebuilt stack, and another account, each get their own rerun", async () => {
    const t = setup();
    const a = t.makeStack();
    t.stack.current = a;
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    expect(a.listeners()).toBe(1);

    // The stack is torn down and built again: its unlock arms on the new one.
    const b = t.makeStack();
    t.stack.current = b;
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    // MUTATION: the global latch kept — the rebuilt stack's unlock reruns nothing.
    expect(b.listeners()).toBe(1);
    expect(a.listeners()).toBe(0);

    // Another account signs in on its own stack.
    t.state.userId = "u2";
    const c = t.makeStack();
    t.stack.current = c;
    await t.mod.bootstrapDeviceIdentityV2("u2", "r2");
    expect(c.listeners()).toBe(1);
    expect(b.listeners()).toBe(0);
    // The old account's stack firing late reruns nothing for it.
    b.fire();
    await settle();
    expect(t.loads).toEqual(["r1", "r1", "r2"]);
    c.fire();
    c.fire();
    await settle();
    // One rerun for the new account, however many signals.
    expect(t.loads).toEqual(["r1", "r1", "r2", "r2"]);
  });

  it("5.11 a later step that meets the lock (a key under the history key): a wait at info, rerun at the unlock", async () => {
    const t = setup();
    t.later.locked = true;
    const a = t.makeStack();
    t.stack.current = a;
    await t.mod.bootstrapDeviceIdentityV2("u1", "r1");
    // MUTATION: the later lock said as a failure — `bootstrap_threw`, and no rerun.
    expect(t.warns).toEqual([]);
    expect(t.infos.map(i => i.event)).toContain("cryptoV2.bootstrap_waits_unlock");
    expect(a.listeners()).toBe(1);
    a.fire();
    await settle();
    expect(t.loads).toEqual(["r1", "r1"]);
  });
});
