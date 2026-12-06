/**
 * What the presence deliverer refuses to send.
 *
 * `deliverPresence` is the last stop before a status is written to the local
 * database and published under the current session. It carries the Ghost Trail
 * privacy guard and the account guards, and had no test:
 *   - an update for account A must not be written under account B's infra (an
 *     account switch builds a new infra while a delivery waits on the client);
 *   - ONLINE is never published while Ghost Trail is on, and a read that cannot
 *     tell publishes nothing;
 *   - OFFLINE is never refused for ghost;
 *   - every refusal says why, in a distinct reason.
 */
const mockUpdatePresence = jest.fn();
const mockTryGetInfra = jest.fn();
let mockClientReady = true;

jest.mock("@/core/use-cases/settings", () => ({
  updatePresence: (...args: unknown[]) => mockUpdatePresence(...args),
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => mockTryGetInfra(),
}));
jest.mock("@/infrastructure/sdk/client", () => ({
  isClientReady: () => mockClientReady,
}));

import { logger } from "@/infrastructure/logger";
import { deliverPresence, forgetPresence, presenceFor } from "@/shared/presenceSender";
import { lockStanding } from "@/shared/presenceGate";

interface InfraOptions {
  self?: string | null;
  member?: boolean;
  ghost?: boolean | Error;
}

function makeInfra(options: InfraOptions = {}) {
  const { self = "u1", member = true, ghost = false } = options;
  return {
    selfUserId: () => self,
    isThisDeviceMember: () => member,
    userRepo: {
      findById: jest.fn(async () => {
        if (ghost instanceof Error) throw ghost;
        return { ghost_trail_enabled: ghost ? 1 : 0 };
      }),
    },
    db: {},
    rpc: {},
  };
}

const withheldReasons = () =>
  (logger.debug as jest.Mock).mock.calls
    .filter(([event]) => event === "presence.withheld")
    .map(([, fields]) => fields.reason);

beforeEach(() => {
  // These specs are about the account / membership / Ghost Trail guards: no App
  // Lock stands (the lock's gate has its own spec).
  lockStanding.set("no_lock");
  mockClientReady = true;
  mockUpdatePresence.mockReset().mockResolvedValue("published");
  mockTryGetInfra.mockReset();
});

describe("deliverPresence withholds, and says why", () => {
  it("no infra yet sends nothing, reason no_infra", async () => {
    mockTryGetInfra.mockReturnValue(null);
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(withheldReasons()).toEqual(["no_infra"]);
  });

  it("infra of another account sends nothing, the cross-account write", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra({ self: "someone-else" }));
    expect(await deliverPresence("u1", "OFFLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(withheldReasons()).toEqual(["other_account"]);
  });

  it("no signed-in account on the infra at all is not the asked account either", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra({ self: null }));
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(withheldReasons()).toEqual(["other_account"]);
  });

  it("a device that is not a member of its account sends nothing, reason not_member", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra({ member: false }));
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(withheldReasons()).toEqual(["not_member"]);
  });

  it("the account switched while the ghost read was in flight: nothing is written", async () => {
    const first = makeInfra();
    mockTryGetInfra.mockReturnValueOnce(first).mockReturnValue(makeInfra({ self: "u2" }));
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
    expect(withheldReasons()).toEqual(["other_account"]);
  });
});

describe("the Ghost Trail guard", () => {
  it("ONLINE is not published while Ghost Trail is on", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra({ ghost: true }));
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
  });

  it("a ghost read that fails publishes nothing — it fails closed", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra({ ghost: new Error("db closed") }));
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
    expect(mockUpdatePresence).not.toHaveBeenCalled();
  });

  it("OFFLINE is published with Ghost Trail on, and the flag is not even read", async () => {
    const infra = makeInfra({ ghost: true });
    mockTryGetInfra.mockReturnValue(infra);
    expect(await deliverPresence("u1", "OFFLINE")).toBe(true);
    expect(mockUpdatePresence).toHaveBeenCalledWith(
      { userId: "u1", status: "OFFLINE" },
      expect.anything(),
    );
    expect(infra.userRepo.findById).not.toHaveBeenCalled();
  });

  it("ONLINE with Ghost Trail off is published, and true only when it reached the server", async () => {
    mockTryGetInfra.mockReturnValue(makeInfra());
    expect(await deliverPresence("u1", "ONLINE")).toBe(true);
    mockUpdatePresence.mockResolvedValue("publish_failed");
    expect(await deliverPresence("u1", "ONLINE")).toBe(false);
  });
});

describe("the account's one coalescer", () => {
  afterEach(() => forgetPresence());

  it("the same account gets the same coalescer, another account a new one", () => {
    const a = presenceFor("u1");
    expect(presenceFor("u1")).toBe(a);
    expect(presenceFor("u2")).not.toBe(a);
  });
});
