/**
 * A removed device erases itself at once (option A) — and nothing of the account remains on the phone.
 *
 * Runs the REAL `eraseAfterRemoval`, `logoutAndForget`, walletArtifacts purge,
 * SeedStorage, pin/app-lock stores, ConnectionLayer logout, authStore and
 * LocalDb (a real SQLite FILE in a temp directory, deleted by the real
 * `wipeAccount`), over the in-memory AsyncStorage and Keychain stubs. What the
 * server would be asked — self-revoke, outbox drain, logout —
 * is a recording fake, because a removed device must not ask it.
 *
 * NOT covered here, and where it is: `eraseAccountFiles` (attachment and
 * picker copies, mocked below) has its own specs; the device-key delete
 * (`forgetDeviceKey`, mocked) is covered by device-bound-session.test.ts.
 * Another account's SDK session is NOT asserted untouched: `ConnectionLayer.
 * logout()` clears every `@network/sdk:` key, a device-wide behaviour of every
 * Forget that this change did not touch.
 *
 * The same file holds the two other ways the gateway's DEVICE_REVOKED reaches
 * the erase: a PLAIN logout that meets it in its own
 * refresh or server logout (no push device row is deleted any more,
 * so that leg is gone), and a SIGN-IN of a stored account
 * refused with it, where nobody is signed in and no infra exists.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */
import { randomBytes as nodeRandomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SDKError } from "@orama-network/orama";
import { nodeSqliteAdapter } from "../helpers/localDb";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

// Alphanumeric only: the app-lock key names sanitise anything else, and the
// "no key names the account" assertions search for these strings verbatim.
const ROOT = "rootremoved";
const USER = "userremoved";
const OTHER_ROOT = "rootother";
const OTHER_USER = "userother";
// The signed-in account's Solana address: what its session is signed in with.
const WALLET = "SoLWalletOfTheRemovedAccount111";
const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

