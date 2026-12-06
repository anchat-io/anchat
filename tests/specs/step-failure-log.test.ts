/**
 * A background step's failure is said at the level of what it is (`src/infrastructure/sync/failureLog.ts`).
 *
 * Every failed pull was `logger.error("sync.wire_failed")`, a socket that
 * closed under a reconnect included, which draws a red box in a dev build on
 * every normal reconnect and reads, in the log, like a lane that stalled. Two
 * facts, two levels: a transient network failure (an `RpcError` whose code
 * `isTransientRpcCode` names: the lost answer, a request never sent, a timeout)
 * is a WARN with its code; a `LocalDbStalledError`, a refusal or a bug stays an
 * ERROR. The same for `sync.live_event_failed` and `presence.coalescer_failed`.
 */

import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import {
  logStepFailure,
  neverSentWhy,
  notActingWhy,
  transientRpcCode,
} from "@/infrastructure/sync/failureLog";
import {
  CircuitOpenError,
  ConnectionEndedForRemovalError,
  RequestNeverSentError,
  RpcError,
} from "@/infrastructure/sync/types";
import { DeviceRemovedError } from "@/infrastructure/crypto/deviceRemoved";
import { AccountEndedError } from "@/infrastructure/account/accountEnded";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { readFileSync } from "fs";
import { join } from "path";
import { LocalDbStalledError } from "@/infrastructure/db/stall";
import { PresenceCoalescer } from "@/shared/presenceCoalescer";
import { logger } from "@/infrastructure/logger";
import { makeDb, makeEmitter, makeRpc, makeSyncState } from "../helpers/sync";

const TOPIC = "user/u1/feed";
const CHAT = "conversation/c1";

/** The answer a socket that closed under the call rejects with (WsRpcClient). */
const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "RPC 'sync.deltas' lost its answer — the socket it was sent on closed",
    retryable: true,
    details: { answerLost: true },
  });
const stalled = () =>
  new LocalDbStalledError({
    code: "db.lane_stalled",
    role: "holder",
    statement: "transaction",
    sql: null,
    heldBy: "transaction",
    waiters: 0,
    heldTransactionOpen: true,
    boundMs: 1000,
    waitedCallers: [],
  });

