/**
 * An account teardown ends the account's live call before it stops anything.
 *
 * The CallManager is a process singleton that outlives the infra. Logout only
 * reset the call STORE, so after `rpc.stop()` and the infra shutdown the call's
 * SFU reconnect loop threw "infra not initialized", `call:ended` never fired
 * and CallKit kept the microphone. The end signals, the Space seat release and
 * the SFU leave all ride the rpc, so the call must end while it still runs.
 *
 * Runs the REAL `logoutAndForget` and `eraseVanishedAccountHere` against the
 * REAL authStore; every neighbour is a fake that records its place in `order`.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug
 * or to an invariant stated in a code comment.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InfraLifetime, QUIESCE_BUDGET_MS } from "@/infrastructure/infraLifetime";
import { makeLocalDb } from "../helpers/localDb";

function setup() {
  const order: string[] = [];
  // What the teardown reported through teardownLog.error, by message.
  const reported: string[] = [];
  // The start line and each phase line, as "start:<kind>" and
  // "<kind>:<phase>"; and the steps a bound gave up waiting for.
  const where: string[] = [];
  const outlived: Record<string, unknown>[] = [];
  let failCallEnd = false;
  // The device's standing as the teardown reads it — held pending on
  // a join or a recovery, or not held back (null); "unreadable" throws.
  let hold: "join" | "recovery" | null | "unreadable" = null;
  // The `teardown.admission_skip` steps, and the standing that could not be read.
  const admissionSkips: string[] = [];
  // What the presence goodbye answers: it was said, or there was no connection.
  let farewellOutcome: "said" | "not_connected" = "said";
  // The silent (duress) and vanish skips, as "<message>:<step>".
  const skips: string[] = [];
  const warned: string[] = [];
  // "refused": no device identity, the vanish cannot be signed. "signed": it
  // signs, queues, and then does not confirm.
  let signing: "refused" | "signed" = "refused";
  // The deadline the queued vanish's parents may hold it to,
  // and the confirm windows the teardown asked for.
  let heldUntil: string | null = null;
  const confirmWindows: number[] = [];
  // What the session gate draws at the signer's first read and
  // during the confirm wait, read from the REAL authStore (assigned below).
  const drawn: { at: string; surface: string; message: string | null }[] = [];
  let observe: (at: string) => void = () => undefined;
  // The account's database refused to open, so no infra was built.
  let noInfra = false;
  // What the Forget's self-removal answers: the server took it, or not.
  let revokeResult: "landed" | "not_landed" = "not_landed";
  // The `teardown.revoked_skip` steps.
  const revokedSkips: string[] = [];
  // What a Forget's flush of the owed group index entries answers.
  let indexFlush: "flushed" | "failed" | "throws" = "flushed";
  const statuses: string[] = [];
  const waitingErased: string[] = [];
  const coverAtErase: boolean[] = [];
  const capsulesForgotten: number[] = [];

  const fakeInfra = {
    groupLog: {
      flushOwedIndex: async (onProgress?: (p: { put: number; owed: number }) => void) => {
        order.push("index.flush");
        if (indexFlush === "throws") throw new Error("NOT_CONNECTED");
        onProgress?.({ put: 0, owed: 2 });
        if (indexFlush === "failed")
          return { kind: "failed", put: 0, owed: 2, error: "NOT_CONNECTED" };
        onProgress?.({ put: 1, owed: 2 });
        onProgress?.({ put: 2, owed: 2 });
        return { kind: "flushed", put: 2, owed: 2 };
      },
    },
    outboxRepo: { clearBackoffForCurrentUser: async () => ({ updated: 0 }) },
    // The contacts the vanish deposits `account.vanishing` to: the
    // use case is faked here, so only the door keeper's presence is read.
    relations: { doors: {} },
    outboxFlusher: {
      flushAndWait: async () => {
        order.push("outbox.drain");
        return { drained: true, leftover: 0 };
      },
      stop: async () => undefined,
    },
    rpc: { stop: async () => void order.push("rpc.stop") },
    syncEngine: { stop: async () => undefined },
    quiesce: async () => void order.push("quiesce"),
    // The vanish signer's first read.
    devicePrekeySecretRepo: {
      findIdentity: async () => {
        observe("signer");
        order.push("vanish.signer");
        return signing === "signed" ? { device_id: "d1" } : null;
      },
    },
    ownRosterRepo: { find: async () => ({ roster_version: 1, self_lapsed_at: null }) },
    db: {
      execute: async (sql: string) => {
        if (sql.includes("vanish_unconfirmed")) order.push("vanish.unconfirmed_recorded");
        return { rowsAffected: 0 };
      },
      wipeAccount: async () => void order.push("wipeAccount"),
    },
  };

  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    getLocalFirstInfra: () => {
      if (noInfra) throw new Error("[CompositionRoot] getLocalFirstInfra() called before init");
      return fakeInfra;
    },
  }));
  // Where an account's directory is deleted by its id (no infra to wipe through).
  jest.doMock("@/infrastructure/db/LocalDb", () => {
    const actual = jest.requireActual("@/infrastructure/db/LocalDb");
    return {
      ...actual,
      deleteAccountProfileDirectory: async (id: string) => void order.push(`dir.deleted:${id}`),
    };
  });
  jest.doMock("@/infrastructure/logger/teardownLog", () => ({
    teardownLog: {
      debug: () => undefined,
      info: (msg: string, fields?: { kind?: string; phase?: string }) => {
        // Where the teardown says it is, in order.
        if (msg === "teardown.start") where.push(`start:${fields?.kind}`);
        if (msg === "teardown.phase") where.push(`${fields?.kind}:${fields?.phase}`);
        if (msg === "teardown.not_connected_skip") {
          const f = fields as { step?: string; reason?: string } | undefined;
          skips.push(`${msg}:${f?.step}:${f?.reason}`);
        }
        if (msg === "teardown.silent_skip" || msg === "teardown.vanish_skip") {
          skips.push(`${msg}:${(fields as { step?: string } | undefined)?.step}`);
        }
        if (msg === "teardown.revoked_skip") {
          revokedSkips.push(`${(fields as { step?: string } | undefined)?.step}`);
        }
        if (msg === "teardown.admission_skip") {
          const f = fields as { step?: string; path?: string } | undefined;
          admissionSkips.push(`${f?.path}:${f?.step}`);
        }
      },
      warn: (msg: string) => void warned.push(msg),
      error: (msg: string, _err?: unknown, fields?: Record<string, unknown>) => {
        reported.push(msg);
        if (msg === "infra.teardown_outlived") outlived.push(fields ?? {});
      },
    },
  }));
  jest.doMock("@/data/crypto", () => ({ SeedStorage: {} }));
  jest.doMock("@/calling/state/callStore", () => ({
    clearCallStoreForAccountChange: async () => void order.push("callStore.reset"),
  }));
  jest.doMock("@/calling/managers/CallManager", () => ({
    endCallsForAccountTeardown: async (userId: string) => {
      order.push(`call.end:${userId}`);
      if (failCallEnd) throw new Error("call end failed");
    },
    // The vanish's early end: the call goes, the manager stays.
    endLiveCallKeepManager: async (userId: string) => {
      order.push(`call.end.keep:${userId}`);
      if (failCallEnd) throw new Error("call end failed");
    },
  }));
  // expo-notifications and expo-crypto ship ESM and cannot load under Node. The
  // teardown imports these modules statically, so they are faked
  // the way the other neighbours are.
  // The account's goodbye: the spec reads where it lands.
  jest.doMock("@/shared/presenceSender", () => ({
    farewellPresence: async (userId: string) => {
      order.push(`presence.farewell:${userId}`);
      return farewellOutcome;
    },
    reopenPresence: (userId: string) => void order.push(`presence.reopen:${userId}`),
  }));
  jest.doMock("@/features/settings/services/lapseWarnings", () => ({
    cancelLapseWarnings: async () => undefined,
  }));
  jest.doMock("@/shared/persistentCache", () => ({
    __esModule: true,
    default: { clearAll: async () => undefined },
  }));
  jest.doMock("@/shared/avatarCache", () => ({ clearAllCachedAvatars: async () => undefined }));
  jest.doMock("@/infrastructure/sync/connection", () => ({
    getConnectionLayer: () => ({ logout: async () => void order.push("connection.logout") }),
  }));
  jest.doMock("@/infrastructure/auth", () => ({
    getJwtSessionManager: () => ({
      requestRefresh: async () => void order.push("jwt.refresh"),
    }),
  }));
  jest.doMock("@/infrastructure/notify/pushTopicRuntime", () => ({
    leavePushTopics: async (userId: string, opts: { clear: boolean }) => {
      order.push(`push.topic_leave:${userId}:${opts.clear ? "clear" : "forget"}`);
      return opts.clear ? "cleared" : "not_served";
    },
  }));
  jest.doMock("@/features/settings/services/teardownStanding", () => ({
    admissionHoldOf: async (userId: string) => {
      order.push(`standing:${userId}`);
      if (hold === "unreadable") throw new Error("own_roster unreadable");
      return hold;
    },
  }));
  jest.doMock("@/data/crypto/keys/KeyStore", () => ({
    keyStore: { clearPersisted: async () => undefined, clearMemory: () => undefined },
  }));
  jest.doMock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: () => undefined }));
  jest.doMock("@/presentation/hooks/useConversation", () => ({
    clearConversationHeaderCache: () => undefined,
  }));
  // What waits for the vault (an owed own copy's kept upload, memos' sealed uploads): when it is
  // erased, as the number of steps in `order` before it.
  jest.doMock("@/data/attachments/owedOwnCopies", () => ({
    eraseOwedOwnCopies: async (userId: string) => {
      waitingErased.push(`owed:${userId}@${order.length}`);
      // Whether the blank cover was up when it went (`store` is the REAL authStore, below).
      coverAtErase.push(store.authStore.getIsLoggingOut());
    },
  }));
  jest.doMock("@/shared/presealedMemos", () => ({
    erasePresealedUploads: async (userId: string) =>
      void waitingErased.push(`presealed:${userId}@${order.length}`),
  }));
  // What the sends on their way keep of their plaintext: when it is forgotten, as above.
  jest.doMock("@/shared/sendCapsules", () => ({
    ...jest.requireActual("@/shared/sendCapsules"),
    forgetAllSendCapsules: () => void capsulesForgotten.push(order.length),
  }));
  jest.doMock("@/features/settings/services/vanishUserService", () => ({
    vanishUserAccount: async () => void order.push("vanishUserAccount"),
  }));
  jest.doMock("@/shared/purgeLedger", () => ({
    PENDING_PURGE_KEY: "@anchat:pending-purge:v1",
    PENDING_ERASE_KEY: "@anchat:pending-erase:v1",
    PENDING_SELF_REVOKE_KEY: "@anchat:pending-self-revoke:v1",
    armPendingPurge: async () => undefined,
  }));
  // The directories' debt: where the teardown arms and settles it.
  jest.doMock("@/features/settings/services/owedAccountErase", () => ({
    armAccountErase: async (userId: string) => void order.push(`erase.armed:${userId}`),
    settleOwedAccountErase: async (userId: string) => void order.push(`erase.settled:${userId}`),
  }));
  jest.doMock("@/features/settings/services/walletArtifacts", () => ({
    purgeWalletArtifactsDurable: async () => void order.push("seed.purge"),
  }));
  jest.doMock("@/core/use-cases/settings", () => ({
    vanishAccount: async () => {
      order.push("vanish.queued");
      return { idempotencyKey: "k1", heldUntil };
    },
  }));
  // What the signer reads once there is an identity: all of it says "current".
  jest.doMock("@/data/crypto/v2/selfAccountIdentity", () => ({
    getSelfAccountPublicKey: async () => "pk",
    signOwnRenewal: async () => undefined,
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/reviewOwnRoster", () => ({
    reviewOwnRoster: async () => ({ verdict: { kind: "current" } }),
  }));
  jest.doMock("@/core/use-cases/deviceIdentity/ownRosterChange", () => ({
    loadThisDeviceCosigner: async () => ({
      secretKey: new Uint8Array(1),
      // The keys a contact finds this device listed by, in the vanish.
      credential: {
        suite: 1,
        ed25519Pub: new Uint8Array(32),
        x25519Pub: new Uint8Array(32),
        mlkemPub: new Uint8Array(1184),
      },
    }),
  }));
  jest.doMock("@/data/crypto/v2/secretStore", () => ({ getWrapKey: async () => "wrap" }));
  // The wait for the server to confirm the vanish: it never does here.
  jest.doMock("@/features/settings/services/vanishConfirm", () => ({
    ...jest.requireActual("@/features/settings/services/vanishConfirm"),
    confirmVanishLanded: async (deps: { deadlineMs: number }) => {
      observe("confirm");
      confirmWindows.push(deps.deadlineMs);
      order.push("vanish.confirm");
      return "unconfirmed";
    },
  }));
  // An erased account's posted notifications go with it.
  jest.doMock("@/services/erasedChatNotifications", () => ({
    dismissErasedAccountNotifications: async () => void order.push("notifications.dismissed"),
  }));
  jest.doMock("@/features/settings/services/forgetSelfRevoke", () => ({
    revokeThisDeviceBeforeForget: async () => {
      order.push("revokeThisDevice");
      return revokeResult;
    },
  }));

  let teardown!: typeof import("@/features/settings/services/accountTeardown");
  let store!: typeof import("@/state/stores/authStore");
  jest.isolateModules(() => {
    teardown = require("@/features/settings/services/accountTeardown");
    store = require("@/state/stores/authStore");
  });

  const { authGateSurface } = jest.requireActual(
    "@/providers/authGateSurface",
  ) as typeof import("@/providers/authGateSurface");
  observe = at => {
    const a = store.authStore;
    drawn.push({
      at,
      surface: authGateSurface({
        isLoggingOut: a.getIsLoggingOut(),
        loggingOutSilent: a.getIsLoggingOutSilent(),
        userId: a.getState().userId ?? undefined,
        isRestoring: false,
        isEncryptionReady: true,
        gateOnInfra: false,
        infraError: null,
        arrival: null,
        online: true,
      }).kind,
      message: a.getLoggingOutMessage(),
    });
  };

  store.authStore.setState({
    status: "authenticated",
    userId: "u1",
    rootId: "r1",
    walletAddress: null,
    chainType: null,
  });

  const logout = (forgetSeed: boolean) =>
    teardown.logoutAndForget({
      forgetSeed,
      userId: "u1",
      lockWallet: () => undefined,
      onStatus: m => void statuses.push(m),
    });
  const silentLogout = (forgetSeed: boolean) =>
    teardown.logoutAndForget({
      forgetSeed,
      userId: "u1",
      lockWallet: () => undefined,
      silent: true,
    });
  const removal = () =>
    teardown.logoutAndForget({
      forgetSeed: true,
      userId: "u1",
      lockWallet: () => undefined,
      removed: { rootId: "r1" },
    });
  const erase = () =>
    teardown.eraseVanishedAccountHere({
      userId: "u1",
      rootId: "r1",
      silent: true,
      lockWallet: () => undefined,
    });

  const vanish = (
    over: {
      coverAfterSigning?: boolean;
      silent?: boolean;
      onCoverAbandoned?: () => void;
      onStatus?: (m: string) => void;
    } = {},
  ) =>
    teardown.vanishAccountEverywhere({
      userId: "u1",
      silent: true,
      lockWallet: () => undefined,
      ...over,
    });

  return {
    order,
    reported,
    where,
    outlived,
    infra: fakeInfra,
    logout,
    silentLogout,
    removal,
    erase,
    vanish,
    failCallEnd: (v: boolean) => (failCallEnd = v),
    hold: (v: typeof hold) => (hold = v),
    admissionSkips,
    skips,
    farewellOutcome: (v: typeof farewellOutcome) => (farewellOutcome = v),
    warned,
    signing: (v: "refused" | "signed") => (signing = v),
    heldUntil: (v: string | null) => (heldUntil = v),
    confirmWindows,
    drawn,
    noInfra: (v: boolean) => (noInfra = v),
    revokeResult: (v: typeof revokeResult) => (revokeResult = v),
    revokedSkips,
    store,
    indexFlush: (v: typeof indexFlush) => (indexFlush = v),
    statuses,
    waitingErased,
    coverAtErase,
    capsulesForgotten,
  };
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.resetModules();
});

const before = (order: string[], first: string, later: string) => {
  expect(order).toContain(first);
  expect(order).toContain(later);
  expect(order.indexOf(first)).toBeLessThan(order.indexOf(later));
};

describe("logoutAndForget ends the live call first", () => {
  it("ends the call before the JWT refresh, before anything is stopped or revoked", async () => {
    const t = setup();

    await t.logout(true);

    // The end frames ride the rpc that is open right now.
    // MUTATION: the call end placed after the JWT refresh, or after rpc.stop().
    // (The standing read between them is local.)
    expect(t.order.slice(0, 3)).toEqual(["call.end:u1", "standing:u1", "jwt.refresh"]);
    before(t.order, "call.end:u1", "revokeThisDevice");
    before(t.order, "call.end:u1", "outbox.drain");
    before(t.order, "call.end:u1", "connection.logout");
    before(t.order, "call.end:u1", "rpc.stop");
  });

  it("ends the call before the call store is reset and before the wipe", async () => {
    const t = setup();

    await t.logout(true);

    // The store reset only clears the screen's copy; the manager keeps the call.
    before(t.order, "call.end:u1", "callStore.reset");
    before(t.order, "call.end:u1", "wipeAccount");
  });

  it("a Forget owes the directories' erase from before the wipe until after it, a plain logout owes none", async () => {
    const forget = setup();
    await forget.logout(true);
    // MUTATION: armed after the wipe, or never settled — a process killed in the
    // wipe, or a delete the file system refused, leaves nothing to finish it, and
    // the account added again opens what is left.
    before(forget.order, "erase.armed:u1", "wipeAccount");
    before(forget.order, "wipeAccount", "erase.settled:u1");
    before(forget.order, "erase.armed:u1", "erase.settled:u1");

    const plain = setup();
    await plain.logout(false);
    expect(plain.order.filter(e => e.startsWith("erase."))).toEqual([]);
  });

  it("ends the call on a plain logout too", async () => {
    const t = setup();

    await t.logout(false);

    expect(t.order[0]).toBe("call.end:u1");
    before(t.order, "call.end:u1", "rpc.stop");
    before(t.order, "call.end:u1", "callStore.reset");
  });

  it("completes the teardown when the call end throws, and reports it", async () => {
    const t = setup();
    t.failCallEnd(true);

    await t.logout(true);

    // An aborted wipe strands more than a partial one: the wipe, the seed
    // purge and the session clear all ran.
    // MUTATION: letting the throw out of the teardown, as an earlier version did.
    expect(t.reported).toEqual(["teardown.call_end_failed"]);
    expect(t.order).toEqual(expect.arrayContaining(["rpc.stop", "wipeAccount", "seed.purge"]));
    expect(t.store.authStore.getState().userId).toBeNull();
  });
});

// A plain logout keeps the device, a Forget makes it a new one.
//
// Reported: after a logout and a login the phone's contacts' messages were
// "waiting for a session" for good, on the theory that a logout wipes the
// sessions and keeps the identity. It cannot: both are rows of the ONE local
// database (`ratchet_sessions`, `device_prekey_secrets`), sealed under the one
// Keychain wrap key, so they live and die together — kept by a plain logout
// (same device id, same sessions), erased together by a Forget, which mints a
// new device id that joins through an approval (`bootstrapDeviceIdentity`).
// The state "same identity, no sessions" is not one this teardown can make.
describe("a plain logout keeps the device; a Forget erases it whole", () => {
  const ERASING = ["wipeAccount", "seed.purge", "revokeThisDevice"];

  it("touches none of the database, the wrap key or the roster on a plain logout", async () => {
    const t = setup();

    await t.logout(false);

    // MUTATION: the wipe (or the secrets purge, or the self-revoke) outside the
    // `forgetSeed` branch — a plain logout would erase the sessions and keep
    // the sign-in, or retire the device its contacts still seal to.
    for (const step of ERASING) expect(t.order).not.toContain(step);
    // It still signed out and drained what it owed.
    expect(t.order).toEqual(expect.arrayContaining(["outbox.drain", "connection.logout"]));
  });

  it("erases the database, the secrets and the device's roster entry together on a Forget", async () => {
    const t = setup();

    await t.logout(true);

    // The three travel together: one without the others is the half-state this
    // ticket named (an identity with no sessions, or sessions no key opens).
    for (const step of ERASING) expect(t.order).toContain(step);
    before(t.order, "revokeThisDevice", "wipeAccount");
    // The removal lands the moment it is sent, so it goes after the
    // drain — a write left in the outbox would be refused from a device already
    // off the roster.
    // MUTATION: the self-removal sent before the drain.
    before(t.order, "outbox.drain", "revokeThisDevice");
  });
});

describe("eraseVanishedAccountHere ends the live call first", () => {
  it("ends the call before the connection logout, the rpc stop and the wipe", async () => {
    const t = setup();

    await t.erase();

    // MUTATION: the call end placed after the quiesce.
    expect(t.order[0]).toBe("call.end:u1");
    before(t.order, "call.end:u1", "connection.logout");
    before(t.order, "call.end:u1", "rpc.stop");
    before(t.order, "call.end:u1", "vanishUserAccount");
  });

  it("completes the erase when the call end throws, and reports it", async () => {
    const t = setup();
    t.failCallEnd(true);

    await t.erase();

    expect(t.reported).toEqual(["teardown.call_end_failed"]);
    // vanishUserAccount (faked here) is the wipe and the session clear.
    expect(t.order).toEqual(expect.arrayContaining(["rpc.stop", "vanishUserAccount"]));
  });
});

describe("what waits for the vault is erased first by every teardown that takes the seed", () => {
  it("a Forget (and a duress Forget) erases it before any other step, the network ones included", async () => {
    for (const run of [
      (t: ReturnType<typeof setup>) => t.logout(true),
      (t: ReturnType<typeof setup>) => t.silentLogout(true),
    ]) {
      const t = setup();
      await run(t);
      // MUTATION: erased beside the wipe, after the call end, the refresh and the revoke.
      expect(t.waitingErased.slice(0, 2)).toEqual(["owed:u1@0", "presealed:u1@0"]);
      jest.resetModules();
    }
  });

  it("a removal's erase too", async () => {
    const t = setup();
    await t.removal();
    expect(t.waitingErased.slice(0, 2)).toEqual(["owed:u1@0", "presealed:u1@0"]);
  });

  it("a vanish, before it is signed and sent, and behind a duress vanish's blank cover", async () => {
    const t = setup();
    t.signing("signed");
    await expect(t.vanish()).rejects.toThrow("didn't confirm");
    expect(t.waitingErased.slice(0, 2)).toEqual(["owed:u1@0", "presealed:u1@0"]);
    // MUTATION: erased before the cover is raised — the PIN pad stays on screen meanwhile.
    expect(t.coverAtErase[0]).toBe(true);
  });

  it("a plain logout erases it too, at the wipe's place", async () => {
    const t = setup();
    await t.logout(false);
    expect(t.waitingErased.length).toBeGreaterThanOrEqual(2);
    expect(t.waitingErased[0].startsWith("owed:u1@")).toBe(true);
  });
});

describe("what the sends on their way keep in memory goes first, in every teardown", () => {
  /**
   * The plaintext a send keeps for its way past a lock (`sendCapsules.ts`) is not the next
   * account's, and a duress erase leaves none of it behind: forgotten before any step, the
   * network ones included.
   * MUTATION: forgotten beside the wipe, or not at all — a send's plaintext outlives its account.
   */
  for (const [name, run] of [
    ["a Forget", (t: ReturnType<typeof setup>) => t.logout(true)],
    ["a duress Forget", (t: ReturnType<typeof setup>) => t.silentLogout(true)],
    ["a plain logout", (t: ReturnType<typeof setup>) => t.logout(false)],
    ["a removal's erase", (t: ReturnType<typeof setup>) => t.removal()],
  ] as const) {
    it(name, async () => {
      const t = setup();
      await run(t);
      expect(t.capsulesForgotten[0]).toBe(0);
    });
  }

  it("a vanish, before it is signed and sent", async () => {
    const t = setup();
    t.signing("signed");
    await expect(t.vanish()).rejects.toThrow("didn't confirm");
    expect(t.capsulesForgotten[0]).toBe(0);
  });
});