function setup() {
  const order: string[] = [];
  const skips: string[] = [];
  const reported: string[] = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anchat-removed-"));
  let connectionLogoutServer: boolean | undefined;
  // A step the teardown can be held at, to make another request arrive in the middle of it.
  let hold: Promise<void> | null = null;
  let held: () => void = () => undefined;
  // A step AFTER the escalation point, to make a request arrive once it is decided.
  let lateHold: Promise<void> | null = null;
  let lateHeld: () => void = () => undefined;
  let lateReached: () => void = () => undefined;
  const lateReachedP = new Promise<void>(r => (lateReached = r));
  // What the gateway is made to answer in each of a plain logout's two server legs.
  let refreshAnswer: unknown = null;
  let logoutAnswer: unknown = null;
  const logs: string[] = [];
  const visible: string[] = [];
  let infraUp = false;
  // What the revocation check answers: the refusals
  // below are acted on only when it holds. It has its own specs
  // (gateway-revocation.test.ts); here it is scripted, to see what each site does
  // with its answer. The accounts it was asked about, in order.
  let revocationHolds = true;
  // Whose fault a revocation that does not hold is: a false proof (the gateway)
  // or none at all (no device of the account made the revoke).
  let revocationLie = false;
  // The phone was never a device (a stopped recovery, a denied join).
  let neverAdmitted: "join" | "recovery" | null = null;
  const judged: Array<{ address: string; rootId: string | null; userId: string | null }> = [];
  jest.doMock("@/infrastructure/auth/gatewayRevocationLive", () => ({
    judgeRefusalForAccount: async (
      _err: unknown,
      account: { address: string; rootId: string | null; userId: string | null },
    ) => {
      judged.push(account);
      return revocationHolds
        ? neverAdmitted
          ? { act: "erase", basis: "not_a_member", path: neverAdmitted }
          : { act: "erase", basis: "account_statement" }
        : revocationLie
          ? {
              act: "withhold",
              kind: "claim_does_not_hold",
              reason: "scripted",
              gatewayMisbehaving: true,
            }
          : {
              act: "withhold",
              kind: "no_statement",
              reason: "scripted",
              gatewayMisbehaving: false,
            };
    },
  }));

  jest.doMock("expo-file-system", () => ({
    documentDirectory: `${tmp}/`,
    // The account's decrypted files live under the cache: the owed-erase look names them, and a device always has one.
    cacheDirectory: `${tmp}/cache/`,
    getInfoAsync: async (p: string) => {
      try {
        return { exists: true, isDirectory: fs.statSync(p).isDirectory() };
      } catch {
        return { exists: false };
      }
    },
    makeDirectoryAsync: async (p: string) => void fs.mkdirSync(p, { recursive: true }),
    deleteAsync: async (p: string) => void fs.rmSync(p, { recursive: true, force: true }),
  }));
  jest.doMock("expo-sqlite", () => ({
    openDatabaseAsync: async (name: string, _opts: unknown, dir: string) =>
      nodeSqliteAdapter(new DatabaseSync(path.join(dir, name)), []),
  }));
  // The PIN's random salt: Node's, as pin-lock-destruct.test.ts does (expo-crypto is ESM).
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  jest.doMock("expo-router", () => ({
    router: { replace: (to: string) => order.push(`navigate:${to}`) },
  }));
  jest.doMock("@/infrastructure/auth/SessionRecoveryController", () => ({
    sessionRecoveryController: { lockWallet: () => true },
  }));
  // The infra exists only for a signed-in user: with nobody signed in the real
  // getter throws and the non-throwing one answers null.
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    tryGetLocalFirstInfra: () => (infraUp ? infra : null),
    getLocalFirstInfra: () => {
      if (!infraUp) throw new Error("[CompositionRoot] infra not initialized");
      return infra;
    },
  }));
  jest.doMock("@/infrastructure/logger", () => ({
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (msg: string) => void visible.push(msg),
    },
  }));
  jest.doMock("@/infrastructure/logger/teardownLog", () => ({
    teardownLog: {
      debug: () => undefined,
      info: (msg: string, fields?: { step?: string }) => {
        logs.push(msg);
        if (msg === "teardown.removed_skip") skips.push(fields?.step ?? "?");
      },
      warn: (msg: string) => void logs.push(msg),
      error: (msg: string) => void reported.push(msg),
    },
  }));
  jest.doMock("@/calling/state/callStore", () => ({
    clearCallStoreForAccountChange: async () => undefined,
  }));
  jest.doMock("@/calling/managers/CallManager", () => ({
    endCallsForAccountTeardown: async (userId: string) => {
      order.push(`call.end:${userId}`);
      if (hold) await hold;
    },
    endLiveCallKeepManager: async () => undefined,
  }));
  jest.doMock("@/infrastructure/auth", () => ({
    getJwtSessionManager: () => ({
      requestRefresh: async () => {
        order.push("jwt.refresh");
        if (refreshAnswer) throw refreshAnswer;
      },
    }),
  }));
  jest.doMock("@/data/crypto/keys/KeyStore", () => ({
    keyStore: { clearPersisted: async () => undefined, clearMemory: () => undefined },
  }));
  jest.doMock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: () => undefined }));
  jest.doMock("@/presentation/hooks/useConversation", () => ({
    clearConversationHeaderCache: () => undefined,
  }));
  jest.doMock("@/features/settings/services/vanishUserService", () => ({
    vanishUserAccount: async () => undefined,
  }));
  jest.doMock("@/features/settings/services/forgetSelfRevoke", () => ({
    revokeThisDeviceBeforeForget: async () => void order.push("self_revoke"),
  }));
  jest.doMock("@/features/settings/services/lapseWarnings", () => ({
    cancelLapseWarnings: async () => {
      lateReached();
      if (lateHold) await lateHold;
    },
  }));
  jest.doMock("@/features/settings/services/eraseAccountFiles", () => ({
    eraseAccountFiles: async () => undefined,
  }));
  // What waits for the vault (an owed own copy's kept upload, memos' sealed uploads): when it goes.
  jest.doMock("@/data/attachments/owedOwnCopies", () => ({
    eraseOwedOwnCopies: async () => void order.push("vault_waiting.erased"),
  }));
  jest.doMock("@/shared/presealedMemos", () => ({ erasePresealedUploads: async () => undefined }));
  // The erased account's posted notifications go with it: the OS is not here.
  jest.doMock("@/services/erasedChatNotifications", () => ({
    dismissErasedAccountNotifications: async () => void order.push("notifications.dismissed"),
  }));
  jest.doMock("@/shared/persistentCache", () => ({
    __esModule: true,
    default: { clearAll: async () => undefined },
  }));
  jest.doMock("@/shared/avatarCache", () => ({ clearAllCachedAvatars: async () => undefined }));
  // What the device-key delete was asked for, and what the phone held at that moment.
  const keyForgotten: Array<{ address: string; seedHeld: boolean }> = [];
  let forgetKeyRefused = false;
  jest.doMock("@/infrastructure/auth/deviceSessionKey", () => ({
    forgetDeviceKey: async (address: string) => {
      if (forgetKeyRefused) throw new Error("Keychain refused the delete");
      keyForgotten.push({ address, seedHeld: await SeedStorage.hasSeed(ROOT) });
    },
  }));

  let teardown!: typeof import("@/features/settings/services/accountTeardown");
  let destruct!: typeof import("@/features/auth/appLock/appLockDestruct");
  let store!: typeof import("@/state/stores/authStore");
  let notice!: typeof import("@/state/stores/removedDeviceNotice").removedDeviceNotice;
  let SeedStorage!: typeof import("@/data/crypto/mnemonic/SeedStorage").SeedStorage;
  let AsyncStorage!: {
    getItem(k: string): Promise<string | null>;
    getAllKeys(): Promise<string[]>;
    setItem(k: string, v: string): Promise<void>;
  };
  let keychain!: Map<string, string>;
  // The PIN's hardware keys (tests/stubs/anchat-device-key.js).
  let pinKeys!: Map<string, unknown>;
  let infra!: Record<string, unknown>;
  let ledger!: typeof import("@/shared/purgeLedger");
  let artifacts!: typeof import("@/features/settings/services/walletArtifacts");
  let layer!: { storage: import("@/infrastructure/sdk/AsyncStorageAdapter").AsyncStorageAdapter };
  let LocalDbCtor!: typeof import("@/infrastructure/db/LocalDb").LocalDb;
  let Emitter!: typeof import("@/infrastructure/db/changeEmitter").ChangeEmitter;
  let secrets!: {
    getWrapKey: (root: string) => Promise<unknown>;
    runRngHealthCheck: () => void;
  };
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let lockState!: typeof import("@/features/auth/appLock/clearAppLockState");
  let vanishing!: typeof import("@/shared/vanishInProgress");
  let refused!: typeof import("@/features/auth/services/refusedSignIn");
  let inFlightErrors!: typeof import("@/shared/teardownInFlightError");
  jest.isolateModules(() => {
    const { ConnectionLayer } = require("@/infrastructure/sync/connection/ConnectionLayer");
    // The SDK's own classes, from the registry the layer runs in.
    const sdk = require("@orama-network/orama") as typeof import("@orama-network/orama");
    const instance = new ConnectionLayer("https://gateway.test");
    layer = instance as unknown as typeof layer;
    (instance as unknown as { client: unknown }).client = {
      auth: {
        logout: async (opts: { server?: boolean }) => {
          connectionLogoutServer = opts.server;
          order.push(`connection.logout:${opts.server ? "server" : "local"}`);
          // The gateway, told of the logout, refuses it: the SDK clears the
          // session locally and raises a LogoutError carrying the refusal.
          if (opts.server && logoutAnswer) {
            throw new sdk.LogoutError(logoutAnswer as InstanceType<typeof sdk.SDKError>);
          }
        },
        setDeviceSigner: () => undefined,
        setAppAttestAssertion: () => undefined,
      },
    };
    jest.doMock("@/infrastructure/sync/connection", () => ({
      getConnectionLayer: () => instance,
    }));
    teardown = require("@/features/settings/services/accountTeardown");
    destruct = require("@/features/auth/appLock/appLockDestruct");
    refused = require("@/features/auth/services/refusedSignIn");
    inFlightErrors = require("@/shared/teardownInFlightError");
    store = require("@/state/stores/authStore");
    notice = require("@/state/stores/removedDeviceNotice").removedDeviceNotice;
    SeedStorage = require("@/data/crypto/mnemonic/SeedStorage").SeedStorage;
    AsyncStorage = require("@react-native-async-storage/async-storage").default;
    keychain = require("expo-secure-store").__store;
    pinKeys = require("anchat-device-key").__pinKeys;
    LocalDbCtor = require("@/infrastructure/db/LocalDb").LocalDb;
    Emitter = require("@/infrastructure/db/changeEmitter").ChangeEmitter;
    secrets = {
      getWrapKey: require("@/data/crypto/v2/secretStore").getWrapKey,
      runRngHealthCheck: require("@/data/crypto/rng/healthCheck").runRngHealthCheck,
    };
    pin = require("@/features/auth/appLock/pinLock");
    lockState = require("@/features/auth/appLock/clearAppLockState");
    vanishing = require("@/shared/vanishInProgress");
    ledger = require("@/shared/purgeLedger");
    artifacts = require("@/features/settings/services/walletArtifacts");
  });

  const dbFile = (user: string) => path.join(tmp, "profiles", user, "db.sqlite");

  /** One account's data on the phone, in every family a teardown has to reach. */
  async function seedAccount(rootId: string, userId: string, signedIn: boolean) {
    await SeedStorage.saveSeed(rootId, new Uint8Array(64).fill(3));
    // The plaintext phrase an older build wrote beside the seed: no
    // build writes it now, and every teardown still has to find it.
    keychain.set(`anchat-mnemonic-v5_${rootId}`, MNEMONIC);
    await SeedStorage.markSeedConfirmed(rootId);
    await SeedStorage.registerDeviceAccount({ rootId, userId, username: rootId } as never);
    await AsyncStorage.setItem(`anchat-fingerprint-v5_${rootId}`, "fp");
    await AsyncStorage.setItem(`wallet_${rootId}:data`, "d");
    await AsyncStorage.setItem(`wallet_${rootId}:accounts`, "a");
    await AsyncStorage.setItem(`@anchat:pending-txs:v2:${rootId}`, "[]");
    await AsyncStorage.setItem(
      `@anchat:wallet-addresses:v1:${rootId}`,
      JSON.stringify({ sol: `sol${rootId}` }),
    );
    await AsyncStorage.setItem(`@anchat:wallet-balance:v1:sol:sol${rootId}`, "1");
    // The chain's NFT cache, keyed by the same address: erased with it.
    await AsyncStorage.setItem(`@anchat:wallet-nfts:v3:sol:sol${rootId}`, "[]");
    await secrets.getWrapKey(rootId);
    // The app lock: a PIN, a duress PIN, the fail counter, settings, the origin.
    await pin.setPin(rootId, "123456", 6);
    await pin.setDuressPin(rootId, "654321");
    for (const k of ["settings", "origin"]) {
      keychain.set(`applock.${k}.${rootId}`, "{}");
    }
    keychain.set(`applock.pinfail.${rootId}`, "{}");
    // The file here is plain SQLite (the mocked expo-sqlite is node:sqlite), so the
    // spec owns the connection, key included: the keyed open has its own spec
    // (local-db-keyed-open). What this spec holds is the erase, which needs no key.
    const db = new LocalDbCtor(new Emitter(), {
      accountId: userId,
      openFn: (name, directory) =>
        require("expo-sqlite").openDatabaseAsync(name, undefined, directory),
    });
    await db.initialize();
    await db.execute(
      "INSERT INTO outbox (outbox_id, op, payload, status, idempotency_key, enqueued_at) VALUES ('o1','message.create','{}','PENDING','k1','2026-10-28T00:00:00.000Z')",
      [],
    );
    if (signedIn) {
      await SeedStorage.setActiveWallet(rootId);
      // The SDK's session for this account: jwt, deviceId, and the refresh
      // token in the Keychain.
      layer.storage.setSessionRootId(rootId);
      await layer.storage.set("jwt", "jwt-token");
      await layer.storage.set("deviceId", "device-1");
      await layer.storage.set("refreshToken", "refresh-token");
      store.authStore.setState({
        status: "authenticated",
        userId,
        rootId,
        walletAddress: signedIn ? WALLET : null,
        chainType: null,
      });
      infraUp = true;
      infra = {
        outboxRepo: {
          clearBackoffForCurrentUser: async () => {
            order.push("outbox.clearBackoff");
            return { updated: 0 };
          },
        },
        outboxFlusher: {
          flushAndWait: async () => {
            order.push("outbox.drain");
            return { drained: true, leftover: 0 };
          },
          stop: async () => void order.push("outbox.stop"),
        },
        // No gateway behind this device: the teardown's presence goodbye has no
        // open connection to be said on and is skipped at once.
        selfUserId: () => userId,
        rpc: {
          stop: async () => void order.push("rpc.stop"),
          getConnectionState: () => "disconnected",
        },
        syncEngine: { stop: async () => void order.push("sync.stop") },
        quiesce: async () => void order.push("quiesce"),
        db: {
          execute: (sql: string, args: unknown[]) => db.execute(sql, args as never),
          wipeAccount: async () => {
            order.push("wipeAccount");
            await db.wipeAccount();
          },
        },
      };
    }
    return db;
  }

  /** Every key and value on the phone that names this account. */
  async function leftovers(...needles: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const k of await AsyncStorage.getAllKeys()) {
      const v = (await AsyncStorage.getItem(k)) ?? "";
      if (needles.some(n => k.includes(n) || v.includes(n))) found.push(`async:${k}`);
    }
    for (const [k, v] of keychain) {
      if (needles.some(n => k.includes(n) || v.includes(n))) found.push(`keychain:${k}`);
    }
    return found;
  }

  return {
    pinKeys,
    order,
    skips,
    reported,
    isTeardownInFlight: (err: unknown) => inFlightErrors.isTeardownInFlight(err),
    logs,
    visible,
    tmp,
    get connectionLogoutServer() {
      return connectionLogoutServer;
    },
    teardown,
    destruct,
    store,
    notice,
    SeedStorage,
    AsyncStorage,
    keychain,
    pin,
    lockState,
    vanishing,
    dbFile,
    ledger,
    artifacts,
    // The fake infra the signed-in account runs on, for a test to break a step of.
    get infra() {
      return infra as { db: { wipeAccount: () => Promise<void> } };
    },
    seedAccount,
    leftovers,
    beforeAll: () => secrets.runRngHealthCheck(),
    holdTeardown: () => {
      hold = new Promise<void>(r => (held = r));
    },
    releaseTeardown: () => held(),
    // Held once the run has passed its escalation point (the lapse warnings step).
    holdLate: () => {
      lateHold = new Promise<void>(r => (lateHeld = r));
    },
    lateReached: lateReachedP,
    releaseLate: () => lateHeld(),
    // What the gateway answers in each server leg of a plain logout.
    judged,
    /** The gateway's revocation does not hold up: nothing proves the account removed this phone. */
    /** The refusal holds for a phone that was never a device of the account. */
    neverAdmittedOn: (path: "join" | "recovery") => {
      neverAdmitted = path;
    },
    revocationDoesNotHold: (opts: { lie?: boolean } = {}) => {
      revocationHolds = false;
      revocationLie = opts.lie === true;
    },
    keyForgotten,
    refuseKeyDelete: () => {
      forgetKeyRefused = true;
    },
    refreshRefused: (err: unknown) => {
      refreshAnswer = err;
    },
    logoutRefused: (err: unknown) => {
      logoutAnswer = err;
    },
    removal: (over: Record<string, unknown> = {}) =>
      teardown.logoutAndForget({
        forgetSeed: true,
        removed: { rootId: ROOT },
        userId: USER,
        silent: true,
        lockWallet: () => undefined,
        ...over,
      }),
    forget: () =>
      teardown.logoutAndForget({
        forgetSeed: true,
        userId: USER,
        silent: true,
        lockWallet: () => undefined,
      }),
    /** Settings → Log out: a PLAIN logout, which keeps the seed unless it meets the refusal. */
    plainLogout: (over: { userId?: string | null; navigate?: () => void } = {}) =>
      teardown.logoutAndForget({
        forgetSeed: false,
        userId: "userId" in over ? (over.userId ?? null) : USER,
        lockWallet: () => undefined,
        navigate: over.navigate ?? (() => void order.push("navigate:/login")),
      }),
    /** A sign-in of the account refused with `err` (useAuthFlow handleAuthenticate's catch). */
    refusedSignIn: (err: unknown, rootId = ROOT) =>
      refused.eraseAccountRefusedAsRemoved(err, rootId, { address: WALLET, userId: null }),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

let current: ReturnType<typeof setup> | null = null;
function start() {
  current = setup();
  current.beforeAll();
  return current;
}

afterEach(() => {
  current?.cleanup();
  current = null;
  jest.resetModules();
});

describe("a removed device's teardown", () => {
  it("skips the self-revoke, the outbox drain, the push topic clear, the JWT refresh and the server logout", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.removal();

    // MUTATION: `removed` ignored — each of these runs, and a removed device
    // waits 5 s on `forget.self_revoke_failed timed out` and logs a 401.
    for (const ran of ["self_revoke", "outbox.drain", "jwt.refresh"]) {
      expect(t.order).not.toContain(ran);
    }
    expect(t.order).not.toContain("connection.logout:server");
    // Each skip said once, as what it is — and none reported as a failure.
    expect([...t.skips].sort()).toEqual(
      [
        // A removed device cannot put to the account's index; the Forget's flush of
        // owed index entries is skipped as a removed device's step, never a failure.
        "index_flush",
        "jwt_refresh",
        "outbox_drain",
        "push_topic_clear",
        "self_revoke",
        "server_logout",
      ].sort(),
    );
    expect(t.reported).toEqual([]);
  });

  it("still clears the session's tokens on this device, telling the gateway nothing", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.removal();

    expect(t.order).toContain("connection.logout:local");
    expect(t.connectionLogoutServer).toBe(false);
  });

  it("runs everything else as Forget does, in Forget's order, the call end first", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.removal();

    // What waits for the vault goes first, before any leg (it holds no network), then the call.
    expect(t.order.slice(0, 2)).toEqual(["vault_waiting.erased", `call.end:${USER}`]);
    const at = (s: string) => t.order.indexOf(s);
    expect(at("rpc.stop")).toBeGreaterThan(at(`call.end:${USER}`));
    expect(at("outbox.stop")).toBeGreaterThan(at("rpc.stop"));
    expect(at("sync.stop")).toBeGreaterThan(at("outbox.stop"));
    expect(at("wipeAccount")).toBeGreaterThan(at("sync.stop"));
    // The stack's background work ended before the wipe closes the
    // database. MUTATION: the quiesce call dropped from accountTeardown.
    expect(at("quiesce")).toBeGreaterThan(at("sync.stop"));
    expect(at("wipeAccount")).toBeGreaterThan(at("quiesce"));
  });

  it("lowers the logout gate when it is done", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.removal();

    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
  });

  it("a Forget whose wipe never returns (the process dies in it) leaves the purge armed, and the next launch finishes it", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    // The native close crashing under a writer that outlived the quiesce budget:
    // the wipe is entered and never comes back, and nothing after it runs.
    let entered!: () => void;
    const inWipe = new Promise<void>(resolve => (entered = resolve));
    t.infra.db.wipeAccount = () => {
      entered();
      return new Promise<void>(() => undefined);
    };

    void t.forget();
    await inWipe;

    // The session is already gone from storage, and the seed is still there:
    // without the ledger this is a sessionless account nothing would ever finish.
    // MUTATION: the purge not armed before the quiesce — the ledger is empty.
    expect(await t.ledger.listPendingPurges()).toEqual([ROOT]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);

    // The next launch / foreground.
    await t.artifacts.retryPendingPurges();

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).not.toContain(ROOT);
    expect(await t.ledger.listPendingPurges()).toEqual([]);
  });

  it("a Forget that is NOT removed still does all of it (the skips belong to `removed`)", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.forget();

    expect(t.order).toEqual(
      expect.arrayContaining([
        "jwt.refresh",
        "self_revoke",
        "outbox.drain",
        "connection.logout:server",
        "wipeAccount",
      ]),
    );
    expect(t.skips).toEqual([]);
  });

  it("refuses a removal that is not an erase", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await expect(t.removal({ forgetSeed: false })).rejects.toThrow(/forgetSeed only/);
    expect(t.order).toEqual([]);
    expect(t.store.authStore.getState().userId).toBe(USER);
  });

  it.each([
    ["another account", { userId: "someoneelse" }],
    ["another root on the same user", { removed: { rootId: "someotherroot" } }],
  ])("refuses a removal established for %s", async (_name, over) => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    // MUTATION: no account check, or userId alone — the account switched in
    // meanwhile is erased for another account's removal.
    await expect(t.removal(over)).rejects.toThrow(/not the one this removal is for/);
    expect(t.order).toEqual([]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
  });
});

