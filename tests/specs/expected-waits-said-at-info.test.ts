/**
 * Expected states are said at info, with their reason, where they are decided; real failures
 * keep their level.
 *
 *  - a group card that waits for the server's membership (`GroupCardWaitingError`) backs off and
 *    goes through on a later attempt: a wait, never `outbox.failed`;
 *  - a step refused DEVICE_REVOKED on a device just removed from its account: its standing,
 *    `step.not_acting`, never an ERROR per step;
 *  - a device account written while the history key is held back (the device locked): a wait,
 *    never "[SeedStorage] Failed to add device account".
 */
import * as deviceKey from "anchat-device-key";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { GROUP_CARD_PUBLISH_OP, GroupCardWaitingError } from "@/infrastructure/profile/GroupCards";
import { logStepFailure, STEP_NOT_ACTING_EVENT } from "@/infrastructure/sync/failureLog";
import { ConnectionEndedForRemovalError, RpcError } from "@/infrastructure/sync/types";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";

const stub = deviceKey as unknown as {
  __setLocked: (locked: boolean) => void;
  __resetHistory: () => void;
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a group card that waits for the server is a wait, not `outbox.failed`", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;

  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, "me");
    jest.spyOn(logger, "debug").mockImplementation(() => {});
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });

  async function until(check: () => boolean, turns = 2_000): Promise<void> {
    for (let i = 0; i < turns && !check(); i++) await new Promise(r => setTimeout(r, 1));
  }

  async function runCard(publish: () => Promise<unknown>) {
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    let calls = 0;
    await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: GROUP_CARD_PUBLISH_OP,
        idempotency_key: "k-card",
        conversation_id: null,
        payload: { conversation_id: "pub-1" },
      } as never),
    );
    const made = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create(
      {
        ...made.deps,
        outbox,
        rpc: { ...made.deps.rpc, invoke: async () => ({}) },
        db: f.db,
        publishGroupCard: async () => {
          calls += 1;
          return publish();
        },
      } as never,
      { maxAttempts: 8, kickDebounceMs: 1 },
    );
    await flusher.start();
    await until(() => calls >= 1 && info.mock.calls.length + warn.mock.calls.length > 0);
    await until(() => false, 20);
    return { info, warn };
  }

  it("`membership-not-on-server`: said at info with its reason", async () => {
    const { info, warn } = await runCard(async () => {
      throw new GroupCardWaitingError("membership-not-on-server");
    });
    // MUTATION: the waiting class left to the default branch — a WARN for a row that succeeds.
    expect(warn.mock.calls.filter(([event]) => event === "outbox.failed")).toEqual([]);
    const said = info.mock.calls.filter(([event]) => event === "outbox.group_card_waiting");
    expect(said.length).toBeGreaterThanOrEqual(1);
    expect(said[0][1]).toMatchObject({
      op: GROUP_CARD_PUBLISH_OP,
      why: "membership-not-on-server",
    });
  });

  it("any other failure of the card keeps `outbox.failed`", async () => {
    const { warn } = await runCard(async () => {
      throw new Error("the card's seal failed");
    });
    expect(warn.mock.calls.some(([event]) => event === "outbox.failed")).toBe(true);
  });
});

describe("a step refused DEVICE_REVOKED is the device's standing", () => {
  it("said as `step.not_acting` with the code; a settled removal keeps its own name", () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    const revoked = new RpcError({ code: "DEVICE_REVOKED", message: "the gateway says so" });
    for (const [event, fields] of [
      ["device_session.end_failed", { reason: "bound" }],
      ["mailbox.serving_failed", {}],
      ["opk.server_count_unknown", { deviceId: "d1", detail: "prekeys.count failed" }],
    ] as const) {
      logStepFailure(event, revoked, fields);
    }
    // MUTATION: DEVICE_REVOKED left to the default — three ERRORs on every removed phone.
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(
      info.mock.calls.map(([event, f]) => [event, f as { step: string; why: string }]),
    ).toEqual([
      [
        STEP_NOT_ACTING_EVENT,
        { reason: "bound", step: "device_session.end_failed", why: "DEVICE_REVOKED" },
      ],
      [STEP_NOT_ACTING_EVENT, { step: "mailbox.serving_failed", why: "DEVICE_REVOKED" }],
      [
        STEP_NOT_ACTING_EVENT,
        {
          deviceId: "d1",
          detail: "prekeys.count failed",
          step: "opk.server_count_unknown",
          why: "DEVICE_REVOKED",
        },
      ],
    ]);
    info.mockClear();
    logStepFailure("mailbox.serving_failed", new ConnectionEndedForRemovalError());
    expect(info).toHaveBeenCalledWith(STEP_NOT_ACTING_EVENT, {
      step: "mailbox.serving_failed",
      why: "device_removed",
    });
  });

  it("another refusal keeps its ERROR", () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    jest.spyOn(logger, "info").mockImplementation(() => {});
    logStepFailure("mailbox.serving_failed", new RpcError({ code: "USER_BLOCKED", message: "no" }));
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("a device account written while the history key is held back", () => {
  beforeEach(() => stub.__resetHistory());
  afterEach(() => stub.__resetHistory());

  it("registers the ids, and says the names' wait at info, not `[SeedStorage] Failed to add device account`", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(logger, "info").mockImplementation(() => {});
    stub.__setLocked(true);
    await SeedStorage.registerDeviceAccount({
      rootId: "root-w",
      userId: "user-w",
      username: "wen",
    });
    // MUTATION: the lock left to the catch-all — a red ERROR on every locked write.
    expect(consoleError).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("device_account.names_wait", { reason: "device_locked" });
    // The entry exists, by its ids: the names wait for the unlock.
    expect(await SeedStorage.readDeviceAccountIdsStrict()).toContainEqual({
      rootId: "root-w",
      userId: "user-w",
    });
  });
});