describe("vanishAccountEverywhere ends the live call once the vanish is queued", () => {
  it("ends the call after signing and queueing, before the confirmation wait", async () => {
    const t = setup();
    t.signing("signed");

    await expect(t.vanish()).rejects.toThrow("didn't confirm");

    // MUTATION: the call end at the top of the function (before signing), or
    // after the confirmation — the first hangs up on every retry of a pending
    // vanish, the second leaves the call up behind the cover for up to 60 s.
    expect(t.order).toEqual([
      "vanish.signer",
      "vanish.queued",
      "call.end.keep:u1",
      "vanish.confirm",
    ]);
  });

  it("waits for the vanish as long as its parents may hold it, then the send's own window", async () => {
    const t = setup();
    t.signing("signed");
    t.heldUntil(new Date(Date.now() + 120_000).toISOString());

    await expect(t.vanish()).rejects.toThrow("didn't confirm");

    // MUTATION: the flat 60 s → an undeliverable notice to one contact holds the
    // row to its 120 s deadline and the Settings vanish gives up before it goes.
    expect(t.confirmWindows).toHaveLength(1);
    expect(t.confirmWindows[0]).toBeGreaterThan(170_000);
    expect(t.confirmWindows[0]).toBeLessThanOrEqual(180_000);
  });

  it("an unconfirmed vanish throws its named error", async () => {
    const t = setup();
    t.signing("signed");
    await expect(t.vanish()).rejects.toMatchObject({ name: "VanishUnconfirmedError" });
    expect(t.confirmWindows).toEqual([60_000]);
    // A duress vanish keeps its intent by design: nothing recorded to take back at the start.
    expect(t.order).not.toContain("vanish.unconfirmed_recorded");
  });

  it("a Settings vanish that does not confirm is recorded for the next start", async () => {
    const t = setup();
    t.signing("signed");
    await expect(t.vanish({ silent: false })).rejects.toMatchObject({
      name: "VanishUnconfirmedError",
    });
    // MUTATION: not recorded — an app killed with the panel up sends the vanish at a later start.
    expect(t.order).toContain("vanish.unconfirmed_recorded");
  });

  it("does the same for the retry of a vanish that waited for a connection", async () => {
    const t = setup();
    t.signing("signed");

    await expect(t.vanish({ coverAfterSigning: true })).rejects.toThrow("didn't confirm");

    expect(t.order).toEqual([
      "vanish.signer",
      "vanish.queued",
      "call.end.keep:u1",
      "vanish.confirm",
    ]);
  });

  it("goes on to the confirmation when the call end throws, and reports it", async () => {
    const t = setup();
    t.signing("signed");
    t.failCallEnd(true);

    await expect(t.vanish()).rejects.toThrow("didn't confirm");

    expect(t.reported).toEqual(["teardown.call_end_failed"]);
    expect(t.order).toContain("vanish.confirm");
  });

  it("leaves a live call untouched when the vanish cannot be sent", async () => {
    const t = setup();
    // No device identity: the vanish is refused before anything is queued.
    t.signing("refused");

    await expect(t.vanish()).rejects.toThrow();

    // MUTATION: ending the call before signing — a refused or not-sent vanish,
    // and every retry of a pending one, hung up the owner's call.
    expect(t.order).toEqual(["vanish.signer"]);
  });
});