describe("nothing of the account remains", () => {
  it("leaves no key, value, file or pointer naming the account, and another account untouched", async () => {
    const t = start();
    await t.seedAccount(OTHER_ROOT, OTHER_USER, false);
    await t.seedAccount(ROOT, USER, true);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(await t.SeedStorage.getActiveWallet()).toBe(ROOT);
    // What the sweep has to find, so an empty result means something.
    expect((await t.leftovers(ROOT, USER)).length).toBeGreaterThan(10);

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    // MUTATION: any family left out of the wipe — seed, mnemonic, wrap key,
    // fingerprint, confirmation, SDK data, address and balance caches, pending
    // sends, the SDK session, the app lock, the picker entry, the pointer.
    expect(await t.leftovers(ROOT, USER)).toEqual([]);
    expect(await t.SeedStorage.getActiveWallet()).not.toBe(ROOT);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([OTHER_ROOT]);
    // The real wipeAccount removed the file and its directory.
    expect(fs.existsSync(t.dbFile(USER))).toBe(false);
    expect(fs.existsSync(path.dirname(t.dbFile(USER)))).toBe(false);
    expect(t.store.authStore.getState().userId).toBeNull();
    expect(await t.AsyncStorage.getItem("@anchat:auth_state")).toBeNull();

    // The other account is all still there.
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
    expect(await t.SeedStorage.isSeedConfirmed(OTHER_ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(OTHER_USER))).toBe(true);
    for (const key of [
      `wallet_${OTHER_ROOT}:data`,
      `@anchat:pending-txs:v2:${OTHER_ROOT}`,
      `anchat-fingerprint-v5_${OTHER_ROOT}`,
    ]) {
      expect(await t.AsyncStorage.getItem(key)).not.toBeNull();
    }
    for (const key of [
      `applock.pin.${OTHER_ROOT}`,
      `applock.duress.${OTHER_ROOT}`,
      `applock.settings.${OTHER_ROOT}`,
      `applock.origin.${OTHER_ROOT}`,
      `applock.pinfail.${OTHER_ROOT}`,
    ]) {
      expect(t.keychain.has(key)).toBe(true);
    }
    // The unsent write was not drained.
    expect(t.order).not.toContain("outbox.drain");
  });

  it("leaves the notice for the login screen once it ran", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    expect(t.notice.get()).toBe("removed");
    // Under its teardown cover the way to /login is held, not replaced (F2b,
    // navigateAfterTeardown): the tree is unmounted there, and the fresh Stack lands on
    // /login itself once the cover drops.
    expect(t.order).not.toContain("navigate:/login");
  });
});

