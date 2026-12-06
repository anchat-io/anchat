/**
 * The removed-device teardown logged `thisDeviceStanding.read_failed
 * {error: "[LocalDb] not initialized"}` five times.
 *
 * Root cause: `useThisDeviceStanding` ran its own database read per mounted
 * instance (useDeviceServing, InactiveDeviceBanner, DeviceAdmissionGate,
 * AccountRecoveryAlert, ...). Those are React-owned reads, not jobs of the
 * stack, so `quiesce()` never waited for them and the teardown closed the
 * database under them. The stack now reads the standing ONCE, as a lifetime job,
 * publishes it (`infra.deviceStanding()`) and emits the topic on every change of
 * the full value; the hook only subscribes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockHook: {
  subscribe?: (cb: () => void) => () => void;
  read?: () => unknown;
} = {};
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  useCallback: (fn: unknown) => fn,
  useMemo: (fn: () => unknown) => fn(),
  useSyncExternalStore: (subscribe: any, read: any) => {
    if (read !== mockHook.read) mockHook.subscribe?.(() => undefined);
    mockHook.subscribe = subscribe;
    mockHook.read = read;
    return read();
  },
}));
const mockInfra: { current: any } = { current: null };
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({
  useInfra: () => mockInfra.current,
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: {
    getState: () => ({ userId: "u1" }),
    subscribe: () => () => undefined,
  },
}));

import {
  makeStandingPublisher,
  outboxHoldOf,
  outboxHoldOfPublished,
  thisDeviceStandingTopic,
  type ThisDeviceStanding,
} from "@/infrastructure/crypto/deviceStanding";
import { InfraLifetime } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { useThisDeviceStop } from "@/presentation/hooks/useThisDeviceStop";
import { makePublishedValue } from "@/infrastructure/publishedValue";
import {
  makeOwnDevicesWatch,
  OWN_DEVICES_LOADING,
  ownDevicesTopic,
  subscribeRosterOrRemovalMoved,
  pendingDevicesTopic,
} from "@/infrastructure/sync/ownDevicesView";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import { usePendingDevices } from "@/presentation/hooks/usePendingDeviceAlert";

const SRC = join(__dirname, "../../src");
const source = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const member: ThisDeviceStanding = { kind: "member", restore: { phase: "none" } };
const inactive = (othersValid: boolean): ThisDeviceStanding => ({
  kind: "inactive",
  role: "companion",
  since: "2026-11-01T00:00:00.000Z",
  othersValid,
});

describe("the published standing emits on every change of the full value", () => {
  it("emits on a kind change, on a change inside one kind, and not on an identical reading", () => {
    const emitted: unknown[] = [];
    const publisher: ReturnType<typeof makeStandingPublisher> = makeStandingPublisher(null, () =>
      emitted.push(publisher.current()),
    );
    expect(publisher.publish(member)).toBe(true);
    expect(publisher.publish({ kind: "member", restore: { phase: "none" } })).toBe(false);
    expect(publisher.publish(inactive(true))).toBe(true);
    // Same kind, different field: the banner renders `othersValid`.
    expect(publisher.publish(inactive(false))).toBe(true);
    expect(publisher.publish(inactive(false))).toBe(false);
    // The value was already the published one when each listener ran.
    expect(emitted).toEqual([member, inactive(true), inactive(false)]);
  });
});

describe("consumers update on change", () => {
  it("useThisDeviceStanding reads the stack's value and follows the topic", () => {
    const listeners = new Map<string, Set<() => void>>();
    let value: ThisDeviceStanding | null = null;
    const publisher = makeStandingPublisher(null, () =>
      listeners.get(thisDeviceStandingTopic("u1"))?.forEach(cb => cb()),
    );
    mockInfra.current = {
      deviceStanding: publisher.current,
      emitter: {
        on: (topic: string, cb: () => void) => {
          if (!listeners.has(topic)) listeners.set(topic, new Set());
          listeners.get(topic)!.add(cb);
          return () => listeners.get(topic)!.delete(cb);
        },
      },
    };
    value = useThisDeviceStanding();
    expect(value).toBeNull();
    const seen: unknown[] = [];
    const off = mockHook.subscribe!(() => seen.push(mockHook.read!()));
    publisher.publish(member);
    publisher.publish(inactive(true));
    expect(seen).toEqual([member, inactive(true)]);
    off();
    publisher.publish(inactive(false));
    expect(seen).toHaveLength(2);
    expect(useThisDeviceStanding()).toEqual(inactive(false));
  });

  it("useThisDeviceStop is the stop kinds of the published standing", () => {
    const publisher = makeStandingPublisher({ kind: "removed", at: "t" }, () => undefined);
    mockInfra.current = {
      deviceStanding: publisher.current,
      emitter: { on: () => () => undefined },
    };
    expect(useThisDeviceStop()).toEqual({ kind: "removed", at: "t" });
    publisher.publish(member);
    expect(useThisDeviceStop()).toBeNull();
    mockInfra.current = null;
    expect(useThisDeviceStop()).toBeNull();
  });
});

describe("the hook does no database read", () => {
  it.each([
    "presentation/hooks/useThisDeviceStanding.ts",
    "presentation/hooks/useThisDeviceStop.ts",
  ])("%s reads no repository and no infra outside useInfra()", file => {
    const code = source(file).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(
      /tryGetLocalFirstInfra|getLocalFirstInfra|Repo\b|\.find\(|thisDeviceStanding\(/,
    );
    expect(code).not.toContain("read_failed");
  });

  it("no screen reads the standing itself: the admission gate asks the stack", () => {
    const gate = source("providers/DeviceAdmissionGate.tsx");
    expect(gate).not.toContain("readThisDeviceStanding");
    expect(gate).toContain("infra.refreshDeviceStanding()");
  });

  it("the stack reads it as lifetime jobs, on the roster and admission topics", () => {
    const root = source("infrastructure/CompositionRoot.ts");
    expect(root).toMatch(/lifetime\.run\("device\.standing_check"/);
    expect(root).toMatch(/jobResult\(\s*"device\.standing_refresh"/);
    expect(root).toContain("emitter.on(ownRosterTopic(userId), () => checkStanding())");
    expect(root).toContain("emitter.on(ownAdmissionTopic(userId), () => checkStanding())");
    expect(root).toContain("deviceStanding: standingPublisher.current");
  });
});

describe("the teardown race", () => {
  it("a standing read pending at teardown is waited for, and its stop error is the shutdown's", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    jest.spyOn(console, "info").mockImplementation(() => undefined);
    const lifetime = new InfraLifetime();
    let closeDb!: () => void;
    const dbClosed = new Promise<void>(resolve => (closeDb = resolve));
    // What `checkStanding` does: the read is a job of the stack.
    lifetime.run(
      "device.standing_check",
      async () => {
        await dbClosed;
        throw new Error("[LocalDb] not initialized");
      },
      err => logger.warn("device.standing_check_failed", { error: String(err) }),
    );
    lifetime.close();
    let idle = false;
    const waiting = lifetime.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false); // the quiesce waits for the read
    closeDb();
    await waiting;
    expect(idle).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the roster facts are published by the stack too", () => {
  const device = (deviceId: string) => ({
    deviceId,
    listed: true,
    contested: false,
    removal: "none" as const,
  });

  it("emits on every change of the full value, a Map included", () => {
    const emitted: unknown[] = [];
    const pub = makePublishedValue(OWN_DEVICES_LOADING, () => emitted.push(1));
    expect(pub.publish({ ...OWN_DEVICES_LOADING })).toBe(false);
    expect(pub.publish({ ...OWN_DEVICES_LOADING, loading: false })).toBe(true);
    expect(pub.publish({ ...OWN_DEVICES_LOADING, loading: false, removing: new Map() })).toBe(
      false,
    );
    const removing = new Map([["d1", "sending" as const]]);
    expect(pub.publish({ ...OWN_DEVICES_LOADING, loading: false, removing })).toBe(true);
    expect(
      pub.publish({
        ...OWN_DEVICES_LOADING,
        loading: false,
        removing: new Map([["d1", "stalled" as const]]),
      }),
    ).toBe(true);
    expect(emitted).toHaveLength(3);
  });

  it("usePendingDevices follows the stack's published devices on their topic", () => {
    const listeners = new Set<() => void>();
    const topics: string[] = [];
    const pub = makePublishedValue([device("a")], () => listeners.forEach(cb => cb()));
    mockInfra.current = {
      pendingDevices: pub.current,
      emitter: {
        on: (topic: string, cb: () => void) => {
          topics.push(topic);
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    };
    expect(usePendingDevices()).toEqual([device("a")]);
    const seen: unknown[] = [];
    mockHook.subscribe!(() => seen.push(mockHook.read!()));
    pub.publish([device("a"), device("b")]);
    expect(seen).toEqual([[device("a"), device("b")]]);
    expect(topics).toEqual([pendingDevicesTopic("u1")]);
    expect(ownDevicesTopic("u1")).not.toBe(pendingDevicesTopic("u1"));
  });

  it.each(["presentation/hooks/usePendingDeviceAlert.ts", "presentation/hooks/useOwnDevices.ts"])(
    "%s: the hook bodies read no repository, no roster and no network",
    file => {
      const code = source(file).replace(/\/\*[\s\S]*?\*\//g, "");
      // changeOwnRoster and the acknowledge handler (writes, in event handlers) stay in useOwnDevices.ts;
      // the scan is of the hooks themselves.
      const hooks = code.slice(code.search(/export function use(OwnDevices|PendingDevice)/));
      expect(hooks).not.toMatch(
        /tryGetLocalFirstInfra|\.find\(|outboxRepo|refreshOwnRoster|queuedDeviceRemovals|rpc\.|read_failed|load_failed/,
      );
      expect(hooks).toContain("useSyncExternalStore");
    },
  );

  it("the stack reads them as lifetime jobs, only while watched for the own list", () => {
    const root = source("infrastructure/CompositionRoot.ts");
    expect(root).toContain('"devices.pending_check"');
    expect(root).toContain('"devices.own_load"');
    expect(root).toContain("watchOwnDevices");
    expect(root).toMatch(/ownDevices: stopOwnDevicesWatch/);
    expect(root).toMatch(/pendingDevices: unwirePendingDevices/);
  });

  it("a pending-devices read in flight at teardown is waited for and is not a warning", async () => {
    const warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(logger, "info").mockImplementation(() => undefined);
    jest.spyOn(console, "info").mockImplementation(() => undefined);
    const lifetime = new InfraLifetime();
    let closeDb!: () => void;
    const dbClosed = new Promise<void>(resolve => (closeDb = resolve));
    lifetime.run(
      "devices.pending_check",
      async () => {
        await dbClosed;
        throw new Error("[LocalDb] not initialized");
      },
      err => logger.error("pendingDevices.read_failed", { error: String(err) }),
    );
    lifetime.close();
    let idle = false;
    const waiting = lifetime.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    closeDb();
    await waiting;
    expect(idle).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });
});

describe("identity, ordering, the watch, the hold", () => {
  it("an unchanged value keeps the published object", () => {
    const first = { a: 1 };
    const pub = makePublishedValue(first, () => undefined);
    expect(pub.publish({ a: 1 })).toBe(false);
    expect(pub.current()).toBe(first);
    const second = { a: 2 };
    pub.publish(second);
    expect(pub.current()).toBe(second);
  });

  it("an older read that finishes late never overwrites a newer one", () => {
    const pub = makePublishedValue<string>("none", () => undefined);
    const older = pub.beginRead();
    const newer = pub.beginRead();
    expect(pub.publishRead(newer, "new")).toBe(true);
    expect(pub.publishRead(older, "old")).toBe(false);
    expect(pub.current()).toBe("new");
    // The other order: the older finishes first, while a newer is running.
    const third = pub.beginRead();
    const fourth = pub.beginRead();
    expect(pub.publishRead(third, "third")).toBe(false);
    expect(pub.publishRead(fourth, "fourth")).toBe(true);
    expect(pub.isLatestRead(third)).toBe(false);
  });

  it("every reader of the stack takes a ticket", () => {
    const root = source("infrastructure/CompositionRoot.ts");
    expect(root).toContain("standingPublisher.beginRead()");
    expect(root).toContain("pendingDevicesPublisher.beginRead()");
    expect(root).toContain("ownDevicesPublisher.beginRead()");
    expect(root).toContain("publishRead(ticket");
  });

  it("a refusal carried by an overtaken standing read is not lost", () => {
    const root = source("infrastructure/CompositionRoot.ts");
    expect(root).toContain("carriedRefusal = refusal");
    expect(root).toContain("refusal ?? carriedRefusal");
  });

  describe("the own-devices watch", () => {
    function setup(closing = false) {
      const handlers = new Map<string, Set<(p?: unknown) => void>>();
      const emitter = {
        on: (topic: string, cb: (p?: unknown) => void) => {
          if (!handlers.has(topic)) handlers.set(topic, new Set());
          handlers.get(topic)!.add(cb);
          return () => handlers.get(topic)!.delete(cb);
        },
      };
      const fire = (topic: string, payload?: unknown) =>
        handlers.get(topic)?.forEach(cb => cb(payload));
      const state = { reads: 0, closing, started: 0, stopped: 0 };
      const watch = makeOwnDevicesWatch({
        closing: () => state.closing,
        start: () => {
          state.started++;
          const offs = subscribeRosterOrRemovalMoved(emitter, "u1", () => state.reads++);
          state.reads++;
          return () => {
            state.stopped++;
            offs.forEach(off => off());
          };
        },
      });
      return { watch, fire, state, handlers };
    }

    it("starts on the first watch, stops on the last release, reads nothing while unwatched", () => {
      const t = setup();
      t.fire("outbox_op_failed", { op: "device.revoke" });
      expect(t.state.reads).toBe(0);
      const a = t.watch.watch();
      const b = t.watch.watch();
      expect(t.state).toMatchObject({ started: 1, reads: 1 });
      t.fire("outbox_op_held_back", { op: "device.revoke" });
      t.fire("outbox_op_held_back", { op: "message.create" });
      t.fire(ownRosterTopic("u1"));
      expect(t.state.reads).toBe(3);
      a();
      a(); // a release is counted once
      expect(t.state.stopped).toBe(0);
      b();
      expect(t.state.stopped).toBe(1);
      const before = t.state.reads;
      t.fire("outbox_op_failed", { op: "device.revoke" });
      expect(t.state.reads).toBe(before);
      t.watch.watch();
      expect(t.state.started).toBe(2);
    });

    it("a release after the teardown does nothing and does not stop a newer watch", () => {
      const t = setup();
      const late = t.watch.watch();
      t.watch.stopAll();
      expect(t.state.stopped).toBe(1);
      const fresh = t.watch.watch();
      expect(t.state.started).toBe(2);
      late(); // the screen unmounting after the teardown
      expect(t.state.stopped).toBe(1);
      fresh();
      expect(t.state.stopped).toBe(2);
      t.watch.stopAll();
      expect(t.state.stopped).toBe(2);
    });

    it("a closing stack starts no watch", () => {
      const t = setup(true);
      t.watch.watch()();
      expect(t.state).toMatchObject({ started: 0, reads: 0 });
    });
  });

  it("the outbox hold follows the published standing exactly as the standing's own hold", () => {
    expect(outboxHoldOfPublished(null)).toBe("none");
    const admission = { kind: "admission", admission: { status: "waiting", path: "join" } } as any;
    const all: ThisDeviceStanding[] = [
      member,
      inactive(true),
      { kind: "removed", at: "t" },
      { kind: "unknown" },
      admission,
    ];
    const publisher = makeStandingPublisher(null, () => undefined);
    for (const standing of all) {
      publisher.publish(standing);
      expect(outboxHoldOfPublished(publisher.current())).toBe(outboxHoldOf(standing));
    }
  });

  it("pending devices: not read yet (null) is a different value from none ([])", () => {
    const pub = makePublishedValue<unknown[] | null>(null, () => undefined);
    expect(pub.publish([])).toBe(true);
    expect(pub.current()).toEqual([]);
    mockInfra.current = { pendingDevices: () => null, emitter: { on: () => () => undefined } };
    expect(usePendingDevices()).toEqual([]);
    expect(source("infrastructure/CompositionRoot.ts")).toMatch(
      /makePublishedValue<PendingDevice\[\] \| null>\(\s*null/,
    );
  });
});