// The erase paths stop rpc/outbox/sync and then
// `db.wipeAccount()`, which CLOSES the database — while `shutdown()` runs only
// later, from infraLifecycle. Whatever the stack still ran in the background
// (sender-trust, the retry passes, its lifetime's jobs) then read a closed
// LocalDb. The erase quiesces the stack first.
describe("the erase quiesces the stack before the database closes", () => {
  const turn = () => new Promise<void>(r => jest.requireActual("timers").setImmediate(r));
  const manyTurns = async (n: number) => {
    for (let i = 0; i < n; i++) await turn();
  };

  /** A job of the stack, slow to come back from its network call, then reading the database. */
  async function stackWithOneSlowJob(t: ReturnType<typeof setup>) {
    const f = await makeLocalDb();
    const lifetime = new InfraLifetime();
    const outcomes: string[] = [];
    let release!: () => void;
    const answer = new Promise<void>(resolve => (release = resolve));
    lifetime.run(
      "senderTrust.refresh",
      async () => {
        await answer;
        // The continuation is slow: the erase has time to close the database.
        await manyTurns(50);
        try {
          await f.db.getAll("SELECT 1 AS one");
          outcomes.push("read.ok");
        } catch {
          outcomes.push("read.on_closed_database");
        }
      },
      () => outcomes.push("job.failed"),
    );
    // Stopping the RPC is what lets a job's network call come back.
    t.infra.rpc.stop = async () => {
      t.order.push("rpc.stop");
      release();
    };
    t.infra.quiesce = async () => {
      t.order.push("quiesce");
      lifetime.close();
      await lifetime.idle();
    };
    t.infra.db.wipeAccount = async () => {
      t.order.push("wipeAccount");
      await f.db.close();
    };
    return outcomes;
  }

  it("a Forget never lets a job read the database after the wipe closed it", async () => {
    const t = setup();
    const outcomes = await stackWithOneSlowJob(t);

    await t.logout(true);
    await manyTurns(60);

    // MUTATION: the quiesce call dropped from accountTeardown — the job comes
    // back after the wipe: `read.on_closed_database`.
    expect(outcomes).toEqual(["read.ok"]);
    before(t.order, "rpc.stop", "quiesce");
    before(t.order, "quiesce", "wipeAccount");
  });

  it("the removed-device erase quiesces before vanishUserAccount's wipe", async () => {
    const t = setup();
    await stackWithOneSlowJob(t);

    await t.erase();

    before(t.order, "rpc.stop", "quiesce");
    before(t.order, "quiesce", "vanishUserAccount");
  });

  it("a plain logout quiesces too, since shutdown comes only after clearSession", async () => {
    const t = setup();
    await stackWithOneSlowJob(t);

    await t.logout(false);

    before(t.order, "rpc.stop", "quiesce");
  });

  it("a writer stop that throws does not skip the quiesce, and the wipe still runs", async () => {
    const t = setup();
    t.infra.rpc.stop = async () => {
      throw new Error("rpc.stop threw");
    };

    await t.logout(true);

    // MUTATION: the quiesce back in the try of the stops — the erase runs with
    // the stack's jobs live.
    expect(t.order).toContain("quiesce");
    before(t.order, "quiesce", "wipeAccount");
  });

  it("on the removed-device erase too, a writer stop that throws does not skip the quiesce", async () => {
    const t = setup();
    t.infra.syncEngine.stop = async () => {
      throw new Error("syncEngine.stop threw");
    };

    await t.erase();

    before(t.order, "quiesce", "vanishUserAccount");
  });

  it("a quiesce that rejects does not skip the wipe (Forget and the removed-device erase)", async () => {
    const t = setup();
    t.infra.quiesce = async () => {
      throw new Error("quiesce rejected");
    };

    await t.logout(true);
    expect(t.order).toContain("wipeAccount");

    const u = setup();
    u.infra.quiesce = async () => {
      throw new Error("quiesce rejected");
    };
    await u.erase();
    expect(u.order).toContain("vanishUserAccount");
  });

  it("vanishUserAccount quiesces before it wipes", () => {
    const source = readFileSync(
      join(
        __dirname,
        "..",
        "..",
        "src",
        "features",
        "settings",
        "services",
        "vanishUserService.ts",
      ),
      "utf8",
    );
    const quiesce = source.indexOf("await quiesceBackground(infra");
    const wipe = source.indexOf("await infra.db.wipeAccount()");
    expect(quiesce).toBeGreaterThan(-1);
    // MUTATION: the quiesce dropped, or moved below the wipe.
    expect(quiesce).toBeLessThan(wipe);
  });
});