describe("the app lock is cleared only once the erase is committed", () => {
  it("a removal refused for an account switched meanwhile leaves the app lock intact", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    // The refresh that started the erase was for this root; ROOT is signed in now.
    await t.pin.setPin("rootswitched", "111111", 6);

    await expect(t.destruct.eraseAfterRemoval("rootswitched", USER)).rejects.toThrow(
      /not the one this removal is for/,
    );

    // MUTATION: `clearAllAppLockState` before `logoutAndForget`, as an earlier version did —
    // the lock of the account the removal named is gone though nothing was
    // erased, and the account stays open to whoever holds the phone.
    expect(t.keychain.has("applock.pin.rootswitched")).toBe(true);
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);
    expect(t.keychain.has(`applock.duress.${ROOT}`)).toBe(true);
    expect(t.keychain.has(`applock.settings.${ROOT}`)).toBe(true);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.notice.get()).toBeNull();
  });

  it("a removal that conflicts with a plain logout in flight leaves it intact too", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const plain = t.teardown.logoutAndForget({
      forgetSeed: false,
      userId: USER,
      lockWallet: () => undefined,
    });
    await new Promise(r => setTimeout(r, 20));

    await expect(t.destruct.eraseAfterRemoval(ROOT, USER)).rejects.toThrow(
      /refusing a conflicting/,
    );

    t.releaseTeardown();
    await plain;
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);
    expect(t.notice.get()).toBeNull();
  });

  it("clears it when the erase runs", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    expect([...t.pinKeys.keys()].filter(a => a.split(".")[2] === ROOT)).toHaveLength(2);

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    for (const k of ["pin", "duress", "settings", "origin", "pinfail"]) {
      expect(t.keychain.has(`applock.${k}.${ROOT}`)).toBe(false);
    }
    // The PIN's hardware keys go with the records.
    expect([...t.pinKeys.keys()].filter(a => a.split(".")[2] === ROOT)).toEqual([]);
  });
});

