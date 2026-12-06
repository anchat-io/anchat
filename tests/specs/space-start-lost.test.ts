/**
 * A `space.start` lost with its socket is asked again once.
 *
 * The first start on a device went out as the socket dropped (the app moved to
 * the background for the permission dialogs): the request never reached the
 * server and the host was told "Couldn't reach the Space". The call carries an
 * idempotency key (`<spaceId>:start`), so a transport loss is asked again, once,
 * before any error is shown — and only a transport loss.
 *
 * The real startSpace; the rpc, the database and the repositories are fakes.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  endAbandonedSpace,
  ownLiveSpaceOf,
  SpaceStartUnsettledError,
  startSpace,
  type SpaceDeps,
} from "@/core/use-cases/spaces";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";

const SPACE = {
  space_id: "s1",
  conversation_id: "group-1",
  host_user_id: "me",
  host_tier: "PREMIUM",
  max_participants: 4,
  started_at: "2026-10-27T10:00:00.000Z",
  ends_at: null,
  ended_at: null,
};

function setup(script: Array<Error | { space: typeof SPACE }>) {
  const invoke = jest.fn(async (_op: string, _payload?: unknown, _opts?: unknown) => {
    const next = script.shift();
    if (!next) throw new Error("the script ran out");
    if (next instanceof Error) throw next;
    return next;
  });
  const upsertSpace = jest.fn();
  const deps = {
    rpc: { invoke },
    db: { runInTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
    spaceRepo: { upsertSpace },
    callHistoryRepo: { insertLocal: jest.fn() },
  } as unknown as SpaceDeps;
  return { invoke, upsertSpace, deps };
}

const input = { spaceId: "s1", conversationId: "group-1" };
const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "lost its answer",
    retryable: true,
    details: { answerLost: true },
  });

describe("a lost space.start", () => {
  it("is asked again once under the same key when the answer was lost with the socket", async () => {
    const t = setup([lostAnswer(), { space: SPACE }]);
    const row = await startSpace(input, t.deps);
    // MUTATION: no second ask — the host is shown SPACE-001 for a start the
    // socket merely dropped.
    expect(t.invoke).toHaveBeenCalledTimes(2);
    expect(t.invoke.mock.calls[1]).toEqual(t.invoke.mock.calls[0]);
    expect(t.invoke.mock.calls[1][2]).toMatchObject({ idempotencyKey: "s1:start" });
    expect(row.space_id).toBe("s1");
    expect(t.upsertSpace).toHaveBeenCalledTimes(1);
  });

  it("is asked again once when the request never left the device", async () => {
    const t = setup([
      new RequestNeverSentError("no connection after 20000ms", true, "offline"),
      { space: SPACE },
    ]);
    await expect(startSpace(input, t.deps)).resolves.toMatchObject({ space_id: "s1" });
    expect(t.invoke).toHaveBeenCalledTimes(2);
  });

  it("shows the error of a second loss — asked once, not until it works", async () => {
    const t = setup([lostAnswer(), lostAnswer(), { space: SPACE }]);
    // MUTATION: a loop — a host with no network waits on an unbounded retry.
    await expect(startSpace(input, t.deps)).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(t.invoke).toHaveBeenCalledTimes(2);
    expect(t.upsertSpace).not.toHaveBeenCalled();
  });

  it("does not ask again after a refusal or a timeout", async () => {
    for (const code of ["TIER_GATE", "SPACE_LIVE", "AUTH_FORBIDDEN", "TIMEOUT"] as const) {
      const t = setup([new RpcError({ code, message: code }), { space: SPACE }]);
      // MUTATION: every error retried — a free host is asked twice for a
      // Space the server refused, and a timeout may start a Space twice.
      await expect(startSpace(input, t.deps)).rejects.toMatchObject({ code });
      expect(t.invoke).toHaveBeenCalledTimes(1);
    }
  });

  it("does not ask again of a client that was stopped", async () => {
    const t = setup([
      new RequestNeverSentError("WsRpcClient stopped", false, "stopped"),
      { space: SPACE },
    ]);
    await expect(startSpace(input, t.deps)).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(t.invoke).toHaveBeenCalledTimes(1);
  });
});

// The first ask of a lost pair reached the
// server and made the Space; the second never got out. The failure said
// "couldn't reach the Space" and the Space stood with no host.
describe("a start whose outcome is open", () => {
  const unsettled = (p: Promise<unknown>) => p.catch((e: unknown) => e);

  it("is told apart when the first ask landed and the second never left", async () => {
    const t = setup([
      lostAnswer(),
      new RequestNeverSentError("no connection after 20000ms", true, "offline"),
    ]);
    const err = await unsettled(startSpace(input, t.deps));
    // MUTATION: the plain RequestNeverSentError thrown — the host sees the
    // error, nobody ends the Space the first ask made.
    expect(err).toBeInstanceOf(SpaceStartUnsettledError);
    // …and it reads like the failure it wraps.
    expect(err).toMatchObject({ code: "NOT_CONNECTED", retryable: true });
    expect(t.upsertSpace).not.toHaveBeenCalled();
  });

  it("is told apart for a timeout, which is sent with no answer", async () => {
    const t = setup([new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true })]);
    await expect(startSpace(input, t.deps)).rejects.toBeInstanceOf(SpaceStartUnsettledError);
    expect(t.invoke).toHaveBeenCalledTimes(1);
  });

  it("is told apart for a second loss of the answer", async () => {
    const t = setup([lostAnswer(), lostAnswer()]);
    await expect(startSpace(input, t.deps)).rejects.toBeInstanceOf(SpaceStartUnsettledError);
  });

  it("is NOT when nothing was ever sent", async () => {
    const t = setup([
      new RequestNeverSentError("no connection after 20000ms", true, "offline"),
      new RequestNeverSentError("no connection after 20000ms", true, "offline"),
    ]);
    const err = await unsettled(startSpace(input, t.deps));
    // MUTATION: every transport failure unsettled — a phone that never had a
    // connection asks to end a Space that was never made.
    expect(err).toBeInstanceOf(RequestNeverSentError);
    expect(err).not.toBeInstanceOf(SpaceStartUnsettledError);
  });

  it("is NOT when the server answered, whatever came before", async () => {
    const refused = new RpcError({ code: "TIER_GATE", message: "paid tier" });
    for (const script of [[refused], [lostAnswer(), refused]]) {
      const t = setup(script);
      const err = await unsettled(startSpace(input, t.deps));
      // MUTATION: the earlier loss remembered past an answer — a refusal the
      // server gave is read as a start that may have landed.
      expect(err).toBe(refused);
    }
  });
});

describe("the live Space a start was refused for", () => {
  const refusal = (details?: Record<string, unknown>) =>
    new RpcError({ code: "SPACE_LIVE", message: "live", details });

  it("is named when this account hosts it", () => {
    expect(ownLiveSpaceOf(refusal({ space_id: "live-1", host_user_id: "me" }), "me")).toBe(
      "live-1",
    );
  });

  it("is not when another account hosts it, or the refusal is another one", () => {
    expect(ownLiveSpaceOf(refusal({ space_id: "live-1", host_user_id: "bob" }), "me")).toBeNull();
    // An older server names no host: the refusal stands as it was.
    expect(ownLiveSpaceOf(refusal({ space_id: "live-1" }), "me")).toBeNull();
    expect(ownLiveSpaceOf(refusal(), "me")).toBeNull();
    expect(
      ownLiveSpaceOf(
        new RpcError({ code: "TIER_GATE", message: "x", details: { host_user_id: "me" } }),
        "me",
      ),
    ).toBeNull();
    expect(ownLiveSpaceOf(new Error("boom"), "me")).toBeNull();
  });

  it("throws when the host is this account and the Space is not named", () => {
    expect(() => ownLiveSpaceOf(refusal({ host_user_id: "me" }), "me")).toThrow(
      "without naming it",
    );
  });
});

describe("ending a Space nobody hosts", () => {
  it("ends it, and says so", async () => {
    const t = setup([{ space: SPACE }]);
    await expect(endAbandonedSpace({ spaceId: "s1" }, t.deps)).resolves.toBe(true);
    expect(t.invoke.mock.calls[0][0]).toBe("space.end");
    expect(t.invoke.mock.calls[0][1]).toEqual({ space_id: "s1" });
  });

  it("says a Space the server never made is none to end", async () => {
    const t = setup([new RpcError({ code: "NOT_FOUND", message: "no such Space" })]);
    await expect(endAbandonedSpace({ spaceId: "s1" }, t.deps)).resolves.toBe(false);
  });

  it("throws any other failure", async () => {
    const t = setup([new RpcError({ code: "TIMEOUT", message: "timed out", retryable: true })]);
    // MUTATION: every failure read as "none made" — a Space that stays LIVE
    // is logged as if it had never existed.
    await expect(endAbandonedSpace({ spaceId: "s1" }, t.deps)).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });
});
