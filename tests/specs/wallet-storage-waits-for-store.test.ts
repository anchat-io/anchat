/**
 * The wallet's storage answers once the phone store is open.
 *
 * The SDK's provider probes its storage as it mounts and throws the probe's failure into React.
 * The account's tree mounts while the phone store is still opening (`PhoneStoreGate`), so the
 * storage's instance methods wait for the open (`afterPhoneStoreOpen`): a store that does not open
 * never reaches the wallet, and is drawn by its gate. The static helpers (account creation, the
 * erase, the launch's sweeps) read the store directly: a reset sweeps before the store opens again.
 *
 *   1. nothing reaches the store before it is open; the calls made meanwhile reach it in order,
 *      each under the namespace it was called in;
 *   2. once open, a call goes straight through;
 *   3. a store that is refused: nothing reaches it;
 *   4. the static helpers do not wait.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** The store as the wallet's storage reaches it, its open held until `open` is called. */
function launch(refuse = false) {
  const calls: string[] = [];
  let open!: () => void;
  let fail!: (e: Error) => void;
  let storage!: typeof import("@/infrastructure/sdk/PrefixedWalletStorage");
  let verdict!: typeof import("@/infrastructure/phoneStore/phoneStoreVerdict");
  const rows = new Map<string, string>([["wallet_r1:data", "d1"]]);
  jest.isolateModules(() => {
    jest.doMock("@/infrastructure/phoneStore/phoneStorage", () => ({
      __esModule: true,
      default: {
        ready: () =>
          new Promise<void>((resolve, reject) => {
            open = resolve;
            fail = reject;
          }),
        getItem: async (k: string) => (calls.push(`get ${k}`), rows.get(k) ?? null),
        setItem: async (k: string, v: string) => void (calls.push(`set ${k}`), rows.set(k, v)),
        removeItem: async (k: string) => void (calls.push(`remove ${k}`), rows.delete(k)),
        getAllKeys: async () => (calls.push("keys"), [...rows.keys()]),
        multiRemove: async (ks: string[]) => void calls.push(`multi_remove ${ks.join(",")}`),
        multiGet: async (ks: string[]) => ks.map(k => [k, rows.get(k) ?? null]),
        multiSet: async () => undefined,
      },
    }));
    /* eslint-disable @typescript-eslint/no-require-imports */
    storage = require("@/infrastructure/sdk/PrefixedWalletStorage");
    verdict = require("@/infrastructure/phoneStore/phoneStoreVerdict");
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  verdict.startPhoneStoreVerdict();
  return {
    calls,
    wallet: storage.walletStorage,
    statics: storage.PrefixedWalletStorage,
    open: () => open(),
    refuse: () => fail(Object.assign(new Error("lost"), { code: "phone_store.key_lost" })),
    refused: refuse,
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("1-2. the wallet's storage waits for the open", () => {
  it("nothing reaches the store before it is open; then in order, each in its namespace", async () => {
    const l = launch();
    l.wallet.setPrefix("r1");
    const data = l.wallet.getItem("data");
    const write = l.wallet.setItem("salt", "s");
    l.wallet.setPrefix("r2");
    const keys = l.wallet.getAllKeys();
    await flush();
    // MUTATION: read at once — the SDK's probe gets the open's failure and throws it in render.
    expect(l.calls).toEqual([]);
    l.open();
    expect(await data).toBe("d1");
    await write;
    expect(await keys).toEqual([]);
    expect(l.calls).toEqual(["get wallet_r1:data", "set wallet_r1:salt", "keys"]);
    // Open: straight through, no wait.
    l.calls.length = 0;
    void l.wallet.removeItem("salt");
    expect(l.calls).toEqual(["remove wallet_r2:salt"]);
  });

  it("a store that is refused: nothing reaches it", async () => {
    const l = launch();
    const data = l.wallet.getItem("data");
    let settled = false;
    void data.then(() => (settled = true));
    l.refuse();
    await flush();
    expect(l.calls).toEqual([]);
    expect(settled).toBe(false);
  });
});

describe("4. the static helpers do not wait", () => {
  it("they read the store directly, so a reset's sweeps run before it opens again", async () => {
    const l = launch();
    // MUTATION: the erase's helper made to wait — the reset's sweeps wait for an open that comes
    //   only after them.
    expect(await l.statics.hasWalletData("r1")).toBe(true);
    expect(l.calls).toEqual(["keys"]);
    const source = read("src/infrastructure/sdk/PrefixedWalletStorage.ts");
    const statics = source.slice(source.indexOf("static async renamePrefix("));
    expect(statics).not.toMatch(/afterPhoneStoreOpen/);
  });
});
