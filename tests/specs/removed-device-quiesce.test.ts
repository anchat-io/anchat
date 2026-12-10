/**
 * Seen on a Pixel: a removed device quiesced 34 s after its
 * connection ended, and a background job logged the removal as a failure.
 *
 *   13:43:22.790 ws.device_removed_stop
 *   13:43:52.425 senderTrust.refresh_failed  "this device was removed ..."
 *   13:43:57.123 device.removed_quiesced
 *
 * Two things were wrong, and they are kept apart:
 *   1. the quiesce of a stopped device awaited its stops one after the other
 *      with no bound, so a stop that took long held the person behind the
 *      removal screen for as long as it took;
 *   2. the sender-trust refresher met the connection's own "this device was
 *      removed" and treated it as a failure: WARN, re-queued, asked again every
 *      cooldown for as long as the process lived. The removal is a STOP, not a
 *      failure, and every background job has to know it for what it is.
 */
const mockManager = {
  requestRefresh: async () => undefined,
  on: (_event: string, _h: unknown) => undefined,
  off: (_event: string, _h: unknown) => undefined,
};
jest.mock("@/infrastructure/auth", () => ({ getJwtSessionManager: () => mockManager }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deviceStopOfError } from "@/infrastructure/crypto/deviceRemoved";
import { InfraLifetime, type SettleOutcome } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";
import { makeQuiesceOnStop, stoppedDeviceQuiesce } from "@/infrastructure/sync/quiesceOnStop";
import { ConnectionEndedForRemovalError, RpcError } from "@/infrastructure/sync/types";
import { makeDeps, makeOutbox, makeRow } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState === 0) this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
  error = jest.spyOn(logger, "error").mockImplementation(() => {});
  jest.spyOn(logger, "debug").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  FakeSocket.all = [];
});

