/**
 * OFFLINE was sent after the socket stopped.
 *
 * The urgent OFFLINE of an account change reached `presence.update` after
 * `rpc.stop()` (`WsRpcClient stopped`), so contacts kept seeing the old account
 * online until its heartbeat lapsed. The account now says goodbye while it can be
 * heard (`farewellPresence`), and a closed coalescer swallows every later request.
 */
const mockUpdatePresence = jest.fn();
const mockTryGetInfra = jest.fn();

jest.mock("@/core/use-cases/settings", () => ({
  updatePresence: (...args: unknown[]) => mockUpdatePresence(...args),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => mockTryGetInfra(),
}));
let mockClientReady = true;
jest.mock("@/infrastructure/sdk/client", () => ({ isClientReady: () => mockClientReady }));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PresenceCoalescer, type PresenceStatus } from "@/shared/presenceCoalescer";
import { logger } from "@/infrastructure/logger";
import {
  farewellPresence,
  forgetPresence,
  presenceFor,
  reopenPresence,
} from "@/shared/presenceSender";
import { lockStanding } from "@/shared/presenceGate";
import { RPC_ROUND_TRIP_MS } from "@/infrastructure/sync/types";

const infraOf = (self: string) => ({
  selfUserId: () => self,
  isThisDeviceMember: () => true,
  userRepo: { findById: async () => ({ ghost_trail_enabled: 0 }) },
  db: {},
  rpc: { getConnectionState: () => mockConnection },
});
let mockConnection = "connected";

const sentStatuses = () => mockUpdatePresence.mock.calls.map(([arg]) => arg.status);

beforeEach(() => {
  mockClientReady = true;
  mockConnection = "connected";
  lockStanding.set("no_lock");
  mockUpdatePresence.mockReset().mockResolvedValue("published");
  mockTryGetInfra.mockReset().mockReturnValue(infraOf("u1"));
  forgetPresence();
  (logger.debug as jest.Mock).mockClear?.();
});

describe("PresenceCoalescer.close", () => {
  it("a request after close sends nothing and logs nothing", async () => {
    const deliver = jest.fn(async (_s: PresenceStatus) => true);
    const coalescer = new PresenceCoalescer(deliver, 1500);

    coalescer.close();
    coalescer.request("OFFLINE", { urgent: true });
    coalescer.request("ONLINE");
    await coalescer.idle();

    // MUTATION: close() that only forgets — the request re-creates `wanted`
    // and the late OFFLINE goes out.
    expect(deliver).not.toHaveBeenCalled();
    expect(coalescer.isClosed).toBe(true);
  });

  it("drops a request still waiting out its settle window", async () => {
    const deliver = jest.fn(async (_s: PresenceStatus) => true);
    const timers = { set: jest.fn(() => 1), clear: jest.fn() };
    const coalescer = new PresenceCoalescer(deliver, 1500, timers);

    coalescer.request("ONLINE");
    coalescer.close();

    expect(timers.clear).toHaveBeenCalled();
    await coalescer.idle();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("farewellPresence", () => {
  it("delivers OFFLINE before it resolves, and the account says nothing after", async () => {
    presenceFor("u1");

    await farewellPresence("u1");
    expect(sentStatuses()).toEqual(["OFFLINE"]);

    // The lock standing flipping on the account change asks late.
    presenceFor("u1").request("OFFLINE", { urgent: true });
    await presenceFor("u1").idle();
    expect(sentStatuses()).toEqual(["OFFLINE"]);
  });

  it("says nothing a second time for an account that already said it", async () => {
    presenceFor("u1");

    await farewellPresence("u1");
    await farewellPresence("u1");

    expect(sentStatuses()).toEqual(["OFFLINE"]);
  });

  it("speaks for an account the hook has already replaced", async () => {
    presenceFor("u1");
    presenceFor("u2"); // the switch rendered before the lifecycle chain got here

    await farewellPresence("u1");

    expect(mockUpdatePresence.mock.calls[0][0]).toMatchObject({ userId: "u1", status: "OFFLINE" });
    // ...and left B's coalescer alone.
    expect(presenceFor("u2").isClosed).toBe(false);
  });

  it("a goodbye that never lands is bounded by the request's own lifetime plus the client wait", async () => {
    jest.useFakeTimers();
    try {
      mockUpdatePresence.mockReturnValue(new Promise(() => undefined));
      presenceFor("u1");

      let done = false;
      const farewell = farewellPresence("u1").then(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(RPC_ROUND_TRIP_MS);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(10_000);
      await farewell;

      // MUTATION: no budget — the logout waits for a socket that never answers.
      expect(done).toBe(true);
      expect(presenceFor("u1").isClosed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("an account that signs in again after the goodbye gets a live coalescer", async () => {
    presenceFor("u1");
    await farewellPresence("u1");

    forgetPresence(); // the hook's effect with no account

    expect(presenceFor("u1").isClosed).toBe(false);
  });
});

describe("a goodbye the account did not follow", () => {
  it("reopenPresence makes the same coalescer speak again", async () => {
    const held = presenceFor("u1");
    await farewellPresence("u1");
    expect(held.isClosed).toBe(true);

    reopenPresence("u1");

    // MUTATION: no reopen — the signed-in account never shows online again.
    expect(held.isClosed).toBe(false);
    held.request("ONLINE", { urgent: true });
    await held.idle();
    expect(sentStatuses()).toEqual(["OFFLINE", "ONLINE"]);
  });
});

describe("the in-place switch says goodbye while the outgoing session is valid", () => {
  it("handleAccountTap farewells the outgoing account before it repoints the session and blanks the JWT", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/features/auth/hooks/useAuthFlow.ts"),
      "utf8",
    );
    const farewell = src.indexOf("await farewellPresence(outgoingUserId)");
    const repoint = src.indexOf("getConnectionLayer().setSessionAccount(targetRootId)");
    const blank = src.indexOf("await getConnectionLayer().clearJwt()", repoint);

    // MUTATION: the farewell moved after setSessionAccount / clearJwt.
    expect(farewell).toBeGreaterThan(-1);
    expect(farewell).toBeLessThan(repoint);
    expect(repoint).toBeLessThan(blank);
  });

  it("the lifecycle chain no longer carries a second farewell", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/infraLifecycle.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/farewellPresence/);
  });
});

describe("a goodbye with nothing to say it on is skipped at once", () => {
  it.each([
    ["the rpc is not connected", () => (mockConnection = "reconnecting")],
    ["the SDK client is not ready", () => (mockClientReady = false)],
    ["no infra is up", () => mockTryGetInfra.mockReturnValue(null)],
    ["the infra is another account's", () => mockTryGetInfra.mockReturnValue(infraOf("u2"))],
  ])("%s: resolves not_connected without a wait and sends nothing", async (_name, offline) => {
    jest.useFakeTimers();
    try {
      const held = presenceFor("u1");
      offline();

      // No timer is advanced: a goodbye that waited for its budget would hang here.
      // MUTATION: no connection check — it waits out the budget on a dead socket.
      await expect(farewellPresence("u1")).resolves.toBe("not_connected");

      expect(mockUpdatePresence).not.toHaveBeenCalled();
      // Closed all the same: a late request must not reach a socket that is not there.
      expect(held.isClosed).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
