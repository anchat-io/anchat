/**
 * The gateway's admission of THIS device's session, beside AnChat's.
 *
 * Under the namespace's device policy `function` a device
 * beyond an account's first holds a restricted session until one of the
 * namespace's functions admits it; what turns the token it holds into a full
 * one is a refresh. `becomeActiveAtGateway` does that refresh and reads what
 * the gateway answered, and tells "still pending" from "the refresh failed".
 */
import {
  becomeActiveAtGateway,
  GatewayAdmissionPendingError,
  DEVICE_PENDING_APPROVAL,
} from "@/infrastructure/auth/gatewayAdmissionState";
import type { DeviceState } from "@orama-network/orama";

function deps(state: DeviceState | undefined, refresh: () => Promise<void> = async () => {}) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      refresh: async () => {
        calls.push("refresh");
        await refresh();
      },
      readState: async () => {
        calls.push("readState");
        return state;
      },
    },
  };
}

describe("becomeActiveAtGateway", () => {
  it("refreshes, then reads the state the gateway answered — in that order", async () => {
    const d = deps("active");
    await becomeActiveAtGateway(d.deps);
    // MUTATION: reading the state before the refresh sees the restricted
    // session it is about to replace.
    expect(d.calls).toEqual(["refresh", "readState"]);
  });

  it("names a session the refresh left pending, and the code is the gateway's", async () => {
    const d = deps("pending");
    // MUTATION: treating a pending state as success.
    const err = await becomeActiveAtGateway(d.deps).catch(e => e);
    expect(err).toBeInstanceOf(GatewayAdmissionPendingError);
    expect((err as GatewayAdmissionPendingError).code).toBe(DEVICE_PENDING_APPROVAL);
    expect(DEVICE_PENDING_APPROVAL).toBe("DEVICE_PENDING_APPROVAL");
  });

  it("takes a session that carries no device state as having nothing to wait for", async () => {
    // A namespace not on the `function` policy answers none: only `pending` is a refusal.
    await expect(becomeActiveAtGateway(deps(undefined).deps)).resolves.toBeUndefined();
  });

  it("lets a refresh that FAILED throw its own error, not 'still pending'", async () => {
    const boom = new Error("network down");
    const d = deps("pending", async () => {
      throw boom;
    });
    // MUTATION: swallowing the refresh error and reading the stale state —
    // two facts, one answer.
    await expect(becomeActiveAtGateway(d.deps)).rejects.toBe(boom);
    expect(d.calls).toEqual(["refresh"]);
  });
});