describe("the notice only follows a removal that RAN", () => {
  it("a removal that joins a duress Forget says nothing, and reports that it joined", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const duress = t.forget(); // the duress path: silent Forget of the same account
    await new Promise(r => setTimeout(r, 20));

    const removal = t.destruct.eraseAfterRemoval(ROOT, USER);
    t.releaseTeardown();
    await Promise.all([duress, removal]);

    // MUTATION: the notice shown whatever the outcome — whoever holds the phone
    // learns that what they saw was a removal and not a duress wipe.
    expect(t.notice.get()).toBeNull();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
  });

  it("a removal that joins a vanish erase says nothing", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const vanish = t.teardown.eraseVanishedAccountHere({
      userId: USER,
      rootId: ROOT,
      silent: true,
      lockWallet: () => undefined,
    });
    await new Promise(r => setTimeout(r, 20));

    const removal = t.destruct.eraseAfterRemoval(ROOT, USER);
    t.releaseTeardown();
    await Promise.all([vanish, removal]);

    expect(t.notice.get()).toBeNull();
  });

  it("logoutAndForget tells the caller whether it ran or joined", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const first = t.removal();
    await new Promise(r => setTimeout(r, 20));
    const second = t.removal();
    t.releaseTeardown();

    expect(await first).toBe("ran");
    expect(await second).toBe("joined");
  });

  it("a removal arriving after the session is cleared, before the gate lowers, joins instead of throwing", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    const running = t.forget();
    // The teardown clears the session, then waits out the navigator before it
    // lowers its gate: the store is empty and the teardown still in flight.
    for (let i = 0; i < 400 && t.store.authStore.getState().userId !== null; i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(t.store.authStore.getState().userId).toBeNull();
    expect(t.store.authStore.getIsLoggingOut()).toBe(true);

    // MUTATION: the account check before the join — refused for an account that is gone.
    expect(await t.removal()).toBe("joined");
    await running;
  });
});

// The gateway's answer to a revoked device, as the SDK raises it (403 DEVICE_REVOKED).
const revoked = () =>
  SDKError.fromResponse(403, { error: "device revoked", code: "DEVICE_REVOKED" });

describe("a plain logout that meets DEVICE_REVOKED ends as the removal erase", () => {
  it("refused at its own refresh: the seed, the picker entry and the data go, and the notice is set once", async () => {
    const t = start();
    await t.seedAccount(OTHER_ROOT, OTHER_USER, false);
    await t.seedAccount(ROOT, USER, true);
    let told = 0;
    t.notice.subscribe(() => void told++);
    t.refreshRefused(revoked());

    await t.plainLogout();
    // An erase from the refusal on: what waits for the vault goes at once, before the legs left.
    // MUTATION: not erased at the escalation — it waits for the wipe's place.
    expect(t.order.indexOf("vault_waiting.erased")).toBeGreaterThan(-1);
    expect(t.order.indexOf("vault_waiting.erased")).toBeLessThan(
      t.order.indexOf("connection.logout:local"),
    );

    // MUTATION: the escalation removed — the logout finishes and leaves the seed
    // and the picker entry on a device its account removed.
    expect(await t.leftovers(ROOT, USER)).toEqual([]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([OTHER_ROOT]);
    expect(fs.existsSync(t.dbFile(USER))).toBe(false);
    for (const k of ["pin", "duress", "settings", "origin", "pinfail"]) {
      expect(t.keychain.has(`applock.${k}.${ROOT}`)).toBe(false);
    }
    // Told once, to whoever holds the phone when it is done.
    expect(t.notice.get()).toBe("removed");
    expect(told).toBe(1);
    expect(t.store.authStore.getState().userId).toBeNull();
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
    expect(t.order).toContain("navigate:/login");
    // The other account is untouched.
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(OTHER_USER))).toBe(true);
  });

  it("spares the legs behind a refused refresh: a removed device is not asked, and does not wait", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());

    await t.plainLogout();

    // MUTATION: the escalation decided after the legs, not after each — the
    // server logout is made and refused.
    for (const ran of ["self_revoke", "outbox.drain"]) {
      expect(t.order).not.toContain(ran);
    }
    expect(t.order).not.toContain("connection.logout:server");
    expect(t.connectionLogoutServer).toBe(false);
    expect(t.skips).toEqual(
      expect.arrayContaining(["self_revoke", "outbox_drain", "server_logout"]),
    );
    expect(t.reported).toEqual([]);
  });

  it("refused at its server logout: erased, with the gateway told once", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.logoutRefused(revoked());

    await t.plainLogout();

    // MUTATION: the callback ConnectionLayer.logout raises not read.
    expect(t.order.filter(o => o === "connection.logout:server")).toHaveLength(1);
    expect(await t.leftovers(ROOT, USER)).toEqual([]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(t.notice.get()).toBe("removed");
  });

  it.each([
    ["a transient gateway failure", () => SDKError.fromResponse(503, { code: "AUTH_UNAVAILABLE" })],
    ["a refused sign-in", () => SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" })],
    ["a signature refusal", () => SDKError.fromResponse(401, { code: "AUTH_SIGNATURE_INVALID" })],
    [
      "DEVICE_REVOKED of another status",
      () => SDKError.fromResponse(401, { code: "DEVICE_REVOKED" }),
    ],
    ["a failure with no status", () => new Error("DEVICE_REVOKED")],
  ])("%s at the refresh: signed out, the seed kept", async (_name, make) => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(make());

    await t.plainLogout();

    // MUTATION: every failed refresh (or a DEVICE_REVOKED of any status) taken
    // for a removal — a gateway restart erases the account. Two facts, kept apart.
    expect(t.store.authStore.getState().userId).toBeNull();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([ROOT]);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);
    expect(t.notice.get()).toBeNull();
    // The server legs ran as they always do.
    expect(t.order).toEqual(expect.arrayContaining(["connection.logout:server"]));
    expect(t.logs).not.toContain("logout.device_revoked_erasing");
  });

  it("a server logout refused with another 403 keeps the seed too", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.logoutRefused(SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" }));

    await t.plainLogout();

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.notice.get()).toBeNull();
  });
});

describe("what already erases is not erased again", () => {
  it("a Forget that meets DEVICE_REVOKED at its refresh erases once, and says nothing", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());

    await t.forget();

    // MUTATION: the escalation not guarded by `forgetSeed` — the Forget becomes
    // a second erase, the wipe runs twice, and a duress Forget shows a notice.
    expect(t.order.filter(o => o === "wipeAccount")).toHaveLength(1);
    expect(t.order.filter(o => o === "connection.logout:server")).toHaveLength(1);
    expect(t.logs).not.toContain("logout.device_revoked_erasing");
    expect(t.notice.get()).toBeNull();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
  });

  it("a Forget asked for once the logout became the erase joins it instead of being refused", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    t.holdLate();
    const plain = t.plainLogout();
    await t.lateReached;

    // The run is past its escalation point: it IS a Forget now.
    const forget = t.forget();
    t.releaseLate();

    // MUTATION: the in-flight entry still saying "plain" — refused as conflicting.
    expect(await forget).toBe("joined");
    await plain;
    expect(t.order.filter(o => o === "wipeAccount")).toHaveLength(1);
  });
});

