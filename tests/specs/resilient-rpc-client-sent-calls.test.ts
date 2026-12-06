/**
 * `ResilientRpcClient.sentCallCount`: the count the outbox reads
 * around a row's attempt to tell a failure that spent nothing from one that was
 * tried (`spentNothing`). It counts every call that was SENT from this device,
 * settled any way, and no call that was not.
 */
import { ResilientRpcClient } from "@/infrastructure/sync/ResilientRpcClient";
import { CircuitBreaker } from "@/infrastructure/sync/CircuitBreaker";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";

function over(behaviour: () => Promise<unknown>, breaker?: CircuitBreaker) {
  const inner = { invoke: async () => behaviour() };
  return new ResilientRpcClient(inner as never, breaker);
}
const settle = (p: Promise<unknown>) => p.then(() => undefined).catch(() => undefined);

describe("sentCallCount", () => {
  it("counts a call that was answered", async () => {
    const c = over(async () => ({ ok: true }));
    await c.invoke("x", {});
    // MUTATION: the success path not counted.
    expect(c.sentCallCount()).toBe(1);
  });

  it("counts a call the server refused", async () => {
    const c = over(async () => {
      throw new RpcError({ code: "TIER_GATE", message: "no", retryable: false });
    });
    await settle(c.invoke("x", {}));
    expect(c.sentCallCount()).toBe(1);
  });

  it("counts a call that failed with something that is not an RpcError", async () => {
    const c = over(async () => {
      throw new Error("boom");
    });
    await settle(c.invoke("x", {}));
    expect(c.sentCallCount()).toBe(1);
  });

  it("counts a call whose answer was lost with its socket (a plain NOT_CONNECTED)", async () => {
    const c = over(async () => {
      throw new RpcError({
        code: "NOT_CONNECTED",
        message: "lost its answer",
        retryable: true,
        details: { answerLost: true },
      });
    });
    await settle(c.invoke("x", {}));
    expect(c.sentCallCount()).toBe(1);
  });

  it("does not count a call that was never sent", async () => {
    const c = over(async () => {
      throw new RequestNeverSentError("not sent", true, "offline");
    });
    await settle(c.invoke("x", {}));
    // MUTATION: counted on every failure — an offline phone reads as "sent".
    expect(c.sentCallCount()).toBe(0);
  });

  it("does not count a call the open circuit refused without sending", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1 });
    const c = over(async () => {
      throw new RpcError({ code: "TIMEOUT", message: "slow", retryable: true });
    }, breaker);
    await settle(c.invoke("x", {}));
    expect(c.sentCallCount()).toBe(1);
    const err = await c.invoke("x", {}).catch((e: unknown) => e);
    expect((err as RpcError).details?.circuitOpen).toBe(true);
    expect(c.sentCallCount()).toBe(1);
  });
});
