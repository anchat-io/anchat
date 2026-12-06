/**
 * Work the account's signature owes at the unlock survives a restart (local migration 0322).
 *
 * The account identity's secret opens only unlocked. A lost roster change's rebuild and a private
 * group's rejoin request are signed with it; each that meets the lock used to wait in memory, so
 * a restart before the unlock lost it. Each is a row now: hold → restart (new repositories and a
 * new runtime over the same database) → unlock → the work runs ONCE, even when two runs (the
 * unlock and the start) take it at the same time.
 */
jest.mock("@/data/crypto/v2/glogMember", () => ({
  ...jest.requireActual("@/data/crypto/v2/glogMember"),
  encodeRejoinRequest: () => new Uint8Array([1]),
}));
jest.mock("@/infrastructure/grouplog/control", () => ({
  ...jest.requireActual("@/infrastructure/grouplog/control"),
  groupLogControlFields: () => ({}),
}));

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { RosterRebuildOwedRepository } from "@/data/repositories/RosterRebuildOwedRepository";
import { rebuildOrOwe } from "@/core/use-cases/deviceIdentity/owedRosterRebuild";
import { AccountIdentityLockedError } from "@/data/crypto/v2/accountIdentityStore";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import { GroupLogRuntime } from "@/infrastructure/grouplog/GroupLogRuntime";
import { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { logger } from "@/infrastructure/logger";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  jest.spyOn(logger, "info").mockImplementation(() => {});
  jest.spyOn(logger, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  jest.restoreAllMocks();
});

const locked = async (): Promise<AccountIdentityKeyPair> => {
  throw new AccountIdentityLockedError();
};
const identity = (): AccountIdentityKeyPair =>
  ({ publicKey: new Uint8Array(32).fill(1), secretKey: new Uint8Array(64).fill(7) }) as never;

describe("a lost roster change's rebuild that meets the lock", () => {
  const lost = { outboxId: "ob-roster", op: "device.approve" };

  it("is owed across a restart and rebuilt once at the unlock", async () => {
    const rebuilt: string[] = [];
    const before = new RosterRebuildOwedRepository(db);
    const step = await rebuildOrOwe(lost, false, {
      owed: before,
      openIdentity: locked,
      rebuild: async () => void rebuilt.push("before"),
      nowIso: () => "2026-11-23T10:00:00.000Z",
    });
    expect(step).toBe("owed");
    expect(rebuilt).toEqual([]);

    // The restart: a new repository over the same database. MUTATION: the wait kept in memory —
    // nothing is listed here and the loss is never rebuilt.
    const after = new RosterRebuildOwedRepository(db);
    const owed = await after.list();
    expect(owed).toEqual([lost]);

    // The unlock and the start run it at the same time: one takes it, one finds it taken.
    const opened: AccountIdentityKeyPair[] = [];
    const run = () =>
      rebuildOrOwe(owed[0], true, {
        owed: after,
        openIdentity: async () => {
          const id = identity();
          opened.push(id);
          return id;
        },
        rebuild: async l => void rebuilt.push(l.outboxId),
        nowIso: () => "2026-11-23T11:00:00.000Z",
      });
    const steps = await Promise.all([run(), run()]);
    // MUTATION: the owed run without `take` — the change is rebuilt twice.
    expect(steps.sort()).toEqual(["rebuilt", "taken"]);
    expect(rebuilt).toEqual(["ob-roster"]);
    expect(await after.list()).toEqual([]);
    // Every identity opened is zeroed, the one that found the row taken too.
    for (const id of opened) expect(id.secretKey.every(b => b === 0)).toBe(true);
  });

  it("met again by an owed run, the lock keeps it owed", async () => {
    const repo = new RosterRebuildOwedRepository(db);
    await repo.owe(lost.outboxId, lost.op, "t1");
    const step = await rebuildOrOwe(lost, true, {
      owed: repo,
      openIdentity: locked,
      rebuild: async () => {
        throw new Error("never");
      },
      nowIso: () => "t2",
    });
    expect(step).toBe("owed");
    expect(await repo.list()).toEqual([lost]);
  });
});

describe("a rejoin request that meets the lock", () => {
  const CONV = "conv-1";
  const state = {
    logId: new Uint8Array(32).fill(9),
    tailRev: 3,
    tailHash: new Uint8Array(32).fill(4),
    head: {
      link: {
        members: [
          { userId: "me", status: "ACCEPTED", role: "MEMBER" },
          { userId: "adm", status: "ACCEPTED", role: "ADMIN" },
        ],
      },
    },
  };

  // One transaction at a time, as the write lane gives them (LocalDb).
  let lane: Promise<unknown> = Promise.resolve();
  const laned = <T>(fn: (tx: never) => Promise<T>): Promise<T> => {
    const turn = lane.then(() => db.runInTransaction(fn as never) as Promise<T>);
    lane = turn.catch(() => undefined);
    return turn;
  };

  function runtimeOver(sent: string[], signable: () => boolean): GroupLogRuntime {
    const store = new GroupLogStore();
    jest.spyOn(store, "load").mockResolvedValue(state as never);
    const runtime = new GroupLogRuntime({
      db: { runInTransaction: laned },
      store,
      selfUserId: "me",
      nowMs: () => 1_000,
      peers: {
        hasLiveDoorFrom: async () => true,
        handDoorFor: async () => ({ door: {} }),
        sendControl: async (_tx: unknown, to: string) => void sent.push(to),
      },
    } as never);
    // The request is the account's signature: locked, it throws before anything is drawn.
    jest
      .spyOn(runtime as unknown as { ownRejoinRequest: () => unknown }, "ownRejoinRequest")
      .mockImplementation(async () => {
        if (!signable()) throw new AccountIdentityLockedError();
        return { k: 1, request: {} };
      });
    return runtime;
  }

  it("is owed across a restart and asked once at the unlock", async () => {
    const sent: string[] = [];
    const before = runtimeOver(sent, () => false);
    await expect(before.requestRejoin(CONV)).resolves.toBe(0);
    expect(sent).toEqual([]);

    // The restart: a new runtime and store over the same database, the device unlocked.
    // MUTATION: the owed group kept in the runtime's memory — the new one asks nothing.
    const after = runtimeOver(sent, () => true);
    const asked = await Promise.all([after.rejoinsOwed(), after.rejoinsOwed()]);
    // MUTATION: the request not taking the debt in its transaction — asked twice.
    expect(sent).toEqual(["adm"]);
    expect(asked.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
    expect(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM group_log_rejoin_owed`).get() as { n: number },
    ).toEqual({ n: 0 });
    // Nothing is owed any more: the next unlock asks nothing.
    await after.rejoinsOwed();
    expect(sent).toEqual(["adm"]);
  });

  it("a request that meets the lock again at the unlock stays owed", async () => {
    const sent: string[] = [];
    let unlocked = false;
    const runtime = runtimeOver(sent, () => unlocked);
    await runtime.requestRejoin(CONV);
    await runtime.rejoinsOwed();
    // MUTATION: the debt deleted before the request is drawn — a re-lock loses it.
    expect(
      db.raw.prepare(`SELECT conversation_id FROM group_log_rejoin_owed`).all() as unknown[],
    ).toEqual([{ conversation_id: CONV }]);
    unlocked = true;
    await runtime.rejoinsOwed();
    expect(sent).toEqual(["adm"]);
  });
});