async function settle(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;
const named = (spy: jest.SpyInstance, msg: string) => spy.mock.calls.filter(c => c[0] === msg);

beforeEach(() => {
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  warnLog = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe("which failures are transient", () => {
  // MUTATION (every RpcError transient): the VALIDATION_FAILED case fails.
  // MUTATION (only the retryable flag read): the never-sent `retryable: false`
  // case fails — the code decides, not the flag.
  it("names the code of a transient network failure, and nothing else", () => {
    expect(transientRpcCode(lostAnswer())).toBe("NOT_CONNECTED");
    expect(transientRpcCode(new RequestNeverSentError("queue full", false, "queue_full"))).toBe(
      "NOT_CONNECTED",
    );
    expect(transientRpcCode(new RpcError({ code: "TIMEOUT", message: "t" }))).toBe("TIMEOUT");
    expect(transientRpcCode(new RpcError({ code: "VALIDATION_FAILED", message: "v" }))).toBeNull();
    expect(transientRpcCode(stalled())).toBeNull();
    expect(transientRpcCode(new Error("NOT_CONNECTED"))).toBeNull();
  });

  it("says a transient one as a warn with its code, anything else as an error", () => {
    logStepFailure("probe.failed", lostAnswer(), { topic: TOPIC });
    expect(named(warnLog, "probe.failed")).toHaveLength(1);
    expect(named(warnLog, "probe.failed")[0][1]).toMatchObject({
      topic: TOPIC,
      code: "NOT_CONNECTED",
    });
    expect(named(errorLog, "probe.failed")).toHaveLength(0);

    const err = stalled();
    logStepFailure("probe.failed", err, { topic: TOPIC });
    expect(named(errorLog, "probe.failed")).toEqual([["probe.failed", err, { topic: TOPIC }]]);
  });
});

describe("a call never sent is a state, not a failure", () => {
  let infoLog: jest.SpyInstance;
  beforeEach(() => {
    infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  });

  // MUTATION (neverSentWhy read from the NOT_CONNECTED code): the lost answer
  // case turns into an info and the warn is missing.
  it("reads the why from the class, never from the code or the message", () => {
    expect(neverSentWhy(new RequestNeverSentError("a", true, "offline"))).toBe("offline");
    expect(neverSentWhy(new RequestNeverSentError("a", false, "stopped"))).toBe("stopped");
    expect(neverSentWhy(new RequestNeverSentError("a", true, "queue_full"))).toBe("queue_full");
    expect(neverSentWhy(new CircuitOpenError("open"))).toBe("circuit_open");
    expect(neverSentWhy(lostAnswer())).toBeNull();
    expect(neverSentWhy(new RpcError({ code: "NOT_CONNECTED", message: "not sent" }))).toBeNull();
    expect(neverSentWhy(new Error("not sent"))).toBeNull();
  });

  it.each([
    [
      "offline",
      new RequestNeverSentError("not sent — no connection after 20000ms", true, "offline"),
    ],
    ["stopped", new RequestNeverSentError("WsRpcClient stopped", false, "stopped")],
    ["circuit_open", new CircuitOpenError("circuit open")],
  ])("says %s as one step.not_sent at info, naming the step", (why, err) => {
    logStepFailure("probe.failed", err, { topic: TOPIC });
    expect(infoLog.mock.calls).toEqual([
      ["step.not_sent", { topic: TOPIC, step: "probe.failed", why }],
    ]);
    expect(named(warnLog, "probe.failed")).toHaveLength(0);
    expect(named(errorLog, "probe.failed")).toHaveLength(0);
  });

  it("keeps the request that went out and lost its answer a warn", () => {
    logStepFailure("probe.failed", lostAnswer());
    expect(named(warnLog, "probe.failed")).toHaveLength(1);
    expect(infoLog.mock.calls.filter(c => c[0] === "step.not_sent")).toEqual([]);
  });
});

describe("a device or stack that is not acting is a state, not an error", () => {
  const refusal = (code: string) => new RpcError({ code: code as never, message: "refused" });
  const cases: Array<[string, () => unknown, string]> = [
    ["a session not bound (DEVICE_UNBOUND)", () => refusal("DEVICE_UNBOUND"), "DEVICE_UNBOUND"],
    [
      "a session of another device (DEVICE_SESSION_MISMATCH)",
      () => refusal("DEVICE_SESSION_MISMATCH"),
      "DEVICE_SESSION_MISMATCH",
    ],
    [
      "a device waiting for approval (DEVICE_PENDING)",
      () => refusal("DEVICE_PENDING"),
      "DEVICE_PENDING",
    ],
    ["a denied device (DEVICE_DENIED)", () => refusal("DEVICE_DENIED"), "DEVICE_DENIED"],
    ["a lapsed device (DEVICE_EXPIRED)", () => refusal("DEVICE_EXPIRED"), "DEVICE_EXPIRED"],
    [
      "a connection ended for a removal",
      () => new ConnectionEndedForRemovalError(),
      "device_removed",
    ],
    ["a device the account removed", () => new DeviceRemovedError(), "device_removed"],
    ["a stack stopping under the call", () => new Error("WsRpcClient stopped"), "stack_stopped"],
    [
      "a request stopped in the air",
      () =>
        new RpcError({ code: "NOT_CONNECTED", message: "WsRpcClient stopped", retryable: false }),
      "stack_stopped",
    ],
  ];

  it.each(cases)("says %s at info, with its reason", (_name, make, why) => {
    const infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    expect(notActingWhy(make())).toBe(why);
    logStepFailure("probe.failed", make(), { topic: TOPIC });
    expect(infoLog.mock.calls).toEqual([
      ["step.not_acting", { topic: TOPIC, step: "probe.failed", why }],
    ]);
    expect(named(warnLog, "probe.failed")).toHaveLength(0);
    expect(named(errorLog, "probe.failed")).toHaveLength(0);
  });

  // MUTATION (isStopError alone): the lost answer turns into a state, and a
  // request a server may have run goes unreported.
  it("keeps a request that lost its answer a warn, and every other refusal an error", () => {
    expect(notActingWhy(lostAnswer())).toBeNull();
    logStepFailure("probe.failed", lostAnswer());
    expect(named(warnLog, "probe.failed")).toHaveLength(1);
    expect(notActingWhy(refusal("VALIDATION_FAILED"))).toBeNull();
    expect(notActingWhy(refusal("DEVICE_PENDING_APPROVAL"))).toBeNull();
    expect(notActingWhy(stalled())).toBeNull();
  });
});

describe("sync.wire_failed", () => {
  function engineWith(deltas: () => Promise<unknown>) {
    const { emitter } = makeEmitter();
    const rpc = makeRpc(deltas);
    const engine = new SyncEngine({
      rpc,
      db: makeDb(emitter),
      syncState: makeSyncState(),
      emitter,
      deviceId: async () => "device-1",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
    } as never);
    return { engine, rpc };
  }
  const wake = (rpc: ReturnType<typeof makeRpc>) =>
    rpc.deliver(TOPIC, {
      kind: "event",
      topic: TOPIC,
      seq: 1,
      type: "probe.added",
      data: {},
    } as never);

  // MUTATION (the wire catch back to logger.error): the warn is missing and
  // the error is there.
  it("is a warn with the code when the socket closed under the pull", async () => {
    const { engine, rpc } = engineWith(async () => {
      throw lostAnswer();
    });
    await engine.start();
    engine.subscribeTopic(TOPIC);
    wake(rpc);
    await settle();
    expect(named(warnLog, "sync.wire_failed").map(c => c[1])).toEqual([
      expect.objectContaining({ topic: TOPIC, seq: 1, code: "NOT_CONNECTED" }),
    ]);
    expect(named(errorLog, "sync.wire_failed")).toHaveLength(0);
    await engine.stop();
  });

  it("stays an error for a failure that is not the network's", async () => {
    const { engine, rpc } = engineWith(async () => {
      throw new RpcError({ code: "VALIDATION_FAILED", message: "bad since_seq" });
    });
    await engine.start();
    engine.subscribeTopic(TOPIC);
    wake(rpc);
    await settle();
    expect(named(errorLog, "sync.wire_failed")).toHaveLength(1);
    expect(named(warnLog, "sync.wire_failed")).toHaveLength(0);
    await engine.stop();
  });
});

describe("sync.live_event_failed", () => {
  async function liveFailure(err: Error) {
    const { emitter } = makeEmitter();
    const rpc = makeRpc();
    const engine = new SyncEngine({
      rpc,
      db: makeDb(emitter),
      syncState: makeSyncState(),
      emitter,
      deviceId: async () => "device-1",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
    } as never);
    engine.registerHandler("room.presence.changed", async () => {
      throw err;
    });
    await engine.start();
    engine.subscribeTopic(CHAT);
    rpc.deliver(CHAT, {
      kind: "event",
      topic: CHAT,
      seq: 0,
      type: "room.presence.changed",
      data: { conversation_id: "c1", user_id: "u2", action: "joined" },
    } as never);
    await settle();
    await engine.stop();
  }

  // MUTATION (the live catch back to logger.error): the transient case fails.
  it("is a warn for a transient failure, and an error for a stalled lane", async () => {
    await liveFailure(new RpcError({ code: "TIMEOUT", message: "t" }));
    expect(named(warnLog, "sync.live_event_failed").map(c => c[1])).toEqual([
      expect.objectContaining({ topic: CHAT, type: "room.presence.changed", code: "TIMEOUT" }),
    ]);
    expect(named(errorLog, "sync.live_event_failed")).toHaveLength(0);

    const err = stalled();
    await liveFailure(err);
    expect(named(errorLog, "sync.live_event_failed")).toEqual([
      ["sync.live_event_failed", err, { topic: CHAT, type: "room.presence.changed" }],
    ]);
  });
});

describe("presence.coalescer_failed", () => {
  // MUTATION (the coalescer back to logger.error): the transient case fails.
  it("is a warn for a transient failure, and an error for anything else", async () => {
    const failures: Error[] = [lostAnswer(), new Error("a bug")];
    const coalescer = new PresenceCoalescer(async () => {
      throw failures.shift()!;
    }, 0);
    coalescer.request("ONLINE", { urgent: true });
    await coalescer.idle();
    expect(named(warnLog, "presence.coalescer_failed").map(c => c[1])).toEqual([
      expect.objectContaining({ code: "NOT_CONNECTED" }),
    ]);
    expect(named(errorLog, "presence.coalescer_failed")).toHaveLength(0);

    coalescer.request("OFFLINE", { urgent: true });
    await coalescer.idle();
    expect(named(errorLog, "presence.coalescer_failed")).toHaveLength(1);
  });
});

describe("the stack's background steps that can run after the account ended", () => {
  // After this device's own vanish, the read-state reconcile still in flight
  // was refused ACCOUNT_ENDED and said `conversation.read_state_reconcile_failed` as a WARN with
  // only the message — a state of a stack being torn down, logged as a failure.
  it("says a request refused after the account ended as a state, naming the step", () => {
    const infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const err = new AccountEndedError("u1", "vanished", "sync.deltas");
    logStepFailure("conversation.read_state_reconcile_failed", err);
    expect(infoLog.mock.calls).toEqual([
      [
        "step.not_acting",
        { step: "conversation.read_state_reconcile_failed", why: "account_ended" },
      ],
    ]);
    expect(named(warnLog, "conversation.read_state_reconcile_failed")).toHaveLength(0);
    expect(named(errorLog, "conversation.read_state_reconcile_failed")).toHaveLength(0);
  });

  // MUTATION: any of these back to `logger.warn(event, { error: err.message })` — the account's
  // end, a socket that closed and a stalled lane are one WARN line again, and the case fails.
  it.each([
    "conversation.read_state_reconcile_failed",
    "groupState.departure_drain_failed",
    "delivery.roster_refresh_failed",
    "groupCrypto.rehand_failed",
    "device.standing_check_failed",
  ])("the composition root says %s through logStepFailure", event => {
    const source = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    expect(source).toContain(`logStepFailure("${event}", err`);
    expect(source).not.toMatch(
      new RegExp(`logger\\.(warn|error|info)\\(\\s*"${event.replace(".", "\\.")}"`),
    );
  });
});

describe("a door socket's failure", () => {
  // A door socket's failure is neither an RpcError nor a request never sent: every one of them,
  // the pool's own stop included, was a red ERROR.
  // MUTATION: `transientDoorFailure` left out of logStepFailure — these turn into errors.
  it.each(["unopened", "open_timeout", "closed", "timeout"] as const)(
    "says %s as a warn with its code",
    failure => {
      const err = new DoorSocketError(failure, "probe");
      logStepFailure("probe.failed", err, { topic: TOPIC });
      expect(named(warnLog, "probe.failed").map(c => c[1])).toEqual([
        expect.objectContaining({ topic: TOPIC, code: `door_socket_${failure}` }),
      ]);
      expect(named(errorLog, "probe.failed")).toHaveLength(0);
    },
  );

  // MUTATION: `backing_off` read as transient — a door waiting out its backoff, which tried
  // nothing, draws a warn per call.
  it("says a door still backing off as never sent", () => {
    const infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    logStepFailure("probe.failed", new DoorSocketError("backing_off", "backing off"));
    expect(infoLog.mock.calls).toEqual([
      ["step.not_sent", { step: "probe.failed", why: "door_socket_backing_off" }],
    ]);
    expect(named(warnLog, "probe.failed")).toHaveLength(0);
    expect(named(errorLog, "probe.failed")).toHaveLength(0);
  });

  // MUTATION: `stopped` read as transient — a closing stack draws a warn per door call.
  it("says a pool stopped under the call as a state", () => {
    const infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    logStepFailure("probe.failed", new DoorSocketError("stopped", "pool stopped"));
    expect(infoLog.mock.calls).toEqual([
      ["step.not_acting", { step: "probe.failed", why: "door_socket_stopped" }],
    ]);
    expect(named(warnLog, "probe.failed")).toHaveLength(0);
    expect(named(errorLog, "probe.failed")).toHaveLength(0);
  });
});

describe("every background step failure in the composition root goes through logStepFailure", () => {
  // Once, ~45 failure handlers of the stack's background and RPC steps said
  // `logger.warn(event, { error: String(err) | err.message })` — a socket that closed, the
  // account's end, a stalled lane and a bug were one WARN line, and the error lost its class.
  // Frozen: a site that is genuinely not a step's failure goes here, with its reason. Empty.
  const ALLOWED: ReadonlyArray<{ event: string; reason: string }> = [];

  /** Every `logger.warn(` / `logger.error(` call of the file, whole (parentheses balanced). */
  function loggerCalls(source: string): Array<{ line: number; text: string }> {
    const calls: Array<{ line: number; text: string }> = [];
    const re = /logger\.(warn|error)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) {
      let depth = 0;
      let end = m.index;
      for (let i = m.index + m[0].length - 1; i < source.length; i++) {
        if (source[i] === "(") depth++;
        else if (source[i] === ")" && --depth === 0) {
          end = i;
          break;
        }
      }
      calls.push({
        line: source.slice(0, m.index).split("\n").length,
        text: source.slice(m.index, end + 1),
      });
    }
    return calls;
  }

  // MUTATION: any handler put back to `logger.warn(event, { error: String(err) })` (or
  // `err.message`, or `logger.error(event, { error: err.message })`) — it is named here.
  it("says no failure with the error flattened to its message", () => {
    const source = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const flattened = loggerCalls(source)
      .filter(c => /String\(\s*\w+\s*\)|\b\w+\.message\b/.test(c.text))
      // `logger.error(event, err instanceof Error ? err : new Error(String(err)))` keeps the error.
      .filter(
        c => !/^logger\.error\(\s*"[^"]+",\s*\w+ instanceof Error \? \w+ : new Error/.test(c.text),
      )
      .filter(c => !ALLOWED.some(a => c.text.includes(`"${a.event}"`)))
      .map(c => `${c.line}: ${c.text.split("\n")[0]}`);
    expect(flattened).toEqual([]);
  });

  // Handlers that said a network step's failure with `logger.error(event,
  // err)` — the error kept, but a socket that closed drew the same red ERROR as a bug. A
  // background step's failure handler (the third argument of `lifetime.run`) says it through
  // `logStepFailure` and nothing else: a transient failure a WARN with its code, the rest an
  // ERROR with the error itself.
  // MUTATION: any `lifetime.run` handler put back to `logger.error(event, err)` (or a warn with
  //   the error flattened) — named here.
  it("every lifetime.run failure handler says it through logStepFailure", () => {
    const source = readFileSync(
      join(__dirname, "../../src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    const raw: string[] = [];
    const re = /lifetime\.run\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) {
      let depth = 0;
      let end = m.index;
      for (let i = m.index + m[0].length - 1; i < source.length; i++) {
        if (source[i] === "(") depth++;
        else if (source[i] === ")" && --depth === 0) {
          end = i;
          break;
        }
      }
      const text = source.slice(m.index, end + 1);
      // The handler: the call's last argument (after its last top-level comma).
      let lastComma = -1;
      let d = 0;
      for (let i = "lifetime.run(".length; i < text.length - 1; i++) {
        const ch = text[i];
        if (ch === "(" || ch === "{" || ch === "[") d++;
        else if (ch === ")" || ch === "}" || ch === "]") d--;
        // A trailing comma (prettier's) ends no argument.
        else if (ch === "," && d === 0 && text.slice(i + 1, -1).trim() !== "") lastComma = i;
      }
      const handler = text.slice(lastComma + 1);
      if (/logger\.(warn|error)\(/.test(handler)) {
        raw.push(`${source.slice(0, m.index).split("\n").length}: ${text.split("\n")[0]}`);
      }
    }
    expect(raw).toEqual([]);
  });
});
