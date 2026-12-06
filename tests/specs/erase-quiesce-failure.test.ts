/**
 * Security gate — a quiesce that fails never skips the wipe
 * or the close.
 *
 * `infra.quiesce()` sits in front of `db.wipeAccount()` on every erase path and
 * in front of `db.close()` in `shutdown()`. A throw out of it (a stop that threw
 * before it returned a promise, a stop that rejected, an undo that threw) would
 * have skipped them. So `quiesceStack` never rejects and attempts every step,
 * each erase path calls the quiesce in a `try` of its own with the wipe outside
 * it, and a failure is named — in development builds only (teardownLog).
 *
 * Behavioural, with the REAL `quiesceStack`, `quiesceBackground` and
 * `vanishUserAccount`; the neighbours of the last are fakes.
 */
import { QUIESCE_BUDGET_MS, quiesceStack } from "@/infrastructure/infraLifetime";
import { quiesceBackground, stopWriters } from "@/features/settings/services/quiesceBackground";
import { logger } from "@/infrastructure/logger";

const state: {
  infra: {
    rpc: { stop: () => Promise<void> };
    outboxFlusher: { stop: () => Promise<void> };
    syncEngine: { stop: () => Promise<void> };
    quiesce: () => Promise<void>;
    db: {
      execute: () => Promise<unknown>;
      runInTransaction: () => Promise<unknown>;
      wipeAccount: () => Promise<void>;
    };
  };
} = { infra: null as never };

jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => state.infra }));
jest.mock("@/features/settings/services/eraseAccountFiles", () => ({
  eraseAccountFiles: async () => undefined,
}));
jest.mock("@/features/settings/services/vanishMessagesService", () => ({
  vanishUserMessages: async () => undefined,
}));
jest.mock("@/features/settings/services/walletArtifacts", () => ({
  purgeWalletArtifactsDurable: async () => undefined,
}));
jest.mock("@/data/crypto/keys/groupKeyListKey", () => ({ GROUP_KEY_LIST_KEY: "group-key-list" }));
jest.mock("@/data/crypto/keys/KeyStore", () => ({
  keyStore: { clearPersisted: async () => undefined },
}));
jest.mock("@/data/repositories/BlockRepository", () => ({ purgeBlocksOf: async () => undefined }));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { clearSession: async () => undefined },
}));
jest.mock("@/shared/avatarCache", () => ({ clearAllCachedAvatars: async () => undefined }));
jest.mock("@/shared/persistentCache", () => ({
  __esModule: true,
  default: { clearAll: async () => undefined },
}));
jest.mock("@/shared/purgeLedger", () => ({ PENDING_PURGE_KEY: "pending-purge" }));
jest.mock("@/shared/pendingVanish", () => ({ PENDING_VANISH_KEY: "pending-vanish" }));
jest.mock("@/presentation/hooks/useMessages", () => ({ clearMessageCaches: () => undefined }));
jest.mock("@/presentation/hooks/useConversation", () => ({
  clearConversationHeaderCache: () => undefined,
}));

import { vanishUserAccount } from "@/features/settings/services/vanishUserService";

let error: jest.SpyInstance;
let warn: jest.SpyInstance;

beforeEach(() => {
  error = jest.spyOn(logger, "error").mockImplementation(() => {});
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

describe("quiesceStack never rejects and attempts every step", () => {
  let ran: string[];
  beforeEach(() => {
    ran = [];
  });

  function parts(over: Partial<Parameters<typeof quiesceStack>[0]> = {}) {
    return {
      begin: () => void ran.push("begin"),
      start: {
        senderTrust: async () => void ran.push("senderTrust.stop"),
        rpc: async () => void ran.push("rpc.stop"),
      },
      wait: { "lifetime jobs": async () => void ran.push("idle") },
      undo: { live: () => void ran.push("undo.live"), other: () => void ran.push("undo.other") },
      ...over,
    };
  }

  it("a stop that throws before it returns a promise does not stop the others, and is named", async () => {
    const p = parts({
      start: {
        senderTrust: () => {
          throw new Error("stop threw synchronously");
        },
        rpc: async () => void ran.push("rpc.stop"),
      },
    });
    // MUTATION: the synchronous start unguarded — the throw leaves quiesceStack
    // before the RPC is stopped, and rejects.
    await expect(quiesceStack(p)).resolves.toEqual({ outlived: [], failed: ["senderTrust"] });
    expect(ran).toEqual(["begin", "rpc.stop", "idle", "undo.live", "undo.other"]);
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "senderTrust",
    });
  });

  it("a stop that rejects does not stop the others, and is named", async () => {
    const p = parts({
      start: {
        retryEvaluator: async () => {
          throw new Error("deps threw outside the try");
        },
        rpc: async () => void ran.push("rpc.stop"),
      },
    });
    await expect(quiesceStack(p)).resolves.toEqual({ outlived: [], failed: ["retryEvaluator"] });
    expect(ran).toEqual(["begin", "rpc.stop", "idle", "undo.live", "undo.other"]);
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "retryEvaluator",
    });
  });

  it("an undo that throws leaves the next undo done, and quiesce resolved", async () => {
    const p = parts({
      undo: {
        live: () => {
          throw new Error("dispose threw");
        },
        other: () => void ran.push("undo.other"),
      },
    });
    // MUTATION: the undoings in one try — the first throw leaves `other` wired.
    await expect(quiesceStack(p)).resolves.toEqual({ outlived: [], failed: [] });
    expect(ran).toContain("undo.other");
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "live",
    });
  });

  it("a begin that throws still lets the stops and undoings run", async () => {
    const p = parts({
      begin: () => {
        throw new Error("begin threw");
      },
    });
    await expect(quiesceStack(p)).resolves.toEqual({ outlived: [], failed: [] });
    expect(ran).toEqual(["senderTrust.stop", "rpc.stop", "idle", "undo.live", "undo.other"]);
  });
});