describe("the quiesce of a device its account stopped", () => {
  it("completes at once with a row in flight on the wire at the moment of removal", async () => {
    // The real client, the real flusher, a send on an open socket that no
    // answer will ever come for — the state the device was in when it was
    // removed with a chat open.
    const client = new WsRpcClient({
      url: "wss://gateway.test/ws",
      getAuthToken: async () => "jwt",
      WebSocketImpl: FakeSocket as never,
      deviceId: async () => "pixel-1",
      pingIntervalMs: 60_000,
    });
    await client.start();
    for (let i = 0; i < 100 && FakeSocket.all[0]?.readyState !== 1; i++) await sleep(5);

    const row = makeRow({ outbox_id: "ob-live", op: "message.create", conversation_id: "c1" });
    const outbox = makeOutbox([row]);
    const { deps } = makeDeps(outbox, async () => undefined);
    deps.rpc = {
      invoke: (op: string, payload: Record<string, unknown>, opts?: object) =>
        client.invoke(op, payload, opts),
      subscribe: () => () => {},
      onStateChange: (handler: Parameters<typeof client.onStateChange>[0]) =>
        client.onStateChange(handler),
      getConnectionState: () => client.getConnectionState(),
    } as never;
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    const onWire = Date.now() + 3_000;
    while (FakeSocket.all[0].sent.length === 0 && Date.now() < onWire) await sleep(5);
    expect(FakeSocket.all[0].sent).toHaveLength(1); // the invoke is on the wire, unanswered

    const said: string[] = [];
    let settled: SettleOutcome | null = null;
    const run = makeQuiesceOnStop({
      userId: () => "u1",
      stop: async () => ({ kind: "removed", at: "t" }),
      endConnection: () => client.markDeviceRemoved(),
      quiesce: stoppedDeviceQuiesce({
        begin: () => void said.push("begin"),
        stops: { "outbox flusher": () => flusher.stop() },
        said: (stop, _userId, outcome) => {
          said.push(`quiet:${stop.kind}`);
          settled = outcome;
        },
      }),
    });

    const startedAt = Date.now();
    const outcome = await Promise.race([
      run().then(() => "quiet"),
      sleep(3_000).then(() => "hung"),
    ]);

    // MUTATION: nothing in the flusher's path ends the invoke the wire still
    // holds -> this is where 34 s would show.
    expect(outcome).toBe("quiet");
    // Everything settled: said as that, apart from "something outlived".
    expect(settled).toEqual({ outlived: [], failed: [] });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(said).toEqual(["begin", "quiet:removed"]);
    // The in-flight send was ended by the removal, not failed into the outbox.
    expect(outbox.named("markFailed")).toEqual([]);
    expect(outbox.named("scheduleRetry")).toEqual([]);
    await client.stop();
  });

  it("a stop that outlives the budget is named, left behind, and the device still says it is quiet", async () => {
    jest.useFakeTimers();
    try {
      const said: string[] = [];
      let settled: SettleOutcome | null = null;
      let finished = false;
      const quiesce = stoppedDeviceQuiesce(
        {
          begin: () => void said.push("begin"),
          stops: {
            "outbox flusher": () => new Promise<void>(() => undefined), // never settles
            "ntfy subscription": async () => void said.push("ntfy stopped"),
          },
          said: (stop, _userId, outcome) => {
            said.push(`quiet:${stop.kind}`);
            settled = outcome;
          },
        },
        10_000,
      );
      const done = quiesce({ kind: "removed", at: "t" }, "u1").then(() => (finished = true));

      await jest.advanceTimersByTimeAsync(9_999);
      expect(finished).toBe(false);
      await jest.advanceTimersByTimeAsync(2);
      await done;

      // MUTATION: the stops awaited without the budget -> `done` never settles.
      expect(finished).toBe(true);
      // The other stop ran: one stop never held the other.
      expect(said).toEqual(["begin", "ntfy stopped", "quiet:removed"]);
      // The line is told it did NOT all settle, and which stop outlived.
      expect(settled).toEqual({ outlived: ["outbox flusher"], failed: [] });
      // The reason is logged, by name, with the bound it hit.
      expect(error).toHaveBeenCalledWith(
        "infra.teardown_outlived",
        undefined,
        expect.objectContaining({ steps: ["outbox flusher"], budgetMs: 10_000 }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("a stop that fails is named and does not keep the device from saying it is quiet", async () => {
    const said: string[] = [];
    let settled: SettleOutcome | null = null;
    const quiesce = stoppedDeviceQuiesce({
      begin: () => void said.push("begin"),
      stops: {
        "outbox flusher": async () => {
          throw new Error("disk");
        },
        "ntfy subscription": async () => void said.push("ntfy stopped"),
      },
      said: (stop, _userId, outcome) => {
        said.push(`quiet:${stop.kind}`);
        settled = outcome;
      },
    });

    await quiesce({ kind: "removed", at: "t" }, "u1");

    expect(said).toEqual(["begin", "ntfy stopped", "quiet:removed"]);
    expect(settled).toEqual({ outlived: [], failed: ["outbox flusher"] });
    expect(error).toHaveBeenCalledWith(
      "infra.teardown_step_failed",
      expect.any(Error),
      expect.objectContaining({ step: "outbox flusher" }),
    );
  });
});

describe("the connection's own removal is a stop, and every job knows it", () => {
  it("the error a removed client raises is the 'removed' stop, apart from the server's own DEVICE_REVOKED", () => {
    // Two facts, two representations: the server's word is a suspicion the
    // roster review settles; the client's is the settled fact.
    expect(deviceStopOfError(new ConnectionEndedForRemovalError())).toBe("removed");
    expect(deviceStopOfError(new RpcError({ code: "DEVICE_REVOKED", message: "x" }))).toBeNull();
  });

  it("a server rpc_error frame with DEVICE_REVOKED stays a plain RpcError, and is not a stop", async () => {
    // The server's word is a suspicion the roster review settles; only the
    // client's own ended connection is the settled fact.
    const client = new WsRpcClient({
      url: "wss://gateway.test/ws",
      getAuthToken: async () => "jwt",
      WebSocketImpl: FakeSocket as never,
      deviceId: async () => "pixel-1",
      pingIntervalMs: 60_000,
    });
    await client.start();
    for (let i = 0; i < 100 && FakeSocket.all[0]?.readyState !== 1; i++) await sleep(5);
    const socket = FakeSocket.all[0];
    const call = client.invoke("sync.deltas", {});
    for (let i = 0; i < 100 && socket.sent.length === 0; i++) await sleep(5);
    const { id } = JSON.parse(socket.sent[0]) as { id: string };

    socket.onmessage?.({
      data: JSON.stringify({
        kind: "rpc_error",
        id,
        ok: false,
        error: { code: "DEVICE_REVOKED", message: "the gateway says so", retryable: false },
      }),
    });

    const err = await call.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RpcError);
    expect(err).not.toBeInstanceOf(ConnectionEndedForRemovalError);
    expect((err as RpcError).code).toBe("DEVICE_REVOKED");
    expect(deviceStopOfError(err)).toBeNull();
    await client.stop();
  });

  it("the client ends a call in flight, and refuses a later one, with that same error", async () => {
    const client = new WsRpcClient({
      url: "wss://gateway.test/ws",
      getAuthToken: async () => "jwt",
      WebSocketImpl: FakeSocket as never,
      deviceId: async () => "pixel-1",
      pingIntervalMs: 60_000,
    });
    await client.start();
    for (let i = 0; i < 100 && FakeSocket.all[0]?.readyState !== 1; i++) await sleep(5);
    const inFlight = client.invoke("sync.deltas", {});

    client.markDeviceRemoved();

    // MUTATION: a plain RpcError with the same code -> neither is a stop.
    await expect(inFlight).rejects.toBeInstanceOf(ConnectionEndedForRemovalError);
    await expect(client.invoke("sync.deltas", {})).rejects.toBeInstanceOf(
      ConnectionEndedForRemovalError,
    );
    await client.stop();
  });

  it("a refresh that meets the removal is said once at info, never re-queued, never a warning", async () => {
    jest.useFakeTimers();
    try {
      let now = 0;
      const asked: string[] = [];
      const refresher = new SenderTrustRefresher({
        refresh: async userId => {
          asked.push(userId);
          throw new ConnectionEndedForRemovalError();
        },
        reopen: async () => undefined,
        now: () => now,
      });

      refresher.request("peer-1");
      await refresher.drain();
      // Past every cooldown there is: a re-queued account would be asked again.
      now += 10 * 60_000;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      refresher.request("peer-2");
      await refresher.drain();
      await jest.advanceTimersByTimeAsync(60_000);

      // MUTATION: the stop not recognised -> `pending.add` and a refresh_failed
      // WARN, and the second request asks again.
      expect(asked).toEqual(["peer-1"]);
      expect(warn).not.toHaveBeenCalledWith("senderTrust.refresh_failed", expect.anything());
      const said = info.mock.calls.filter(([event]) => event === "senderTrust.device_stopped");
      expect(said).toHaveLength(1);
      expect(said[0][1]).toMatchObject({ userId: "peer-1", stop: "removed" });
    } finally {
      jest.useRealTimers();
    }
  });

  it("any other refresh failure is still a warning and still retried", async () => {
    jest.useFakeTimers();
    try {
      let now = 0;
      let calls = 0;
      const refresher = new SenderTrustRefresher({
        refresh: async () => {
          calls++;
          throw new RpcError({ code: "SERVICE_UNAVAILABLE", message: "gateway down" });
        },
        reopen: async () => undefined,
        now: () => now,
      });

      refresher.request("peer-1");
      await refresher.drain();
      expect(warn).toHaveBeenCalledWith("senderTrust.refresh_failed", expect.anything());

      now += 31_000;
      await jest.advanceTimersByTimeAsync(31_000);
      expect(calls).toBeGreaterThan(1);
      refresher.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it("a follow-up that meets the removal is a stop too, not senderTrust.follow_up_failed", async () => {
    jest.useFakeTimers();
    try {
      const refresher = new SenderTrustRefresher({
        refresh: async () => ({ readRoster: true }),
        reopen: async () => {
          throw new ConnectionEndedForRemovalError();
        },
        now: () => 0,
      });

      refresher.request("peer-1");
      await refresher.drain();

      expect(warn).not.toHaveBeenCalledWith("senderTrust.follow_up_failed", expect.anything());
      expect(info).toHaveBeenCalledWith(
        "senderTrust.device_stopped",
        expect.objectContaining({ stop: "removed" }),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("a job of the stack that meets the removal is said once at info, and its failure handler is not asked", async () => {
    const lifetime = new InfraLifetime();
    const onFailure = jest.fn();

    for (const label of ["sync.foreground_full", "retry.catch_up", "device_mail.drain"]) {
      lifetime.run(
        label,
        async () => {
          throw new ConnectionEndedForRemovalError();
        },
        onFailure,
      );
    }
    await lifetime.idle();

    // MUTATION: `endedByDeviceStop` not asked -> the handler warns for each job.
    expect(onFailure).not.toHaveBeenCalled();
    const said = info.mock.calls.filter(([event]) => event === "infra.job_ended_by_device_stop");
    expect(said).toHaveLength(1);
    expect(said[0][1]).toMatchObject({ stop: "removed" });
  });

  it("a job that fails with the SERVER's DEVICE_REVOKED still reaches its handler", async () => {
    const lifetime = new InfraLifetime();
    const onFailure = jest.fn();
    const fromServer = new RpcError({ code: "DEVICE_REVOKED", message: "the gateway says so" });

    lifetime.run(
      "sync.foreground_full",
      async () => {
        throw fromServer;
      },
      onFailure,
    );
    await lifetime.idle();

    expect(onFailure).toHaveBeenCalledWith(fromServer);
  });

  it("a job's own failure still reaches its handler", async () => {
    const lifetime = new InfraLifetime();
    const onFailure = jest.fn();

    lifetime.run(
      "sync.foreground_full",
      async () => {
        throw new Error("disk full");
      },
      onFailure,
    );
    await lifetime.idle();

    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

/** Block comments and `//` comments, but not a `//` inside a string such as `https://`. */
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

describe("CompositionRoot holds its stopped-device quiesce to the bounded one", () => {
  const root = readFileSync(join(__dirname, "../../src/infrastructure/CompositionRoot.ts"), "utf8");
  const at = root.indexOf("quiesce: stoppedDeviceQuiesce({");
  const end = root.indexOf("said: (stop, userId", at);
  const call = root.slice(at, end);

  it("the quiesce of a stopped device is stoppedDeviceQuiesce over the flusher and the push stop", () => {
    // MUTATION: the inline `await outboxFlusher.stop()` back -> no bound.
    expect(at).toBeGreaterThan(-1);
    // The slice has an end: a marker not found would read to the file's last character.
    expect(end).toBeGreaterThan(at);
    for (const piece of [
      "membership.set(false)",
      "syncEngine.markDeviceRemoved()",
      '"outbox flusher": () => outboxFlusher.stop()',
      '"ntfy subscription": () => stopNtfySubscription()',
    ]) {
      expect(call).toContain(piece);
    }
    expect(root).toContain("QUIESCED_EVENT[stop.kind]");
    // The quiesced line carries which of the two it is.
    expect(root).toContain("{ userId, settled: true }");
    expect(root).toContain("{ userId, settled: false, outlived, failed }");
  });

  it("the quiesce makes no dynamic import — a stop never fetches code when it runs", () => {
    // The 34 s: `await import("anchat-ntfy")` is a lazy bundle request to Metro
    // in a development build (32 s while Metro was busy).
    // MUTATION: `await import("anchat-ntfy")` back inside a stop.
    expect(withoutComments(call)).not.toMatch(/\bimport\s*\(/);
    // A static import that names it (the module's other exports ride on it).
    expect(root).toMatch(/^import \{[^}]*\bstopNtfySubscription\b[^}]*\} from "anchat-ntfy";$/m);
    const helper = readFileSync(
      join(__dirname, "../../src/infrastructure/sync/quiesceOnStop.ts"),
      "utf8",
    );
    // Comments name the import that was the cause, so only code is read.
    expect(withoutComments(helper)).not.toMatch(/\bimport\s*\(/);
  });
});