describe("a phone never admitted is never told its phrase may be exposed", () => {
  it("a logout that meets the refusal of a stopped recovery erases, and the notice says it was not added", async () => {
    // After its recovery was stopped, choosing another account erased the
    // phone and the login screen said "someone else has your recovery phrase".
    // MUTATION: the escalation's `{ rootId }` without `neverAdmitted` — the removal notice.
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.neverAdmittedOn("recovery");
    t.refreshRefused(revoked());
    await t.plainLogout();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(t.notice.get()).toBe("not-admitted");
  });

  it("a sign-in refused for a denied join erases, and the notice says it was not added", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    t.neverAdmittedOn("join");
    await expect(t.refusedSignIn(revoked())).resolves.toBe("erased");
    // MUTATION: `eraseAfterRefusedSignIn` called without the basis — the removal notice.
    expect(t.notice.get()).toBe("not-admitted");
  });

  it("the not-admitted notice carries no warning about the recovery phrase", () => {
    const { REMOVED_DEVICE_COPY } =
      require("@/features/auth/components/removedDeviceCopy") as typeof import("@/features/auth/components/removedDeviceCopy");
    // MUTATION: one copy for both — a phone the account turned away is told it is compromised.
    expect(REMOVED_DEVICE_COPY["not-admitted"].warning).toBeNull();
    expect(JSON.stringify(REMOVED_DEVICE_COPY["not-admitted"])).not.toMatch(
      /recovery phrase\. Treat/,
    );
    expect(REMOVED_DEVICE_COPY.removed.warning).toMatch(/someone else has your recovery phrase/);
  });
});

describe("a sign-in refused as a revoked device erases the account", () => {
  it("erases the stored account with nobody signed in, tells the login screen, and calls no server", async () => {
    const t = start();
    await t.seedAccount(OTHER_ROOT, OTHER_USER, false);
    await t.seedAccount(ROOT, USER, false);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(t.store.authStore.getState().userId).toBeNull();

    await expect(t.refusedSignIn(revoked())).resolves.toBe("erased");

    // MUTATION: the refusal not escalated — the seed stays for the picker and
    // the person is told to remove it by hand.
    expect(await t.leftovers(ROOT, USER)).toEqual([]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([OTHER_ROOT]);
    // The database, found by the registry's id: no infra exists to wipe it through.
    expect(fs.existsSync(t.dbFile(USER))).toBe(false);
    expect(fs.existsSync(path.dirname(t.dbFile(USER)))).toBe(false);
    for (const k of ["pin", "duress", "settings", "origin", "pinfail"]) {
      expect(t.keychain.has(`applock.${k}.${ROOT}`)).toBe(false);
    }
    expect(t.notice.get()).toBe("removed");
    expect(t.reported).toEqual([]);
    // Nothing runs signed out, so nothing is stopped and nothing reports a stop that failed.
    expect(t.logs).not.toContain("logout.quiesce_writers_failed");
    for (const asked of ["jwt.refresh", "self_revoke", "outbox.drain"]) {
      expect(t.order).not.toContain(asked);
    }
    expect(t.order).not.toContain("connection.logout:server");
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
    // The other account is all still there.
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(OTHER_USER))).toBe(true);
    expect(t.keychain.has(`applock.pin.${OTHER_ROOT}`)).toBe(true);
  });

  it.each([
    ["SIGN_IN_CLOSED", () => SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" })],
    ["NAMESPACE_NOT_OWNED", () => SDKError.fromResponse(403, { code: "NAMESPACE_NOT_OWNED" })],
    ["DEVICE_REVOKED with a 401", () => SDKError.fromResponse(401, { code: "DEVICE_REVOKED" })],
    ["DEVICE_REVOKED with a 500", () => SDKError.fromResponse(500, { code: "DEVICE_REVOKED" })],
    ["a failure with no status", () => new Error("DEVICE_REVOKED")],
  ])("%s erases nothing and leaves the failure to the caller", async (_name, make) => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);

    // MUTATION: every definitive refusal erased — a closed sign-in takes the seed
    // of an account nobody removed anything from.
    await expect(t.refusedSignIn(make())).resolves.toBe("not_removed");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([ROOT]);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(t.notice.get()).toBeNull();
    expect(t.order).toEqual([]);
  });

  it("an account the registry does not list (a recovery phrase restored) is erased by its root", async () => {
    const t = start();
    await t.SeedStorage.saveSeed(ROOT, new Uint8Array(64).fill(3));
    t.keychain.set(`anchat-mnemonic-v5_${ROOT}`, MNEMONIC); // an older build's leftover
    // What the restore flow records before it signs in.
    t.store.authStore.setState({
      status: "unauthenticated",
      userId: null,
      rootId: ROOT,
      walletAddress: null,
      chainType: null,
    });

    await expect(t.refusedSignIn(revoked())).resolves.toBe("erased");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(t.notice.get()).toBe("removed");
    expect(t.reported).toEqual([]);
  });

  it("is refused while an account is signed in, and says so where a release build can see it", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    // MUTATION: the signed-out guard removed — the erase tears down the
    // connection and the infra under the account that is signed in.
    await expect(t.refusedSignIn(revoked())).resolves.toBe("erase_failed");

    expect(t.visible).toEqual(["removal.sign_in_erase_failed"]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.store.authStore.getState().userId).toBe(USER);
    expect(t.notice.get()).toBeNull();
  });

  it("is refused for a root other than the one the sign-in flow recorded", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    await t.seedAccount(OTHER_ROOT, OTHER_USER, false);
    t.store.authStore.setState({
      status: "unauthenticated",
      userId: null,
      rootId: OTHER_ROOT,
      walletAddress: null,
      chainType: null,
    });

    await expect(t.refusedSignIn(revoked(), ROOT)).resolves.toBe("erase_failed");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
  });

  it("an unreadable registry is a failed erase, never 'no account'", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    await t.AsyncStorage.setItem("anchat-device-accounts-v5", "{not json");

    await expect(t.refusedSignIn(revoked())).resolves.toBe("erase_failed");

    // MUTATION: the lenient registry read — an unreadable registry reads as
    // "no id", and the erase goes on without the database.
    expect(t.visible).toEqual(["removal.sign_in_erase_failed"]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
  });
});

const unlisted = async (t: ReturnType<typeof start>, rootId: string) => {
  // An account the registry does not list: a recovery phrase restored on a phone
  // that never held it. No user id anywhere, so `userId` is null.
  await t.SeedStorage.saveSeed(rootId, new Uint8Array(64).fill(3));
  t.keychain.set(`anchat-mnemonic-v5_${rootId}`, MNEMONIC); // an older build's leftover
};

