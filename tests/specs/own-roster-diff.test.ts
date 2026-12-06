/**
 * Detecting a device the owner did not add.
 *
 * The alarm this feeds is the only thing that tells an account owner someone
 * restored their recovery phrase on another phone. It has to fire on that, and
 * it has to stay silent on a first install — an alarm that fires on the
 * ordinary case is one people learn to dismiss, and then it is worth nothing
 * on the day it matters.
 */
import {
  diffOwnRoster,
  ownRosterTopic,
  parseDeviceIds,
  pendingDevicesFrom,
  devicesThatCameAndWent,
  serializeDeviceIds,
} from "@/data/crypto/v2/ownRosterDiff";
import { peerTrustStaleTopic } from "@/data/crypto/v2/peerTrust";
import { applyRosterChanged } from "@/infrastructure/sync/applyHandlers/account";

const THIS = "ios-THIS";
const OTHER = "android-OTHER";
const STRANGER = "ios-STRANGER";

describe("diffOwnRoster", () => {
  it("says nothing on the first sighting", () => {
    // A fresh install sees itself on the roster for the first time. Reporting
    // that as an addition would alarm on every new device.
    expect(diffOwnRoster(null, [THIS], THIS)).toEqual({ added: [], removed: [] });
  });

  it("never reports this device as an addition", () => {
    // It knows what it published; warning about itself is noise.
    const d = diffOwnRoster({ deviceIds: [] }, [THIS], THIS);
    expect(d.added).toEqual([]);
  });

  it("reports a device that appeared without this one adding it", () => {
    // THE CASE THAT MATTERS. Someone restored the recovery phrase elsewhere and
    // that device published itself onto the roster.
    const d = diffOwnRoster({ deviceIds: [THIS] }, [THIS, STRANGER], THIS);
    expect(d.added).toEqual([STRANGER]);
    expect(d.removed).toEqual([]);
  });

  it("reports a removal separately, and does not treat it as an addition", () => {
    // A device leaving is a revocation — someone taking a device away, the
    // opposite of the concern. Worth showing, not worth warning about.
    const d = diffOwnRoster({ deviceIds: [THIS, OTHER] }, [THIS], THIS);
    expect(d).toEqual({ added: [], removed: [OTHER] });
  });

  it("is silent when nothing changed", () => {
    expect(diffOwnRoster({ deviceIds: [THIS, OTHER] }, [OTHER, THIS], THIS)).toEqual({
      added: [],
      removed: [],
    });
  });

  it("round-trips the stored set, sorted", () => {
    // Sorted on write so a reordering can never read as a change.
    const stored = serializeDeviceIds([OTHER, THIS]);
    expect(stored).toBe(serializeDeviceIds([THIS, OTHER]));
    expect(parseDeviceIds(stored)).toEqual([OTHER, THIS].sort());
  });

  it("reads an empty stored set as no devices", () => {
    expect(parseDeviceIds("")).toEqual([]);
  });
});

/**
 * The routing in `applyRosterChanged`: one event type, two audiences.
 *
 * A contact's roster moving makes a badge stale; this account's roster moving
 * changes the device list and the settings marker. The handler tells them apart
 * by user id alone, and getting that backwards is invisible in normal use —
 * the wrong screen simply never updates, which is exactly the bug this branch
 * was added to fix.
 */
describe("applyRosterChanged routing", () => {
  const SELF = "me";
  let emitted: string[];
  let announced: Array<[string, number]>;
  let refreshes: string[];
  const tx = { emit: (topic: string) => emitted.push(topic) } as never;
  // The handler ignores the envelope; it reads only the payload.
  const event = {} as never;

  const handler = () =>
    applyRosterChanged({
      selfUserId: () => SELF,
      peerTrust: {
        announceRosterVersion: async (id: string, v: number) => {
          announced.push([id, v]);
        },
      },
      requestRosterRefresh: (id: string) => refreshes.push(id),
    } as never);

  beforeEach(() => {
    emitted = [];
    announced = [];
    refreshes = [];
  });

  it("sends this account's own roster change to the own-roster topic", async () => {
    await handler()({ user_id: SELF, roster_version: 7 }, tx, event);
    expect(emitted).toEqual([ownRosterTopic(SELF)]);
    // Our own roster is not a peer cache; nothing to mark behind.
    expect(announced).toEqual([]);
    // Reviewed through the same refresher as a contact's: that is what
    // also reopens the messages our own new device sent before this one could
    // judge it.
    expect(refreshes).toEqual([SELF]);
  });

  it("asks for a contact's roster to be refreshed, whatever screen is open", async () => {
    await handler()({ user_id: "them", roster_version: 7 }, tx, event);
    expect(refreshes).toEqual(["them"]);
  });

  it("records a contact's announced version so the fact outlives the emit", async () => {
    await handler()({ user_id: "them", roster_version: 7 }, tx, event);
    expect(announced).toEqual([["them", 7]]);
    expect(emitted).toEqual([peerTrustStaleTopic("them")]);
  });

  it("still notifies when an older event carries no version", async () => {
    await handler()({ user_id: "them" }, tx, event);
    expect(announced).toEqual([]);
    expect(emitted).toEqual([peerTrustStaleTopic("them")]);
  });

  it("emits nothing for an event with no user", async () => {
    await handler()({}, tx, event);
    expect(emitted).toEqual([]);
  });
});

