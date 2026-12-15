/**
 * A CONTACT's tier is `door.profile`'s, read through the door they
 * handed us; `user.tiers` is asked only for the others (a group co-member who is
 * not a contact) and for this account itself; `relationOf` decides. An account
 * this device holds no relation with is asked NOWHERE: unknown, never FREE. A contact with
 * no open door is UNKNOWN — absent, never FREE.
 *
 * The real `subscriptionService`, over an infra whose planes, door reads and
 * `user.tiers` are scripted.
 */
import { getLocalFirstInfra, setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { logger } from "@/infrastructure/logger";
import type { DoorProfileReading } from "@/infrastructure/delivery/doorProfile";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/infrastructure/delivery/planeOf", () => ({
  readRelationOf: async (id: string) =>
    ["me", "carol", "dora", "carl", "cora", "cleo", "clio", "clio-2"].includes(id)
      ? "delivery"
      : id === "zed"
        ? "none"
        : "account",
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { subscriptionService } from "@/features/subscription/services/SubscriptionService";

function infra(doors: Record<string, DoorProfileReading | Error>, tiers: Record<string, string>) {
  const asked: string[][] = [];
  const doorReads: string[] = [];
  setLocalFirstInfra({
    db: { getAll: async () => [] },
    rpc: {
      invoke: async (op: string, payload: { user_ids: string[] }) => {
        expect(op).toBe("user.tiers");
        asked.push(payload.user_ids);
        return { tiers };
      },
    },
    selfUserId: () => "me",
    isThisDeviceMember: () => true,
    whenRelationsWired: async () => true,
    relations: {
      profiles: {
        read: async (id: string) => {
          doorReads.push(id);
          const answer = doors[id];
          if (answer instanceof Error) throw answer;
          return answer ?? { kind: "no-door" };
        },
      },
    },
  } as never);
  return { asked, doorReads };
}

const read = (tier: "FREE" | "PREMIUM" | "VIP" | null): DoorProfileReading => ({
  kind: "read",
  profile: {},
  tier,
  usernameTag: null,
  tierCert: null,
});

describe("a contact's tier through its door, anyone else's from user.tiers", () => {
  it("a contact's from door.profile, a co-member's from user.tiers, each asked once on its own plane", async () => {
    const { asked, doorReads } = infra(
      { carol: read("VIP") },
      { "gus-1": "PREMIUM", carol: "FREE" },
    );
    const tiers = await subscriptionService.resolveTiersForUsers([
      { user_id: "carol" },
      { user_id: "gus-1" },
    ]);
    expect(tiers.get("carol")).toBe("VIP");
    expect(tiers.get("gus-1")).toBe("PREMIUM");
    // MUTATION: asking user.tiers for every id names the contact to the account plane (and takes its FREE).
    expect(asked).toEqual([["gus-1"]]);
    expect(doorReads).toEqual(["carol"]);
  });

  it("a contact with no open door is unknown: absent, never FREE, and user.tiers is not asked", async () => {
    const { asked } = infra({}, {});
    const tiers = await subscriptionService.resolveTiersForUsers([{ user_id: "dora" }]);
    // MUTATION: reading no-door as FREE puts dora in the map.
    expect(tiers.has("dora")).toBe(false);
    expect(asked).toEqual([]);
  });

  it("an account with no relation is asked nowhere: not user.tiers, not a door, and never FREE", async () => {
    const { asked, doorReads } = infra({}, { zed: "VIP", "gus-2": "FREE" });
    const tiers = await subscriptionService.resolveTiersForUsers([
      { user_id: "zed" },
      { user_id: "gus-2" },
    ]);
    // MUTATION: `none` sent with the account plane — `user.tiers` names a
    // stranger a lookup found, and the server learns whom this account looked at.
    expect(asked).toEqual([["gus-2"]]);
    expect(doorReads).toEqual([]);
    expect(tiers.has("zed")).toBe(false);
    expect(await subscriptionService.resolveTierStrict("zed")).toBeNull();
    expect(asked).toEqual([["gus-2"]]);
  });

  it("the strict read: a contact by its door, this account itself by user.tiers", async () => {
    const { asked, doorReads } = infra({ carol: read("PREMIUM") }, { me: "VIP" });
    expect(await subscriptionService.resolveTierStrict("carol")).toBe("PREMIUM");
    // MUTATION: sending the own strict read through relationOf asks a door this account has none of → null.
    expect(await subscriptionService.resolveTierStrict("me")).toBe("VIP");
    expect(asked).toEqual([["me"]]);
    expect(doorReads).toEqual(["carol"]);
  });

  it("one contact's failed door read leaves the others and the account plane answered", async () => {
    const { asked } = infra(
      { cora: new Error("door closed"), carl: read("VIP") },
      { "gus-3": "PREMIUM" },
    );
    const tiers = await subscriptionService.resolveTiersForUsers([
      { user_id: "cora" },
      { user_id: "carl" },
      { user_id: "gus-3" },
    ]);
    // MUTATION: no per-contact catch — the batch throws and every id is cached unknown.
    expect(tiers.get("carl")).toBe("VIP");
    expect(tiers.get("gus-3")).toBe("PREMIUM");
    expect(tiers.has("cora")).toBe(false);
    expect(asked).toEqual([["gus-3"]]);
  });

  it("before the relations are built a contact is unknown and the account plane is still asked", async () => {
    const { asked } = infra({}, { "gus-4": "VIP" });
    const cur = (
      await import("@/infrastructure/infraSingleton")
    ).getLocalFirstInfra() as unknown as {
      relations: unknown;
    };
    Object.defineProperty(cur, "relations", {
      get() {
        throw new Error("RelationsNotWiredError");
      },
    });
    const tiers = await subscriptionService.resolveTiersForUsers([
      { user_id: "dora" },
      { user_id: "gus-4" },
    ]);
    // MUTATION: relationOf read through `infra.relations` — it throws here, before the build.
    expect(tiers.get("gus-4")).toBe("VIP");
    expect(tiers.has("dora")).toBe(false);
    expect(asked).toEqual([["gus-4"]]);
  });

  describe("the launch's read waits for the relations", () => {
    // At launch the tier read ran before the account's delivery plane was wired: every
    // contact's door read failed `RelationsNotWiredError`. It waits for the fact now.
    function unwired(doors: Record<string, DoorProfileReading>, tiers: Record<string, string>) {
      const t = infra(doors, tiers);
      let settle: (wired: boolean) => void = () => undefined;
      const cur = getLocalFirstInfra() as unknown as {
        whenRelationsWired: () => Promise<boolean>;
      };
      cur.whenRelationsWired = () =>
        new Promise<boolean>(resolve => {
          settle = resolve;
        });
      return { ...t, wire: (wired: boolean) => settle(wired) };
    }
    const flush = () => new Promise(r => setTimeout(r, 0));

    it("a contact's door is read once the relations are wired, never before", async () => {
      const warn = jest.spyOn(logger, "warn");
      const t = unwired({ cleo: read("PREMIUM") }, { "gus-5": "VIP" });
      const pending = subscriptionService.resolveTiersForUsers([
        { user_id: "cleo" },
        { user_id: "gus-5" },
      ]);
      await flush();
      // MUTATION (SubscriptionService.askDoorTiers): no wait — read now, before the plane exists.
      expect(t.doorReads).toEqual([]);
      // The account plane does not wait for the doors.
      expect(t.asked).toEqual([["gus-5"]]);
      t.wire(true);
      const tiers = await pending;
      expect(t.doorReads).toEqual(["cleo"]);
      expect(tiers.get("cleo")).toBe("PREMIUM");
      expect(tiers.get("gus-5")).toBe("VIP");
      expect(warn).not.toHaveBeenCalledWith(
        "subscription.tier_door_read_failed",
        expect.anything(),
      );
      warn.mockRestore();
    });

    it("torn down before they were wired: the contact stays unknown, said, and no door is read", async () => {
      const info = jest.spyOn(logger, "info");
      const t = unwired({ clio: read("VIP") }, {});
      const pending = subscriptionService.resolveTiersForUsers([{ user_id: "clio" }]);
      await flush();
      t.wire(false);
      const tiers = await pending;
      expect(tiers.has("clio")).toBe(false);
      expect(t.doorReads).toEqual([]);
      expect(info).toHaveBeenCalledWith("subscription.tiers_not_asked", {
        reason: "relations_ended",
        count: 1,
      });
      info.mockRestore();
    });

    it("a contact never asked is no answer kept: once the relations are up it is asked at once", async () => {
      const t = unwired({ "clio-2": read("VIP") }, {});
      const pending = subscriptionService.resolveTiersForUsers([{ user_id: "clio-2" }]);
      await flush();
      t.wire(false);
      expect((await pending).has("clio-2")).toBe(false);
      // The relations come up (the admission that runs the serving again).
      (
        getLocalFirstInfra() as unknown as { whenRelationsWired: () => Promise<boolean> }
      ).whenRelationsWired = async () => true;
      // MUTATION: the never-asked contact cached as unknown for 30 s — still hidden here.
      expect(
        (await subscriptionService.resolveTiersForUsers([{ user_id: "clio-2" }])).get("clio-2"),
      ).toBe("VIP");
      expect(t.doorReads).toEqual(["clio-2"]);
    });
  });
});