describe("a removal joins only the teardown of ITS account", () => {
  it("two signed-out erases with no user id: the second, for another root, is refused, not 'joined'", async () => {
    const t = start();
    await unlisted(t, ROOT);
    await unlisted(t, OTHER_ROOT);
    t.holdTeardown();
    const first = t.refusedSignIn(revoked(), ROOT);
    await new Promise(r => setTimeout(r, 20));

    const second = await t.refusedSignIn(revoked(), OTHER_ROOT);

    // MUTATION: the join compares `userId` alone — null equals null, the second
    // reports "erased" while OTHER_ROOT's seed stays, and nothing is logged.
    expect(second).toBe("erase_failed");
    expect(t.visible).toEqual(["removal.sign_in_erase_failed"]);
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);

    t.releaseTeardown();
    await expect(first).resolves.toBe("erased");
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
  });

  it("a second request for the SAME root joins the running erase", async () => {
    const t = start();
    await unlisted(t, ROOT);
    t.holdTeardown();
    const first = t.refusedSignIn(revoked(), ROOT);
    await new Promise(r => setTimeout(r, 20));

    const second = t.refusedSignIn(revoked(), ROOT);
    t.releaseTeardown();

    await expect(Promise.all([first, second])).resolves.toEqual(["erased", "erased"]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(t.visible).toEqual([]);
  });

  it("a signed-out erase is refused while a logout with no user id runs", async () => {
    const t = start();
    await unlisted(t, ROOT);
    t.holdTeardown();
    const logout = t.plainLogout({ userId: null });
    await new Promise(r => setTimeout(r, 20));

    // Not 'joined': a plain logout of nobody does not erase the account the refusal names.
    await expect(t.refusedSignIn(revoked(), ROOT)).resolves.toBe("erase_failed");

    t.releaseTeardown();
    await logout;
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
  });

  it("a conflict is a TeardownInFlightError, a fact apart from a failure", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const plain = t.plainLogout();
    await new Promise(r => setTimeout(r, 20));

    const refused = await t.destruct.eraseAfterRemoval(ROOT, USER).catch(e => e);

    // MUTATION: a plain Error — the gateway's erase logs a defect for it.
    expect(t.isTeardownInFlight(refused)).toBe(true);
    t.releaseTeardown();
    await plain;
  });
});

describe("the removal notice is never shown to a silent caller", () => {
  it("a duress Forget that joins a logout that already escalated leaves no notice", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    t.holdLate();
    const plain = t.plainLogout();
    await t.lateReached;

    const duress = t.forget();
    t.releaseLate();
    await Promise.all([plain, duress]);

    // MUTATION: the notice shown whoever joined — the duress holder learns the
    // wipe they saw was a removal (appLockDestruct).
    expect(t.notice.get()).toBeNull();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
  });

  it("a verified-vanish erase that joins it leaves no notice either", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    t.holdLate();
    const plain = t.plainLogout();
    await t.lateReached;

    const vanish = t.teardown.eraseVanishedAccountHere({
      userId: USER,
      rootId: ROOT,
      silent: true,
      lockWallet: () => undefined,
    });
    t.releaseLate();
    await Promise.all([plain, vanish]);

    expect(t.notice.get()).toBeNull();
  });

  it("a duress Forget that joins a removal erase leaves no notice", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.holdTeardown();
    const removal = t.destruct.eraseAfterRemoval(ROOT, USER);
    await new Promise(r => setTimeout(r, 20));

    const duress = t.forget();
    t.releaseTeardown();
    await Promise.all([removal, duress]);

    expect(t.notice.get()).toBeNull();
  });

  it("a caller that is NOT silent joining changes nothing: the notice is shown", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    t.holdLate();
    const plain = t.plainLogout();
    await t.lateReached;

    // Another logout button press: not silent.
    const again = t.plainLogout();
    t.releaseLate();
    await expect(again).resolves.toBe("joined");
    await plain;

    expect(t.notice.get()).toBe("removed");
  });
});

describe("an escalated logout that fails later is reported, and tells nobody it erased", () => {
  it("logs through the release logger, leaves the seed, shows no notice, and still ends signed out", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    jest.spyOn(t.store.authStore, "clearPersistedSession").mockRejectedValue(new Error("disk"));

    await expect(t.plainLogout()).rejects.toThrow("disk");

    // MUTATION: the failure on the development log only, or the notice shown
    // regardless — the person is told an erase happened that did not.
    expect(t.visible).toEqual(["removal.escalated_erase_failed"]);
    expect(t.notice.get()).toBeNull();
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.store.authStore.getState().userId).toBeNull();
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
  });

  it("a plain logout that was never a removal reports nothing of the kind when it fails", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t
      .plainLogout({
        navigate: () => {
          throw new Error("route");
        },
      })
      .catch(() => undefined);

    expect(t.visible).toEqual([]);
  });
});

describe("a logout that meets the refusal with no account to erase says so", () => {
  it("reports removal.met_in_logout_not_erased and keeps the seed: it cannot name whose it is", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());

    await t.plainLogout({ userId: null });

    // MUTATION: the branch removed — the run erases on a user id it does not
    // have, or says nothing while the seed stays.
    expect(t.visible).toContain("removal.met_in_logout_not_erased");
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.notice.get()).toBeNull();
    expect(t.logs).not.toContain("logout.device_revoked_erasing");
  });
});

describe("an app lock that cannot be cleared is reported in development builds only", () => {
  // A release build once logged these. The stealth rule outranks that: the wipe path, which every duress Forget and vanish runs, writes
  // nothing a release build could be made to show; the pending clear is retried at
  // the next lock resolve whether or not a line is read.
  it("in an escalated logout, and the erase goes on", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    t.refreshRefused(revoked());
    jest.spyOn(t.pin, "clearPin").mockRejectedValue(new Error("keychain locked"));

    await t.plainLogout();

    // MUTATION: the failure on the release-visible logger — the duress path then
    // writes a line saying a lock clear was deferred or refused.
    expect(t.visible).toEqual([]);
    expect(t.reported).toContain("appLock.pending_clear_entry_failed");
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
  });

  it("in a removal erase, after the account is gone", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    jest.spyOn(t.pin, "clearPin").mockRejectedValue(new Error("keychain locked"));

    await t.destruct.eraseAfterRemoval(ROOT, USER);

    expect(t.visible).toEqual([]);
    expect(t.reported).toContain("teardown.before_erase_failed");
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
  });
});

describe("the app lock goes with the account, inside the teardown, for every caller", () => {
  // Settings' Logout & Forget and the two gates call logoutAndForget with nothing
  // of their own: the teardown records the clear when it commits and pays it when
  // the account is gone, so no caller carries (or forgets) a copy.
  it("a plain Logout & Forget leaves no lock state of the account", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);

    await t.forget();

    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(false);
    expect(t.keychain.has(`applock.duress.${ROOT}`)).toBe(false);
    expect(t.keychain.has(`applock.settings.${ROOT}`)).toBe(false);
    expect(t.keychain.has(`applock.origin.${ROOT}`)).toBe(false);
    expect(t.keychain.has(`applock.pinfail.${ROOT}`)).toBe(false);
    expect(t.keychain.has("applock.pending_clear")).toBe(false);
    expect(await t.leftovers(ROOT, USER)).toEqual([]);
  });

  it("a plain logout (the seed stays) keeps the lock", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.plainLogout();

    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);
    expect(t.keychain.has("applock.pending_clear")).toBe(false);
  });

  it("a Forget that fails part-way keeps the lock and owes its clear; the next resolve pays it once the account is gone", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);
    jest.spyOn(t.store.authStore, "clearPersistedSession").mockRejectedValue(new Error("disk"));

    await expect(t.forget()).rejects.toThrow("disk");

    // The seed and the picker entry are still there: the account is, so its lock is.
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);
    expect(t.keychain.get("applock.pending_clear")).toBe(JSON.stringify([ROOT]));
    await t.lockState.finishPendingLockClears();
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(true);

    // The pending purge (or anything else) removes the account.
    await t.SeedStorage.removeDeviceAccount(ROOT);
    await t.lockState.finishPendingLockClears();
    expect(t.keychain.has(`applock.pin.${ROOT}`)).toBe(false);
    expect(t.keychain.has("applock.pending_clear")).toBe(false);
  });

  it("the duress Forget writes nothing a release build could show", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await t.destruct.forgetDeviceAccount(ROOT, USER);

    expect(t.visible).toEqual([]);
  });
});

