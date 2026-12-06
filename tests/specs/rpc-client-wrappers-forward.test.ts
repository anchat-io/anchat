/**
 * The wrappers around the socket forward what the sync engine hears of its
 * subscriptions.
 *
 * In production the engine's client is
 * `DeviceRevocationWatch(ResilientRpcClient(WsRpcClient))`. A wrapper that
 * answered `onSubscriptionHeld` with a no-op, or dropped
 * `retakeHeldSubscriptions`, would switch the whole fix off on a device while
 * every test of the socket and of the engine stayed green — the same silently
 * swallowed answer the bug was.
 */
import { DeviceRevocationWatch } from "@/infrastructure/sync/DeviceRevocationWatch";
import { ResilientRpcClient } from "@/infrastructure/sync/ResilientRpcClient";
import type { RpcClient } from "@/infrastructure/sync/types";

function inner() {
  const refused = new Set<(topics: string[]) => void>();
  const held = new Set<(code: string) => void>();
  let retakes = 0;
  let removed = 0;
  const proofs: Array<[string, number]> = [];
  const client = {
    invoke: async () => ({}),
    subscribe: () => () => {},
    getConnectionState: () => "connected",
    onStateChange: () => () => {},
    start: async () => {},
    stop: async () => {},
    onSubscriptionRefused(h: (topics: string[]) => void) {
      refused.add(h);
      return () => refused.delete(h);
    },
    onSubscriptionHeld(h: (code: string) => void) {
      held.add(h);
      return () => held.delete(h);
    },
    retakeHeldSubscriptions() {
      retakes++;
    },
    markDeviceRemoved() {
      removed++;
    },
    proveAlive: async (hint: string, maxWaitMs: number) => {
      proofs.push([hint, maxWaitMs]);
      return true;
    },
  } as unknown as RpcClient;
  return {
    client,
    refuse: (topics: string[]) => refused.forEach(h => h(topics)),
    hold: (code: string) => held.forEach(h => h(code)),
    retakes: () => retakes,
    removed: () => removed,
    proofs: () => proofs,
  };
}

function wrapped() {
  const socket = inner();
  const outer = new DeviceRevocationWatch(
    new ResilientRpcClient(socket.client),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    () => undefined,
  );
  return { socket, outer };
}

it("hears a held subscription through both wrappers, until it lets go", () => {
  const { socket, outer } = wrapped();
  const heard: string[] = [];
  const off = outer.onSubscriptionHeld!(code => heard.push(code));
  socket.hold("DEVICE_PENDING");
  off();
  socket.hold("DEVICE_EXPIRED");
  expect(heard).toEqual(["DEVICE_PENDING"]);
});

it("asks the socket for the held subscriptions through both wrappers", () => {
  const { socket, outer } = wrapped();
  outer.retakeHeldSubscriptions!();
  expect(socket.retakes()).toBe(1);
});

it("hears a refused subscription through both wrappers", () => {
  const { socket, outer } = wrapped();
  const heard: string[][] = [];
  outer.onSubscriptionRefused!(topics => heard.push(topics));
  socket.refuse(["conversation/g1"]);
  expect(heard).toEqual([["conversation/g1"]]);
});

it("ends the socket's connection for a removed device through both wrappers", () => {
  const { socket, outer } = wrapped();
  outer.markDeviceRemoved();
  // MUTATION: a wrapper answering with a no-op — the socket reconnects for a
  // device its account removed while every test of the socket stays green.
  expect(socket.removed()).toBe(1);
});

it("asks the socket to prove itself alive through both wrappers, with the verdict", async () => {
  const { socket, outer } = wrapped();
  await expect(outer.proveAlive("call_answer", 4000)).resolves.toBe(true);
  expect(socket.proofs()).toEqual([["call_answer", 4000]]);
});