const NONE: ReadonlyMap<string, "sending" | "stalled"> = new Map();

describe("pendingDevicesFrom", () => {
  it("says how far a removal from here got — still asked, never answered by it", () => {
    // Answered only when the removing link lands; until then still asked.
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: null,
          pending_device_ids: "ios-b",
          contested_device_ids: "ios-b",
          device_ids: "ios-a,ios-b",
        },
        new Map([["ios-b", "stalled" as const]]),
      ),
    ).toEqual([{ deviceId: "ios-b", listed: true, contested: true, removal: "stalled" }]);
  });

  it("names the devices the last review found, and says which are still on the account", () => {
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: null,
          pending_device_ids: "android-c,ios-b",
          contested_device_ids: "",
          device_ids: "ios-a,ios-b",
        },
        NONE,
      ),
    ).toEqual([
      // Removed by something other than this phone: still asked about.
      { deviceId: "android-c", listed: false, contested: false, removal: "none" },
      { deviceId: "ios-b", listed: true, contested: false, removal: "none" },
    ]);
  });

  it("says a removal is unknown, never none, when the removals could not be read", () => {
    // "none" would offer "That was me" for a device the owner may be removing.
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: null,
          pending_device_ids: "ios-b",
          contested_device_ids: "",
          device_ids: "ios-a,ios-b",
        },
        null,
      ),
    ).toEqual([{ deviceId: "ios-b", listed: true, contested: false, removal: "unknown" }]);
  });

  it("marks a device the owner approved here that is listed under another key", () => {
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: null,
          pending_device_ids: "ios-b",
          contested_device_ids: "ios-b",
          device_ids: "ios-a,ios-b",
        },
        NONE,
      ),
    ).toEqual([{ deviceId: "ios-b", listed: true, contested: true, removal: "none" }]);
  });

  it("names nothing on a device whose own id is listed under another key", () => {
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: "2026-09-28T00:00:00.000Z",
          pending_device_ids: "ios-b",
          contested_device_ids: "",
          device_ids: "ios-a,ios-b",
        },
        NONE,
      ),
    ).toEqual([]);
  });

  it("names nothing on a device this account has removed", () => {
    // "Was this you?" is meaningless there: it cannot act on the account, and
    // its own removal supersedes the question.
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: "2026-09-24T00:00:00.000Z",
          self_displaced_at: null,
          pending_device_ids: "ios-b",
          contested_device_ids: "",
          device_ids: "ios-a,ios-b",
        },
        NONE,
      ),
    ).toEqual([]);
  });

  it("names nothing before any review was recorded", () => {
    expect(pendingDevicesFrom(null, NONE)).toEqual([]);
    expect(
      pendingDevicesFrom(
        {
          self_revoked_at: null,
          self_displaced_at: null,
          pending_device_ids: "",
          contested_device_ids: "",
          device_ids: "ios-a",
        },
        NONE,
      ),
    ).toEqual([]);
  });
});

describe("devicesThatCameAndWent", () => {
  it("finds a device revoked since the last review that was never listed in it", () => {
    // Added and removed between two reviews: invisible to a comparison of the
    // listed devices.
    expect(
      devicesThatCameAndWent(
        { deviceIds: ["ios-a", "ios-b"], revokedIds: ["old-1"] },
        ["old-1", "ios-b", "ghost-1"],
        "ios-a",
      ),
    ).toEqual(["ghost-1"]);
  });

  it("does not count a device that was listed, or this device itself", () => {
    expect(
      devicesThatCameAndWent(
        { deviceIds: ["ios-a", "ios-b"], revokedIds: [] },
        ["ios-b", "ios-a"],
        "ios-a",
      ),
    ).toEqual([]);
  });
});