describe("a teardown says where it is, and nothing it waits on holds it for good", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("a plain logout says its kind, then each phase, in order", async () => {
    const t = setup();

    await t.logout(false);

    // MUTATION: a phase line dropped, or moved out of its place — a hung logout
    // then names the wrong last phase.
    expect(t.where).toEqual([
      "start:logout",
      "logout:call_end",
      "logout:server_logout",
      "logout:quiesce",
      "logout:wipe",
      "logout:session_clear",
    ]);
  });

  it("Forget, a removal erase and a vanish erase each say their own kind", async () => {
    const forget = setup();
    await forget.logout(true);
    expect(forget.where[0]).toBe("start:forget");
    expect(forget.where.every(line => line.startsWith("forget:") || line === "start:forget")).toBe(
      true,
    );

    const removal = setup();
    await removal.removal();
    expect(removal.where[0]).toBe("start:removed");
    expect(removal.where).toContain("removed:session_clear");

    // The wipe and the session clear of a vanish erase are inside
    // `vanishUserAccount`, faked here; the phases up to it are the erase's own.
    const vanish = setup();
    await vanish.erase();
    expect(vanish.where).toEqual([
      "start:vanish",
      "vanish:call_end",
      "vanish:server_logout",
      "vanish:quiesce",
      "vanish:wipe",
    ]);
  });

  it("a sync engine whose stop never settles does not hold a logout, and is named", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick"] });
    const t = setup();
    t.infra.syncEngine.stop = () => new Promise<undefined>(() => undefined);

    const run = t.logout(false);
    let finished = false;
    void run.then(() => (finished = true));

    // Still inside the budget: the stop is being waited for, and nothing past
    // the quiesce has run.
    await jest.advanceTimersByTimeAsync(QUIESCE_BUDGET_MS - 1_000);
    expect(finished).toBe(false);
    expect(t.order).not.toContain("callStore.reset");

    await jest.advanceTimersByTimeAsync(2_000 + 1_000);
    // MUTATION: the stops awaited without the budget — the logout never ends.
    await run;
    expect(t.outlived).toEqual([{ steps: ["sync engine"], budgetMs: QUIESCE_BUDGET_MS }]);
    // Everything after the stop ran: the background jobs ended, the call store
    // was reset, the session cleared.
    expect(t.order).toContain("quiesce");
    expect(t.order).toContain("callStore.reset");
    expect(t.where.at(-1)).toBe("logout:session_clear");
  });

  it("an outbox flusher whose stop never settles does not hold a vanish erase", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick"] });
    const t = setup();
    t.infra.outboxFlusher.stop = () => new Promise<undefined>(() => undefined);

    const run = t.erase();
    let finished = false;
    void run.then(() => (finished = true));

    await jest.advanceTimersByTimeAsync(QUIESCE_BUDGET_MS - 1_000);
    expect(finished).toBe(false);
    expect(t.order).not.toContain("vanishUserAccount");

    await jest.advanceTimersByTimeAsync(2_000 + 1_000);
    // MUTATION: the erase's stops awaited without the budget — the wipe never starts.
    await run;
    expect(t.outlived).toEqual([{ steps: ["outbox flusher"], budgetMs: QUIESCE_BUDGET_MS }]);
    expect(t.order).toContain("vanishUserAccount");
  });

  it("a teardown imports nothing at the moment it runs", () => {
    // A dynamic import is a fetch from the bundler in a development build: the
    // logout that hung on the iPhone had bundled CallManager.ts and then said
    // nothing. Every module the teardown reaches, and every entry that starts
    // one, is imported at the top. NOT in this list, on purpose:
    // JwtSessionManager imports appLockDestruct dynamically because a static
    // import is a cycle (appLockDestruct -> accountTeardown -> auth ->
    // JwtSessionManager).
    const src = join(__dirname, "..", "..", "src");
    // The teardown's own files take no dynamic import at all; the entries that
    // start one take none of the modules that run it.
    const everything = /\bimport\s*\(/g;
    const teardownModules =
      /\bimport\s*\(\s*["'][^"']*(accountTeardown|appLockDestruct|CallManager)["']/g;
    const files: [string, RegExp][] = [
      ["features/settings/services/accountTeardown.ts", everything],
      ["features/settings/services/forgetSelfRevoke.ts", everything],
      ["features/settings/services/vanishUserService.ts", everything],
      ["features/settings/services/teardownStanding.ts", everything],
      ["features/settings/services/logoutKeptStorage.ts", everything],
      ["features/deviceAdmission/leaveAdmission.ts", everything],
      ["providers/deviceStopEraser.ts", teardownModules],
      ["providers/DeviceAdmissionGate.tsx", teardownModules],
      ["providers/DeviceRemovedGate.tsx", teardownModules],
      ["features/auth/appLock/usePendingVanishRetry.ts", teardownModules],
      ["features/settings/hooks/useSettingsFlow.ts", teardownModules],
      ["infrastructure/infraLifecycle.ts", teardownModules],
    ];
    for (const [name, pattern] of files) {
      const code = readFileSync(join(src, name), "utf8")
        .split("\n")
        .filter(line => !/^\s*(\/\/|\/?\*)/.test(line))
        .join("\n");
      // MUTATION: an `await import(...)` back in any of them.
      expect({ name, dynamicImports: code.match(pattern) }).toEqual({
        name,
        dynamicImports: null,
      });
    }
  });
});