// The gateway's word is checked before the account
// goes. A refusal as a revoked device that does NOT hold is withheld in every
// place that used to erase on it — and never taken for the gateway's failure to
// erase, which is a different fact.
describe("a revocation that does not hold up erases nothing", () => {
  it.each([
    ["its own refresh", (t: ReturnType<typeof setup>) => t.refreshRefused(revoked())],
    ["its server logout", (t: ReturnType<typeof setup>) => t.logoutRefused(revoked())],
  ])(
    "a plain logout refused at %s keeps the seed, the picker entry and the data",
    async (_leg, refuse) => {
      const t = start();
      await t.seedAccount(ROOT, USER, true);
      t.revocationDoesNotHold();
      refuse(t);

      await t.plainLogout();

      // MUTATION: the verdict not read — the gateway's word alone erases the account.
      expect(t.judged.length).toBeGreaterThan(0);
      expect(t.judged[0]).toMatchObject({ address: WALLET, rootId: ROOT, userId: USER });
      expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
      expect((await t.SeedStorage.listDeviceAccounts()).map(a => a.rootId)).toEqual([ROOT]);
      expect(fs.existsSync(t.dbFile(USER))).toBe(true);
      expect(t.notice.get()).toBeNull();
      // Signed out all the same: it was a logout.
      expect(t.store.authStore.getState().userId).toBeNull();
    },
  );

  it("a sign-in refused with a proof that does not hold is 'gateway_misbehaving', and erases nothing", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    t.revocationDoesNotHold({ lie: true });

    // MUTATION: the verdict not read, or read as a failed erase (the caller then
    // tells the person the phone WAS removed).
    await expect(t.refusedSignIn(revoked())).resolves.toBe("gateway_misbehaving");

    expect(t.judged).toEqual([{ address: WALLET, rootId: ROOT, userId: null }]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(t.notice.get()).toBeNull();
    // Not even the device key goes: the account stays whole.
    expect(t.keyForgotten).toEqual([]);
  });

  it("a sign-in refused with no proof from the account is 'unproven', told apart from a false one", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    t.revocationDoesNotHold();

    // MUTATION: the two share one outcome — a revoke nobody of the account made
    // is called the gateway's lie, or a lie is called a plain absence.
    await expect(t.refusedSignIn(revoked())).resolves.toBe("unproven");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(USER))).toBe(true);
    expect(t.notice.get()).toBeNull();
    expect(t.keyForgotten).toEqual([]);
  });

  it("a verified revocation on a phone that never held the account forgets its device key by the signing-in address", async () => {
    const t = start();
    // A seed typed in on a reinstalled phone: the seed, and nothing else — no
    // registry entry, no address cache, no database. The key's address is known
    // only to the sign-in that was refused.
    await t.SeedStorage.saveSeed(ROOT, new Uint8Array(64).fill(3));
    await t.SeedStorage.markSeedConfirmed(ROOT);

    await expect(t.refusedSignIn(revoked())).resolves.toBe("erased");

    // MUTATION: the key left to the purge, which finds it only through the
    // registry or the address cache — the next sign-in meets the same revoked
    // key (same did, same refusal) instead of joining as a new device.
    expect(t.keyForgotten).toEqual([{ address: WALLET, seedHeld: true }]);
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(t.notice.get()).toBe("removed");
    expect(t.reported).toEqual([]);
  });

  it("a device key the Keychain will not delete leaves the account whole, to be refused and erased again", async () => {
    const t = start();
    await t.SeedStorage.saveSeed(ROOT, new Uint8Array(64).fill(3));
    await t.SeedStorage.markSeedConfirmed(ROOT);
    t.refuseKeyDelete();

    // Reported, never swallowed (the caller shows AUTH-042); nothing irreversible ran.
    await expect(t.refusedSignIn(revoked())).resolves.toBe("erase_failed");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(t.notice.get()).toBeNull();
  });

  it("asks nothing of a refusal that is not a revoked device", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, false);
    t.revocationDoesNotHold();

    await expect(
      t.refusedSignIn(SDKError.fromResponse(403, { code: "SIGN_IN_CLOSED" })),
    ).resolves.toBe("not_removed");

    expect(t.judged).toEqual([]);
  });
});

// A QR link's failed import is erased by the account THE LINK
// imported (its session's own root), never the one the auth store holds — a
// failure between the seed's save and the store's write left the store naming
// nothing (or an earlier account) while the linked phrase stayed on the phone.
describe("a linked import's erase is keyed on its own root", () => {
  const eraseImport = (t: ReturnType<typeof start>, userId: string | null = null) =>
    t.teardown.logoutAndForget({
      forgetSeed: true,
      forAccount: { rootId: ROOT },
      userId,
      lockWallet: () => undefined,
    });

  it("with the store naming another (stale) root and nobody signed in, the import's root goes and only it", async () => {
    const t = start();
    await t.seedAccount(OTHER_ROOT, OTHER_USER, false);
    // The import saved its seed; the store was never told (the window before its write).
    await t.SeedStorage.saveSeed(ROOT, new Uint8Array(64).fill(3));
    t.store.authStore.setState({
      status: "unauthenticated",
      userId: null,
      rootId: OTHER_ROOT,
      walletAddress: null,
      chainType: null,
    });

    await expect(eraseImport(t)).resolves.toBe("ran");

    // MUTATION: the erase keyed on the auth store — the stale root is purged and
    // the linked phrase stays under a screen that says it was erased.
    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(false);
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
    expect(fs.existsSync(t.dbFile(OTHER_USER))).toBe(true);
    // An import's erase is no removal: the login screen is told nothing.
    expect(t.notice.get()).toBeNull();
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
  });

  it("signed in as the imported account, it is that account's ordinary Forget", async () => {
    const t = start();
    await t.seedAccount(ROOT, USER, true);

    await expect(eraseImport(t, USER)).resolves.toBe("ran");

    expect(await t.leftovers(ROOT, USER)).toEqual([]);
    expect(t.store.authStore.getState().userId).toBeNull();
  });

  it("is refused while ANOTHER account is signed in, and erases nothing", async () => {
    const t = start();
    await t.seedAccount(OTHER_ROOT, OTHER_USER, true);
    await t.SeedStorage.saveSeed(ROOT, new Uint8Array(64).fill(3));

    // MUTATION: the guard removed — the erase tears down the account signed in.
    await expect(eraseImport(t)).rejects.toThrow("another account is signed in");

    expect(await t.SeedStorage.hasSeed(ROOT)).toBe(true);
    expect(await t.SeedStorage.hasSeed(OTHER_ROOT)).toBe(true);
    expect(t.store.authStore.getState().userId).toBe(OTHER_USER);
  });
});
