/**
 * Whether a contact is still there: one read through the contact doors it handed this device.
 * Shared by the vanished-member pass and a send's recipient confirmation. A door answering
 * DOOR_CLOSED is recorded closed and the next one asked; none left is "no-door"; a vanish is
 * judged by its proof; anything else is the caller's.
 */
import { makeContactLiveness } from "@/infrastructure/delivery/contactLiveness";
import { RpcError } from "@/infrastructure/sync/types";
import type { HeldDoor } from "@/infrastructure/delivery/doorKeeper";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const door = (id: string): HeldDoor => ({
  kind: "contact",
  doorId: id,
  token: `tok-${id}`,
  expiresMin: 1e9,
});

function harness(answers: Array<"ok" | RpcError | Error>, held = ["d1", "d2"]) {
  const open = [...held];
  const closed: string[] = [];
  const calls: string[] = [];
  const vanished = jest.fn(async () => "vanished" as const);
  const ask = makeContactLiveness({
    doors: {
      openDoorFor: async () => (open.length ? door(open[0]) : null),
      markClosedNow: async (_peer, id) => {
        closed.push(id);
        open.splice(open.indexOf(id), 1);
      },
    },
    callWithToken: async token => {
      calls.push(token);
      const a = answers.shift() ?? "ok";
      if (a !== "ok") throw a;
      return {};
    },
    vanished,
  });
  return { ask, closed, calls, vanished };
}

const rpc = (code: string, details?: Record<string, unknown>) =>
  new RpcError({ code: code as never, message: code, details });

it("an open door that answers: the contact is there, one read", async () => {
  const h = harness(["ok"]);
  expect(await h.ask("alice")).toBe("answered");
  expect(h.calls).toEqual(["tok-d1"]);
});

it("a closed door is recorded and the next one asked", async () => {
  const h = harness([rpc("DOOR_CLOSED"), "ok"]);
  expect(await h.ask("alice")).toBe("answered");
  expect(h.closed).toEqual(["d1"]);
  expect(h.calls).toEqual(["tok-d1", "tok-d2"]);
});

it("every door closed, or none held: no door", async () => {
  // MUTATION (contactLiveness, null read as answered): a contact with no door left is live.
  expect(await harness([rpc("DOOR_CLOSED"), rpc("DOOR_CLOSED")]).ask("alice")).toBe("no-door");
  expect(await harness([], []).ask("alice")).toBe("no-door");
});

it("a vanished account's door is judged by its proof", async () => {
  const h = harness([rpc("ACCOUNT_VANISHED", { proof: { statement: "s" } })]);
  expect(await h.ask("alice")).toBe("vanished");
  expect(h.vanished).toHaveBeenCalledWith({ userId: "alice", proof: { statement: "s" } });
});

it("any other failure is the caller's, as thrown", async () => {
  // MUTATION (contactLiveness, swallowed): a network failure reads as no door.
  await expect(harness([new Error("offline")]).ask("alice")).rejects.toThrow("offline");
  await expect(harness([rpc("RATE_LIMITED")]).ask("alice")).rejects.toBeInstanceOf(RpcError);
});