describe("the erase goes on to the wipe whatever the quiesce did", () => {
  it("quiesceBackground resolves when the quiesce rejects, and says so", async () => {
    await expect(
      quiesceBackground(
        {
          quiesce: async () => {
            throw new Error("quiesce broke");
          },
        },
        "vanish.quiesce_background_failed",
      ),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("vanish.quiesce_background_failed", {
      err: "quiesce broke",
    });
  });

  function vanishInfra(over: { stop?: () => Promise<void>; quiesce?: () => Promise<void> }) {
    const calls: string[] = [];
    state.infra = {
      rpc: { stop: async () => undefined },
      outboxFlusher: { stop: over.stop ?? (async () => void calls.push("outbox.stop")) },
      syncEngine: { stop: async () => undefined },
      quiesce: over.quiesce ?? (async () => void calls.push("quiesce")),
      db: {
        execute: async () => undefined,
        runInTransaction: async () => undefined,
        wipeAccount: async () => void calls.push("wipeAccount"),
      },
    };
    return calls;
  }

  it("VanishUserAccount stops the stack BEFORE it deletes a row", async () => {
    const calls = vanishInfra({});
    const infra = state.infra as { db: { execute: (sql: string) => Promise<unknown> } };
    infra.db.execute = async (sql: string) => {
      if (/^DELETE FROM/.test(sql)) calls.push("delete");
      return undefined;
    };
    await vanishUserAccount("u-1", null);
    // MUTATION: the quiesce after the deletes — the sync engine writes into tables being emptied.
    expect(calls.indexOf("quiesce")).toBeGreaterThan(-1);
    expect(calls.indexOf("outbox.stop")).toBeLessThan(calls.indexOf("delete"));
    expect(calls.indexOf("quiesce")).toBeLessThan(calls.indexOf("delete"));
  });

  it("vanishUserAccount wipes when the quiesce rejects", async () => {
    const calls = vanishInfra({
      quiesce: async () => {
        throw new Error("quiesce rejected");
      },
    });
    // MUTATION: the quiesce back in the wipe's try — the wipe is skipped.
    await vanishUserAccount("u-1", null);
    expect(calls).toEqual(["outbox.stop", "wipeAccount"]);
  });

  it("vanishUserAccount wipes when the outbox stop throws", async () => {
    const calls = vanishInfra({
      stop: async () => {
        throw new Error("flusher stop threw");
      },
    });
    await vanishUserAccount("u-1", null);
    expect(calls).toEqual(["quiesce", "wipeAccount"]);
  });

  it("vanishUserAccount does not wait a stuck flush out a second time after the teardown's stop", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick"] });
    try {
      const calls = vanishInfra({ stop: () => new Promise<void>(() => undefined) });
      // The teardown's own stop, which gave the stuck flush its budget.
      const teardownStop = stopWriters(state.infra as never);
      await jest.advanceTimersByTimeAsync(QUIESCE_BUDGET_MS);
      await teardownStop;

      const run = vanishUserAccount("u-1", null, teardownStop);
      let finished = false;
      void run.then(() => (finished = true));
      await jest.advanceTimersByTimeAsync(0);

      // MUTATION: the outcome ignored, the wipe's own stop given a second budget — the wipe waits
      // another 10 s, after the secrets are already gone.
      expect(finished).toBe(true);
      expect(calls).toEqual(["quiesce", "wipeAccount"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("vanishUserAccount wipes when the outbox stop never settles, and names it", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick"] });
    try {
      const calls = vanishInfra({ stop: () => new Promise<void>(() => undefined) });
      const run = vanishUserAccount("u-1", null);
      let finished = false;
      void run.then(() => (finished = true));

      await jest.advanceTimersByTimeAsync(QUIESCE_BUDGET_MS - 1_000);
      expect(finished).toBe(false);
      expect(calls).not.toContain("wipeAccount");

      await jest.advanceTimersByTimeAsync(2_000);
      // MUTATION: the stop awaited without the budget — the wipe never runs.
      await run;
      expect(calls).toEqual(["quiesce", "wipeAccount"]);
      expect(error).toHaveBeenCalledWith("infra.teardown_outlived", undefined, {
        steps: ["outbox flusher"],
        budgetMs: QUIESCE_BUDGET_MS,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("vanishUserAccount wipes after a real quiesce whose stop and undo both throw", async () => {
    const calls = vanishInfra({});
    state.infra.quiesce = () =>
      quiesceStack({
        begin: () => undefined,
        start: {
          senderTrust: () => {
            throw new Error("stop threw");
          },
        },
        wait: {},
        undo: {
          live: () => {
            throw new Error("undo threw");
          },
        },
      }).then(() => undefined);
    await vanishUserAccount("u-1", null);
    // MUTATION: quiesceStack letting either throw out — see the cases above.
    expect(calls).toEqual(["outbox.stop", "wipeAccount"]);
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "senderTrust",
    });
  });
});