// A phone waiting out a recovery was signed out
// from the admission cover, and the plain logout asked the gateway to delete
// push rows it never registered — 403 (`list devices failed status=403`) — and
// waited out the drain of an outbox the hold keeps shut. A device the server
// holds pending skips both, by its standing, and says each skip; it still
// refreshes and ends its own session, which a pending session may do.
describe("a teardown on a device the server holds pending", () => {
  it.each(["join", "recovery"] as const)(
    "skips the push topic clear and the drain on a %s, and still logs out at the server",
    async path => {
      const t = setup();
      t.hold(path);

      await t.logout(false);

      // MUTATION: the skips not wired — the 403 and the 4-second wait are back.
      expect(t.order).not.toContain("push.topic_leave:u1:clear");
      expect(t.order).not.toContain("outbox.drain");
      expect(t.admissionSkips).toEqual([
        `${path}:outbox_drain`,
        `${path}:presence_farewell`,
        `${path}:push_topic_clear`,
      ]);
      // A pending session has no row to clear with; it is forgotten here.
      expect(t.order).toContain("push.topic_leave:u1:forget");
      // MUTATION: skipping the server logout too — the refresh token outlives it.
      expect(t.order).toEqual(expect.arrayContaining(["jwt.refresh", "connection.logout"]));
      // Read from the standing, before the first server leg.
      before(t.order, "standing:u1", "jwt.refresh");
    },
  );

  it("keeps the account's database on the phone: signing in again resumes the wait", async () => {
    const t = setup();
    t.hold("recovery");

    await t.logout(false);

    // The admission row, the device identity and the sessions are rows of the
    // one database a plain logout keeps.
    for (const step of ["wipeAccount", "seed.purge", "revokeThisDevice"]) {
      expect(t.order).not.toContain(step);
    }
  });

  it("runs every step for a device not held back", async () => {
    const t = setup();
    t.hold(null);

    await t.logout(false);

    expect(t.admissionSkips).toEqual([]);
    expect(t.order).toEqual(expect.arrayContaining(["outbox.drain", "push.topic_leave:u1:clear"]));
    // A plain logout keeps the account on the phone and still clears its
    // mailbox row's push topic, under its session, before the session ends.
    // MUTATION: not cleared — the signed-out account is pushed to this phone.
    before(t.order, "push.topic_leave:u1:clear", "connection.logout");
  });

  it("says a standing it cannot read, and decides nothing from it", async () => {
    const t = setup();
    t.hold("unreadable");

    await t.logout(false);

    // MUTATION: a read failure taken as "held back" — the decision would come
    // from an error. Or swallowed without a word.
    expect(t.warned).toContain("teardown.standing_unread");
    expect(t.admissionSkips).toEqual([]);
    expect(t.order).toEqual(expect.arrayContaining(["outbox.drain", "push.topic_leave:u1:clear"]));
  });

  it.each(["join", "recovery"] as const)(
    "an erase from the cover on a %s skips them too, and the roster self-removal",
    async path => {
      const t = setup();
      t.hold(path);

      await t.logout(true);

      // MUTATION: the self-removal not skipped — a pending device fetches a
      // roster it is not in and waits out the 5-second budget.
      expect(t.order).not.toContain("revokeThisDevice");
      expect(t.admissionSkips).toEqual([
        `${path}:index_flush`,
        `${path}:outbox_drain`,
        `${path}:presence_farewell`,
        `${path}:self_revoke`,
        `${path}:push_topic_clear`,
      ]);
      expect(t.order).toEqual(expect.arrayContaining(["wipeAccount", "seed.purge"]));
    },
  );

  it("a member's Forget still takes itself off the roster", async () => {
    const t = setup();
    t.hold(null);

    await t.logout(true);

    expect(t.order).toContain("revokeThisDevice");
    expect(t.admissionSkips).toEqual([]);
  });

  it("a removal never asks for the standing: its own skips already cover these steps", async () => {
    const t = setup();
    t.hold("join");

    await t.removal();

    expect(t.order.filter(e => e.startsWith("standing:"))).toEqual([]);
    expect(t.admissionSkips).toEqual([]);
  });
});

