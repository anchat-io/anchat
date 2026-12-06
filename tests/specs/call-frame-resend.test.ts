/**
 * A call frame finds its door socket closed (a hang-up's `call.end` went out
 * on the socket opened at the answer, idle for the call's length, and the peer heard the end only
 * when its ICE failed, 44 s later). It is sent once more on a fresh socket, the same frame; any
 * other failure is the caller's as it came.
 *
 * MUTATIONS (each fails the named case):
 *   - no second send                         → "sends the same frame again, once, when the socket was found closed"
 *   - a second send on any DoorSocketError   → "never sends twice after a timeout: the first may have landed"
 */
import { sendCallFrame } from "@/calling/delivery/callDoorSend";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { RpcError } from "@/infrastructure/sync/types";
import type { HeldDoor } from "@/infrastructure/delivery/interfaces";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const door = { doorId: "d".repeat(32), token: "t", expiresMin: 1, handshake: null } as HeldDoor;
const frame = { mailbox_id: "m", relay_id: "r".repeat(32), blob: "b" };

function pool(...outcomes: Array<Error | null>) {
  const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
  return {
    calls,
    call: jest.fn(async (_door: HeldDoor, op: string, payload: Record<string, unknown>) => {
      calls.push({ op, payload });
      const outcome = outcomes.shift() ?? null;
      if (outcome) throw outcome;
      return null;
    }),
  };
}

it("sends the same frame again, once, when the socket was found closed", async () => {
  const p = pool(new DoorSocketError("closed", "mailbox.relay: the socket closed"));
  await sendCallFrame(p as never, door, "mailbox.relay", frame);
  expect(p.calls).toHaveLength(2);
  expect(p.calls[1]).toEqual(p.calls[0]);
});

it("fails as it came when the fresh socket closes too", async () => {
  const p = pool(new DoorSocketError("closed", "a"), new DoorSocketError("closed", "b"));
  await expect(sendCallFrame(p as never, door, "mailbox.relay", frame)).rejects.toMatchObject({
    failure: "closed",
  });
  expect(p.calls).toHaveLength(2);
});

it("never sends twice after a timeout: the first may have landed", async () => {
  const p = pool(new DoorSocketError("timeout", "no answer"));
  await expect(sendCallFrame(p as never, door, "mailbox.relay", frame)).rejects.toMatchObject({
    failure: "timeout",
  });
  expect(p.calls).toHaveLength(1);
});

it("hands a server answer back untouched", async () => {
  const refusal = new RpcError({ code: "DOOR_CLOSED", message: "closed", retryable: false });
  const p = pool(refusal);
  await expect(sendCallFrame(p as never, door, "mailbox.deposit", frame)).rejects.toBe(refusal);
  expect(p.calls).toHaveLength(1);
});