describe("a Forget of an account whose database refused to open", () => {
  it("deletes the account's directory by its id: there is no infra to wipe through", async () => {
    const h = setup();
    h.noInfra(true);
    await h.logout(true);
    // MUTATION: `getLocalFirstInfra()` again in place of the delete by id — it
    // throws, the wipe is reported failed, and the directory stays on the phone.
    expect(h.order).toContain("dir.deleted:u1");
    expect(h.order).not.toContain("wipeAccount");
    expect(h.reported).not.toContain("logout.wipe_failed");
  });

  it("with an infra, still wipes through it", async () => {
    const h = setup();
    await h.logout(true);
    expect(h.order).toContain("wipeAccount");
  });
});

describe("the account says OFFLINE while its socket still works", () => {
  it("a Forget says it after the outbox drain, before the rpc stops and before the logout", async () => {
    const t = setup();

    await t.logout(true);

    // MUTATION: the farewell placed after the writers stop, or after the logout.
    before(t.order, "outbox.drain", "presence.farewell:u1");
    before(t.order, "presence.farewell:u1", "push.topic_leave:u1:clear");
    before(t.order, "presence.farewell:u1", "connection.logout");
    before(t.order, "presence.farewell:u1", "rpc.stop");
  });

  it("a plain logout says it too, once", async () => {
    const t = setup();

    await t.logout(false);

    expect(t.order.filter(e => e === "presence.farewell:u1")).toHaveLength(1);
    before(t.order, "presence.farewell:u1", "rpc.stop");
  });

  it("a removed device says nothing: the server refuses its word", async () => {
    const t = setup();

    await t.removal();

    expect(t.order).not.toContain("presence.farewell:u1");
  });

  it("a device held pending says nothing: it never showed online", async () => {
    const t = setup();
    t.hold("join");

    await t.logout(true);

    expect(t.order).not.toContain("presence.farewell:u1");
  });

  it("a logout with no open connection names the skipped goodbye and goes on", async () => {
    const t = setup();
    t.farewellOutcome("not_connected");

    await t.logout(true);

    // MUTATION: the outcome ignored — the skip is not named.
    expect(t.skips).toContain("teardown.not_connected_skip:presence_farewell:not_connected");
    expect(t.order).toContain("rpc.stop");
  });

  it("a Forget says it before the roster self-revoke", async () => {
    const t = setup();

    await t.logout(true);

    // MUTATION: the farewell after revokeThisDevice — the self-revoke ends the
    // device's standing and the OFFLINE is refused.
    before(t.order, "presence.farewell:u1", "revokeThisDevice");
  });

  it("a duress (silent) teardown does not wait for a goodbye, and names the skip", async () => {
    const t = setup();

    await t.silentLogout(true);

    expect(t.order).not.toContain("presence.farewell:u1");
    expect(t.skips).toContain("teardown.silent_skip:presence_farewell");
  });

  it("a vanish erase says nothing: the account is gone on the server, and names the skip", async () => {
    const t = setup();

    await t.erase();

    expect(t.order).not.toContain("presence.farewell:u1");
    expect(t.skips).toContain("teardown.vanish_skip:presence_farewell");
  });

  it("a teardown that fails after the goodbye and leaves the account signed in reopens its presence", async () => {
    const t = setup();
    const failing = jest.spyOn(t.store.authStore, "clearPersistedSession");
    failing.mockRejectedValue(new Error("persisted session not cleared"));
    // The cleanup in the failure path cannot sign the account out either.
    jest.spyOn(t.store.authStore, "clearSession").mockRejectedValue(new Error("stuck"));

    await expect(t.logout(true)).rejects.toThrow();

    // MUTATION: no reopen — the account stays signed in with a closed coalescer.
    before(t.order, "presence.farewell:u1", "presence.reopen:u1");
  });

  it("a teardown that fails and does sign the account out reopens nothing", async () => {
    const t = setup();
    jest
      .spyOn(t.store.authStore, "clearPersistedSession")
      .mockRejectedValue(new Error("persisted session not cleared"));

    await expect(t.logout(true)).rejects.toThrow();

    expect(t.order).not.toContain("presence.reopen:u1");
  });
});

// Seen on an iPhone 13, in a Forget: `forget.self_revoke_landed`, then the push
// topic clear refused "this device was removed from your account" (`push.topic_clear_failed
// reason refused`). The landed removal had already purged, on the server, the device's mailbox
// row with its push topic (oh.RevokePurgeOps -> oh.MailboxDevicePurgeOps): the clear after it
// is skipped by name, as a removed device's is.
describe("a Forget whose self-removal landed skips the push clear it already did", () => {
  it("names the skips, forgets the row here, and asks the server nothing more about push", async () => {
    const t = setup();
    t.revokeResult("landed");

    await t.logout(true);

    // MUTATION: `revokeLanded` never set from the result — the clear is sent after the revoke
    // and refused as a removed device's.
    expect(t.revokedSkips).toEqual(["push_topic_clear"]);
    expect(t.order).toContain("push.topic_leave:u1:forget");
    expect(t.order).not.toContain("push.topic_leave:u1:clear");
    before(t.order, "revokeThisDevice", "push.topic_leave:u1:forget");
    // The rest of the Forget runs as before.
    expect(t.order).toEqual(
      expect.arrayContaining(["connection.logout", "wipeAccount", "seed.purge"]),
    );
  });

  it("clears when the removal did not land (offline, refused, kept)", async () => {
    const t = setup();
    t.revokeResult("not_landed");

    await t.logout(true);

    // MUTATION: the push legs skipped on every Forget — a removal kept for the retry (or
    // refused `link_stale`) leaves the device listed, and its mailbox row on this phone's topic.
    expect(t.revokedSkips).toEqual([]);
    expect(t.order).toContain("push.topic_leave:u1:clear");
    before(t.order, "push.topic_leave:u1:clear", "connection.logout");
  });
});

// A notification of what this phone erased stayed, and its tap opened a chat
// that was no longer there. The account erases take the account's notifications down.
describe("an account erase takes the account's posted notifications down", () => {
  it("a Forget dismisses them after the wipe; a plain logout keeps them", async () => {
    const t = setup();
    await t.logout(true);
    // MUTATION: the dismissal not called on a Forget.
    before(t.order, "wipeAccount", "notifications.dismissed");

    const kept = setup();
    await kept.logout(false);
    // MUTATION: called on every sign-out — a kept account's chats are still on the phone.
    expect(kept.order).not.toContain("notifications.dismissed");
  });

  it("a removal and a vanish's erase dismiss them too", async () => {
    const r = setup();
    await r.removal();
    expect(r.order).toContain("notifications.dismissed");

    const v = setup();
    await v.erase();
    // MUTATION: the vanish erase leaves them.
    before(v.order, "vanishUserAccount", "notifications.dismissed");
  });
});

describe("A deliberate Forget puts the owed group index entries before the wipe", () => {
  it("a member's Forget flushes them before the outbox drain and the wipe, naming each step", async () => {
    const t = setup();
    await t.logout(true);
    // MUTATION: not flushed — an owner who forgets its only phone minutes after creating a
    // group comes back without it.
    before(t.order, "index.flush", "outbox.drain");
    before(t.order, "index.flush", "wipeAccount");
    expect(t.statuses).toEqual(
      expect.arrayContaining([
        "Saving your groups for recovery… (0 of 2)",
        "Saving your groups for recovery… (2 of 2)",
      ]),
    );
  });

  it.each(["failed", "throws"] as const)(
    "offline or refused (%s), the Forget goes on: the wipe runs all the same",
    async how => {
      const t = setup();
      t.indexFlush(how);
      await t.logout(true);
      expect(t.order).toContain("index.flush");
      expect(t.order).toEqual(expect.arrayContaining(["wipeAccount", "seed.purge"]));
    },
  );

  it("a plain logout, a duress wipe and a removal flush nothing", async () => {
    const plain = setup();
    await plain.logout(false);
    expect(plain.order).not.toContain("index.flush");
    const duress = setup();
    await duress.silentLogout(true);
    expect(duress.order).not.toContain("index.flush");
    expect(duress.skips).toContain("teardown.silent_skip:index_flush");
    const removed = setup();
    await removed.removal();
    expect(removed.order).not.toContain("index.flush");
  });
});

// A duress vanish ran about 3 minutes behind its cover (a contact with no
// door held the row its 120 s, then the confirm). What a person under duress sees meanwhile is
// the duress cover (a duress Vanish always goes blank, never a PIN
// pad again, never a word): raised before anything is signed or queued, the same through the
// confirm wait, and handed to the hold, never lowered onto the lock, when it ends unconfirmed.
describe("a duress vanish shows only the blank while it confirms", () => {
  it("draws the blank from before the signing through the confirm wait, with no text", async () => {
    const t = setup();
    t.signing("signed");
    t.heldUntil(new Date(Date.now() + 120_000).toISOString());
    const statuses: string[] = [];

    await expect(t.vanish({ onStatus: m => void statuses.push(m) })).rejects.toMatchObject({
      name: "VanishUnconfirmedError",
    });

    // MUTATION (verified): the cover raised after the confirm (as Settings does) — the
    // signer and the wait draw `app`, i.e. the lock screen's PIN pad sitting on the entry.
    // MUTATION (verified): raised as an ordinary logout (`silent` not passed to
    // setLoggingOut) — `logging_out`, the "Signing you out…" overlay.
    expect(t.drawn).toEqual([
      { at: "signer", surface: "silent_teardown", message: null },
      { at: "confirm", surface: "silent_teardown", message: null },
    ]);
  });

  it("ends unconfirmed on the hold, never back on the lock screen", async () => {
    const t = setup();
    t.signing("signed");
    let heldWhileCovered: boolean | null = null;

    await expect(
      t.vanish({
        // The destruct's `holdDuressCover`: called while the cover is still up.
        onCoverAbandoned: () => void (heldWhileCovered = t.store.authStore.getIsLoggingOut()),
      }),
    ).rejects.toMatchObject({ name: "VanishUnconfirmedError" });

    // MUTATION (verified): `onCoverAbandoned` not called — the blank lowers onto the PIN pad,
    // and a blank turning back into "Wrong PIN" tells the PIN apart.
    expect(heldWhileCovered).toBe(true);
    // The teardown gate itself comes down (a later verified vanish's erase must not wait
    // behind it); the hold is what stays on screen.
    expect(t.store.authStore.getIsLoggingOut()).toBe(false);
    // Kept by design: nothing recorded to take back at the next start, so the queued
    // vanish (durable in the outbox) is sent then.
    expect(t.order).not.toContain("vanish.unconfirmed_recorded");
  });
});
