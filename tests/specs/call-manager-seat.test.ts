/**
 * A screen follows the CallManager's seat.
 *
 * `useCall` took the manager once per userId (`useMemo`) and turned a throw
 * into `null`. An account teardown resets the manager and the
 * overlay seats the next one only once the account serves, so a screen mounted
 * in between held `null` for good ("Call system not ready" on Start Space,
 * seen on a phone) and one mounted before held the cleaned-up instance.
 *
 * `useCallManager` reads the seat through `useSyncExternalStore` over
 * `subscribeCallManager`. These specs run it on React's real hook (spied, not
 * replaced) and drive the store the way React does: take `subscribe` and
 * `getSnapshot` from the call, subscribe, and re-read on every notification.
 * Runs the REAL CallManager; only native bridges are fakes (this suite is Node).
 */

// The signaling stack of the infra standing now (null: no infra).
let mockStack: object | null = null;
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({}),
  tryGetLocalFirstInfra: () => (mockStack ? { signaling: mockStack } : null),
}));
jest.mock("@/state/stores/authStore", () => ({ authStore: { getState: () => ({}) } }));

interface BuiltSignaling {
  resolveSubscribe: () => void;
  rejectSubscribe: (err: Error) => void;
  cleaned: number;
  resubscribed: number;
}
const signalingBuilt: BuiltSignaling[] = [];
jest.mock("@/calling/managers/CallSignaling", () => ({
  CallSignaling: class {
    private entry: BuiltSignaling;
    constructor() {
      const entry = { cleaned: 0, resubscribed: 0 } as BuiltSignaling;
      this.subscribed = new Promise<void>((resolve, reject) => {
        entry.resolveSubscribe = resolve;
        entry.rejectSubscribe = reject;
      });
      this.entry = entry;
      signalingBuilt.push(entry);
    }
    subscribed: Promise<void>;
    private stack: object | null = null;
    setOwnMediaReader() {}
    subscribeToIncomingCalls() {
      return this.subscribed.then(() => {
        this.stack = mockStack;
      });
    }
    incomingCallsStack() {
      return this.stack;
    }
    async resubscribeIncomingCalls() {
      this.entry.resubscribed += 1;
      this.stack = mockStack;
    }
    cleanup() {
      this.entry.cleaned += 1;
    }
    on() {}
  },
  sendBestEffort: (_s: string, p?: Promise<void>) => p?.catch(() => undefined),
}));
jest.mock("@/calling/audio/CallAudioController", () => ({
  CallAudioController: class {
    attach() {}
    dispose() {}
  },
}));
jest.mock("@/calling/services/CallHistoryService", () => ({ deriveStatus: () => "COMPLETED" }));
jest.mock("@/infrastructure/turn", () => ({ TurnUnavailableError: class extends Error {} }));
jest.mock("@/calling/native/CallKeepService", () => {
  const noop = () => undefined;
  const keep = new Proxy({}, { get: () => noop });
  return { getCallKeepService: () => keep };
});
jest.mock("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => ({ status: "granted" }),
  requestRecordingPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("expo-image-picker", () => ({
  getCameraPermissionsAsync: async () => ({ status: "granted" }),
  requestCameraPermissionsAsync: async () => ({ status: "granted" }),
}));
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: async () => null }));
jest.mock("react-native-webrtc", () => ({
  MediaStream: class {},
  RTCPeerConnection: class {},
  RTCSessionDescription: class {},
  RTCIceCandidate: class {},
  mediaDevices: { getUserMedia: jest.fn() },
}));
jest.mock("react", () => {
  const actual = jest.requireActual("react");
  return { ...actual, useSyncExternalStore: jest.fn(actual.useSyncExternalStore) };
});

import React from "react";
import { AppState } from "react-native";
import { logger } from "@/infrastructure/logger";
import { holdDecline } from "@/calling/managers/nativeDecline";
import {
  AccountInitGate,
  initStillWanted,
  shouldRetryCutShortInit,
} from "@/calling/managers/AccountInitGate";
import { EventEmitter } from "@/shared/EventEmitter";
import { WiringSlot } from "@/calling/managers/ListenerScope";
import { useCallManagerInitFailure } from "@/calling/hooks/useCallManager";
import {
  CallManagerUnseatedError,
  endCallsForAccountTeardown,
  peekCallManagerInitFailure,
  subscribeCallManager,
  getCallManager,
  initializeCallManager,
  peekCallManager,
  resetCallManager,
  type CallManager,
} from "@/calling/managers/CallManager";
import { useCallManager } from "@/calling/hooks/useCallManager";

// react-dom ships no types in this repo, and only its server renderer is wanted:
// it runs the real render pass, hooks included, without a DOM.
const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
};

const config = (userId: string) =>
  ({
    userId,
    turnService: () => ({ hasValidCredentials: () => true }) as never,
    rpc: () => ({ invoke: jest.fn(async () => ({})) }) as never,
    spaces: () => ({ rpc: { invoke: jest.fn(async () => ({})) } }),
    hasInfra: () => true,
  }) as never;

/**
 * A mounted screen: renders `useCallManager` on React's real render pass, then
 * does what React does after commit — subscribes with the `subscribe` it was
 * given, and renders again when told. `seen` is what the last render saw.
 */
function mountScreen(userId = "me") {
  const uses = React.useSyncExternalStore as unknown as jest.Mock;
  let latest: CallManager | null | undefined;
  let renders = 0;
  const render = () => {
    const Probe = () => {
      latest = useCallManager(userId);
      return null;
    };
    renderToString(React.createElement(Probe));
    renders += 1;
  };
  uses.mockClear();
  render();
  const [subscribe, getSnapshot] = uses.mock.calls[uses.mock.calls.length - 1] as [
    (listener: () => void) => () => void,
    () => CallManager | null,
  ];
  const unsubscribe = subscribe(render);
  return { seen: () => latest, renders: () => renders, unsubscribe, getSnapshot };
}

/** What the manager would use to refuse a ring: the call is remembered cancelled. */
const wasCancelled = (m: CallManager, callId: string): boolean =>
  (m as unknown as { wasCallIdCancelled(id: string): boolean }).wasCallIdCancelled(callId);

/** The AppState listeners added and not yet removed: what a manager leaves armed. */
let appStateLive = 0;
let appStateAdded = 0;

/** Signalings built and not cleaned up: the subscriptions the account holds. */
const liveSignalings = () => signalingBuilt.filter(b => b.cleaned === 0).length;

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(() => {
  appStateLive = 0;
  appStateAdded = 0;
  jest.spyOn(AppState, "addEventListener").mockImplementation((() => {
    appStateAdded += 1;
    appStateLive += 1;
    let removed = false;
    return {
      remove: () => {
        if (removed) return;
        removed = true;
        appStateLive -= 1;
      },
    };
  }) as never);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  resetCallManager();
  signalingBuilt.length = 0;
  mockStack = null;
});

describe("a screen follows the CallManager's seat", () => {
  it("a screen mounted before the manager is seated renders with it once seated", () => {
    const screen = mountScreen();
    // Not seated yet is a state of its own, answered as null (the account is
    // not serving), not a throw swallowed into one.
    expect(screen.seen()).toBeNull();

    const manager = getCallManager(config("me"));

    expect(screen.seen()).toBe(manager);
    expect(screen.renders()).toBe(2);
    screen.unsubscribe();
  });

  it("a screen holding a manager sees null after the reset, then the instance seated next", () => {
    const first = getCallManager(config("pix2"));
    const screen = mountScreen("pix2");
    expect(screen.seen()).toBe(first);

    // The account teardown: the cleaned-up instance must not stay in
    // the screen.
    resetCallManager();
    expect(screen.seen()).toBeNull();

    const second = getCallManager(config("pix2"));
    expect(screen.seen()).toBe(second);
    expect(screen.seen()).not.toBe(first);
    expect(peekCallManager()).toBe(second);
    screen.unsubscribe();
  });

  it("a screen mounted before the overlay's initializeCallManager sees the manager the moment it is seated", async () => {
    // The device path: the overlay builds the manager through
    // initializeCallManager once the account serves. A seat announced only
    // after initialize() would leave the screen on null for the whole subscribe.
    const screen = mountScreen("pix2");
    expect(screen.seen()).toBeNull();

    const initializing = initializeCallManager(config("pix2"));
    const seated = peekCallManager();
    expect(seated).not.toBeNull();
    expect(screen.seen()).toBe(seated);

    // Ready: the hook's manager is the same instance, now initialized.
    signalingBuilt[0].resolveSubscribe();
    expect(await initializing).toBe(seated);
    expect(screen.seen()?.isReady()).toBe(true);
    screen.unsubscribe();
  });

  it("a screen that unmounted is not told again", () => {
    const screen = mountScreen();
    screen.unsubscribe();

    getCallManager(config("me"));

    expect(screen.renders()).toBe(1);
  });

  it("a reset with nothing seated announces nothing", () => {
    const screen = mountScreen();

    resetCallManager();

    expect(screen.renders()).toBe(1);
    screen.unsubscribe();
  });
});

describe("initialize() joins the one in flight", () => {
  it("a screen that sees a seated, not yet ready manager does not run a second initialize", async () => {
    // initializeCallManager seats the manager BEFORE initialize() finishes. A
    // screen reading the seat then asks for initialize() (useCall's own effect):
    // a second run would build a second CallSignaling and subscribe twice.
    const manager = getCallManager(config("me"));
    (manager as unknown as { signalingHandler: unknown }).signalingHandler = {
      setupSignalingHandlers: jest.fn(),
    };

    const first = manager.initialize();
    const second = manager.initialize();
    expect(signalingBuilt).toHaveLength(1);
    expect(manager.isReady()).toBe(false);

    signalingBuilt[0].resolveSubscribe();
    await Promise.all([first, second]);

    expect(manager.isReady()).toBe(true);
    expect(signalingBuilt).toHaveLength(1);
    // Ready: a later call is a no-op.
    await manager.initialize();
    expect(signalingBuilt).toHaveLength(1);
  });
});

describe("a screen acts only through its own account's manager", () => {
  it("a manager seated for A is null to a hook for B, and A's own hook has it", () => {
    // The window until A's teardown resets A's manager while B's screen renders:
    // a call placed through it would go out as A.
    const forA = mountScreen("account-a");
    const forB = mountScreen("account-b");
    const managerOfA = getCallManager(config("account-a"));

    expect(forA.seen()).toBe(managerOfA);
    expect(forB.seen()).toBeNull();

    resetCallManager();
    const managerOfB = getCallManager(config("account-b"));
    expect(forA.seen()).toBeNull();
    expect(forB.seen()).toBe(managerOfB);
    forA.unsubscribe();
    forB.unsubscribe();
  });
});

describe("an initialize that fails leaves nothing behind", () => {
  it("a failed initialize then a retry builds exactly one live signaling", async () => {
    const manager = getCallManager(config("me"));
    (manager as unknown as { signalingHandler: unknown }).signalingHandler = {
      setupSignalingHandlers: jest.fn(),
    };

    const failing = manager.initialize();
    signalingBuilt[0].rejectSubscribe(new Error("subscribe refused"));
    await expect(failing).rejects.toThrow("subscribe refused");
    // The first run released its own signaling and is not holding the in-flight slot.
    expect(signalingBuilt[0].cleaned).toBeGreaterThan(0);
    expect(manager.isReady()).toBe(false);
    expect(liveSignalings()).toBe(0);

    const retry = manager.initialize();
    signalingBuilt[1].resolveSubscribe();
    await retry;

    expect(signalingBuilt).toHaveLength(2);
    expect(liveSignalings()).toBe(1);
    expect(manager.isReady()).toBe(true);
    expect(appStateLive).toBe(1);
  });

  it("the retry of a failed initializeCallManager-seated manager also ends with one live signaling", async () => {
    const initializing = initializeCallManager(config("me"));
    signalingBuilt[0].rejectSubscribe(new Error("subscribe refused"));
    await expect(initializing).rejects.toThrow("subscribe refused");

    // A screen's autoInitialize on the manager that stayed seated.
    const seated = peekCallManager() as CallManager;
    const retry = seated.initialize();
    signalingBuilt[1].resolveSubscribe();
    await retry;

    expect(liveSignalings()).toBe(1);
    expect(seated.isReady()).toBe(true);
  });
});

describe("a reset during initialize leaves no zombie", () => {
  it("reset while subscribing: no AppState listener, not ready, signaling released", async () => {
    const manager = getCallManager(config("me"));
    (manager as unknown as { signalingHandler: unknown }).signalingHandler = {
      setupSignalingHandlers: jest.fn(),
    };

    const initializing = manager.initialize();
    resetCallManager();
    const cleanedByReset = signalingBuilt[0].cleaned;
    signalingBuilt[0].resolveSubscribe();
    await initializing;

    // The subscribe landed after the reset's own cleanup: released again.
    expect(signalingBuilt[0].cleaned).toBeGreaterThan(cleanedByReset);
    expect(manager.isReady()).toBe(false);
    expect(manager.getAudioController()).toBeNull();
    expect(appStateAdded).toBe(0);
    expect(appStateLive).toBe(0);
    expect(liveSignalings()).toBe(0);
  });

  it("initializeCallManager torn down while subscribing rejects and does not send held declines", async () => {
    holdDecline("held-call", "me");
    const initializing = initializeCallManager(config("me"));
    const declined = jest.fn(async () => undefined);
    (peekCallManager() as unknown as { declineUnseated: unknown }).declineUnseated = declined;
    resetCallManager();
    signalingBuilt[0].resolveSubscribe();

    // Not a ready manager handed back: a cut-short init says so.
    await expect(initializing).rejects.toBeInstanceOf(CallManagerUnseatedError);

    // The account is gone: its held decline is not sent through a cleaned manager.
    expect(declined).not.toHaveBeenCalled();
    expect(peekCallManager()).toBeNull();
    expect(appStateLive).toBe(0);
  });
});

describe("announcing the seat", () => {
  it("a subscriber notified of the seat already finds the held declines marked", () => {
    holdDecline("held-call", "me");
    let marked: boolean | null = null;
    const stop = subscribeCallManager(() => {
      const seated = peekCallManager();
      if (!seated) return;
      marked = (
        seated as unknown as { recentlyCancelledCallIds: Map<string, unknown> | Set<string> }
      ).recentlyCancelledCallIds.has("held-call");
    });

    void initializeCallManager(config("me"));

    expect(marked).toBe(true);
    stop();
  });

  it("a throwing listener is logged and neither stops the others nor breaks a reset", () => {
    const logged = jest.spyOn(logger, "error").mockImplementation(() => {});
    const heard = jest.fn();
    const stopBad = subscribeCallManager(() => {
      throw new Error("a screen failed");
    });
    const stopGood = subscribeCallManager(heard);

    getCallManager(config("me"));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(() => resetCallManager()).not.toThrow();
    expect(heard).toHaveBeenCalledTimes(2);
    expect(peekCallManager()).toBeNull();
    expect(logged).toHaveBeenCalledWith(
      "call.seat_listener_failed",
      expect.objectContaining({ error: expect.stringContaining("a screen failed") }),
    );

    stopBad();
    stopGood();
  });
});

describe("the snapshot useSyncExternalStore reads", () => {
  it("getSnapshot returns the identical value on every read, and null for another account", () => {
    // React calls getSnapshot on every render and compares with Object.is: a new
    // value per call is an endless re-render.
    const manager = getCallManager(config("me"));
    const mine = mountScreen("me");
    const other = mountScreen("someone-else");

    expect(mine.getSnapshot()).toBe(manager);
    expect(mine.getSnapshot()).toBe(mine.getSnapshot());
    expect(other.getSnapshot()).toBeNull();
    expect(other.getSnapshot()).toBe(other.getSnapshot());

    resetCallManager();
    expect(mine.getSnapshot()).toBeNull();
    expect(mine.getSnapshot()).toBe(mine.getSnapshot());
    mine.unsubscribe();
    other.unsubscribe();
  });
});

describe("a same-account re-seat while the first is subscribing", () => {
  it("joins the first manager, so the declines it took are still sent", async () => {
    // GlobalCallOverlay asks again for the same account while the first ask is
    // subscribing. A second manager would clean and unseat the first, and the
    // decline the first took from `held` would die with it: the call, declined
    // from the phone's own surface, would ring.
    holdDecline("held-call", "me");
    const first = initializeCallManager(config("me"));
    const seated = peekCallManager() as CallManager;
    const declined = jest.fn(async () => undefined);
    (seated as unknown as { declineUnseated: unknown }).declineUnseated = declined;

    const second = initializeCallManager(config("me"));
    expect(peekCallManager()).toBe(seated);
    expect(signalingBuilt).toHaveLength(1);

    signalingBuilt[0].resolveSubscribe();
    expect(await first).toBe(seated);
    expect(await second).toBe(seated);
    expect(seated.isReady()).toBe(true);
    expect(declined).toHaveBeenCalledTimes(1);
    expect(declined).toHaveBeenCalledWith("held-call", { kind: "direct" });
    expect(
      (
        seated as unknown as { recentlyCancelledCallIds: Map<string, unknown> }
      ).recentlyCancelledCallIds.has("held-call"),
    ).toBe(true);
  });

  it("a later ask, once the first is ready, is handed the same manager and nothing is rebuilt", async () => {
    const first = initializeCallManager(config("me"));
    signalingBuilt[0].resolveSubscribe();
    const ready = await first;
    const cleanup = jest.spyOn(ready, "cleanup");

    const again = await initializeCallManager({
      ...(config("me") as object),
      displayName: "New Name",
    } as never);

    expect(again).toBe(ready);
    expect(peekCallManager()).toBe(ready);
    expect(signalingBuilt).toHaveLength(1);
    expect(cleanup).not.toHaveBeenCalled();
    expect(ready.getDisplayName()).toBe("New Name");
  });

  it("a call declined from the phone's surface never rings after a second initializeCallManager for the account", async () => {
    const first = initializeCallManager(config("me"));
    signalingBuilt[0].resolveSubscribe();
    const ready = await first;
    // The decline the server took: cancelled and declined on this manager.
    ready.markCallIdDeclined("declined-call");
    expect(wasCancelled(ready, "declined-call")).toBe(true);

    const again = await initializeCallManager(config("me"));

    expect(again).toBe(ready);
    expect(wasCancelled(again, "declined-call")).toBe(true);
  });

  it("a seated manager of the account that was never brought up is brought up, not swapped", async () => {
    const seatedOnly = getCallManager(config("me"));
    const heard = jest.fn();
    const stop = subscribeCallManager(heard);

    const bringing = initializeCallManager(config("me"));
    signalingBuilt[0].resolveSubscribe();

    expect(await bringing).toBe(seatedOnly);
    expect(seatedOnly.isReady()).toBe(true);
    expect(heard).not.toHaveBeenCalled();
    stop();
  });

  it("another account seated over a subscribing manager cuts the first short and drops its declines", async () => {
    holdDecline("held-call", "account-a");
    const first = initializeCallManager(config("account-a"));
    const firstManager = peekCallManager() as CallManager;
    const declined = jest.fn(async () => undefined);
    (firstManager as unknown as { declineUnseated: unknown }).declineUnseated = declined;

    const second = initializeCallManager(config("account-b"));
    signalingBuilt[0].resolveSubscribe();
    signalingBuilt[1].resolveSubscribe();

    await expect(first).rejects.toBeInstanceOf(CallManagerUnseatedError);
    const secondManager = await second;
    expect(secondManager.getUserId()).toBe("account-b");
    // B ends with a manager of its own that is ready, seated and subscribed.
    expect(secondManager.isReady()).toBe(true);
    expect(peekCallManager()).toBe(secondManager);
    expect(declined).not.toHaveBeenCalled();
  });
});

describe("the adopt path", () => {
  it("an in-call manager of the same user is kept: same instance, no announce, no cleanup", async () => {
    const manager = getCallManager(config("me"));
    (manager as unknown as { isInCall: () => boolean }).isInCall = () => true;
    const cleanup = jest.spyOn(manager, "cleanup");
    const heard = jest.fn();
    const stop = subscribeCallManager(heard);

    const adopted = await initializeCallManager(config("me"));

    expect(adopted).toBe(manager);
    expect(peekCallManager()).toBe(manager);
    expect(heard).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    stop();
  });
});

describe("the overlay's init gate is per account", () => {
  it("one account's init in flight does not block another's, and ends only its own entry", () => {
    const gate = new AccountInitGate();

    expect(gate.begin("account-a")).toBe(true);
    expect(gate.begin("account-a")).toBe(false);
    // The switch: B starts while A's init is still running.
    expect(gate.begin("account-b")).toBe(true);

    // A's init finishes (cut short): B's entry stands.
    gate.end("account-a");
    expect(gate.begin("account-b")).toBe(false);
    expect(gate.begin("account-a")).toBe(true);
  });

  it("A's init cut short by B seated: B's init runs on the gate and B ends with a ready manager", async () => {
    // What GlobalCallOverlay's effect does for each account, in order.
    const gate = new AccountInitGate();
    const retries: string[] = [];
    let serving: { userId: string | null; deviceServing: boolean } = {
      userId: "account-a",
      deviceServing: true,
    };
    const runInit = async (userId: string) => {
      if (!gate.begin(userId)) return null;
      let cutShort = false;
      try {
        return await initializeCallManager(config(userId));
      } catch (err) {
        cutShort = err instanceof CallManagerUnseatedError;
        return null;
      } finally {
        const rerunWanted = gate.end(userId);
        if (cutShort && shouldRetryCutShortInit(userId, { ...serving, rerunWanted })) {
          retries.push(userId);
        }
      }
    };

    const initA = runInit("account-a");
    serving = { userId: "account-b", deviceServing: true };
    const initB = runInit("account-b");
    signalingBuilt[0].resolveSubscribe();
    signalingBuilt[1].resolveSubscribe();

    expect(await initA).toBeNull();
    const managerB = await initB;
    expect(managerB?.getUserId()).toBe("account-b");
    expect(managerB?.isReady()).toBe(true);
    expect(peekCallManager()).toBe(managerB);
    // The switch started B's init; A's cut is not retried.
    expect(retries).toEqual([]);
  });

  it("a cut-short init is retried only when a run was refused behind it and its account serves now", () => {
    const now = (userId: string | null, deviceServing: boolean, rerunWanted: boolean) => ({
      userId,
      deviceServing,
      rerunWanted,
    });
    expect(shouldRetryCutShortInit("me", now("me", true, true))).toBe(true);
    // Nothing wanted behind it: a teardown or a switch, not a re-login.
    expect(shouldRetryCutShortInit("me", now("me", true, false))).toBe(false);
    expect(shouldRetryCutShortInit("me", now("me", false, true))).toBe(false);
    expect(shouldRetryCutShortInit("me", now("other", true, true))).toBe(false);
    expect(shouldRetryCutShortInit("me", now(null, false, true))).toBe(false);
  });

  it("the gate remembers a refused run for that account only, and says so once", () => {
    const gate = new AccountInitGate();
    expect(gate.begin("me")).toBe(true);
    expect(gate.begin("me")).toBe(false);
    expect(gate.begin("other")).toBe(true);

    expect(gate.end("me")).toBe(true);
    expect(gate.end("other")).toBe(false);
    // Said once: the refusal is consumed.
    expect(gate.begin("me")).toBe(true);
    expect(gate.end("me")).toBe(false);
  });
});

describe("the wiring of a reused manager is per manager and idempotent", () => {
  /** What the overlay's init body does for one run: take the old wiring off, put one on. */
  function wireOnce(
    slot: WiringSlot,
    manager: CallManager,
    callKeep: EventEmitter,
    handled: string[],
  ) {
    let scope: ReturnType<WiringSlot["begin"]> | null = null;
    const wire = () => scope ?? (scope = slot.begin());
    wire().on(callKeep, "callAnswered", () => handled.push("callAnswered"));
    wire().on(manager, "call:started", () => handled.push("call:started"));
    wire().on(manager, "call:error", () => handled.push("call:error"));
  }

  it("wiring the same manager twice leaves exactly one handler per event, and each fires once", () => {
    const manager = getCallManager(config("me"));
    const callKeep = new EventEmitter();
    const slot = new WiringSlot();
    const handled: string[] = [];

    wireOnce(slot, manager, callKeep, handled);
    wireOnce(slot, manager, callKeep, handled);

    expect(manager.listenerCount("call:started")).toBe(1);
    expect(manager.listenerCount("call:error")).toBe(1);
    expect(callKeep.listenerCount("callAnswered")).toBe(1);
    manager.emit("call:started");
    callKeep.emit("callAnswered");
    expect(handled).toEqual(["call:started", "callAnswered"]);
  });

  it("dispose (the overlay unmounting) takes every handler off, the native surface's too", () => {
    const manager = getCallManager(config("me"));
    const callKeep = new EventEmitter();
    const slot = new WiringSlot();
    const handled: string[] = [];
    wireOnce(slot, manager, callKeep, handled);

    slot.dispose();
    slot.dispose();

    expect(manager.listenerCount("call:started")).toBe(0);
    expect(callKeep.listenerCount("callAnswered")).toBe(0);
    manager.emit("call:started");
    expect(handled).toEqual([]);
  });

  it("the overlay attaches nothing but through the wiring scope", () => {
    // MUTATION: a raw manager.on / callKeep.on in the init body wires twice on a re-run.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path") as typeof import("node:path");
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "calling", "components", "GlobalCallOverlay.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/\bmanager\.on\(/);
    expect(source).not.toMatch(/\bcallKeep\.on\(/);
    expect(source.match(/wire\(\)\.on\(/g)?.length).toBeGreaterThanOrEqual(18);
  });
});

describe("sign-out and sign-in while the init is in flight", () => {
  /** What GlobalCallOverlay's init effect does for one account: gate, init, retry when wanted. */
  function overlay(serving: { userId: string | null; deviceServing: boolean }) {
    const gate = new AccountInitGate();
    const runs: string[] = [];
    const runInit = async (userId: string): Promise<void> => {
      if (!gate.begin(userId)) return;
      runs.push(userId);
      let cutShort = false;
      try {
        await initializeCallManager(config(userId));
      } catch (err) {
        if (!(err instanceof CallManagerUnseatedError)) throw err;
        cutShort = true;
      } finally {
        const rerunWanted = gate.end(userId);
        if (cutShort && shouldRetryCutShortInit(userId, { ...serving, rerunWanted })) {
          await runInit(userId);
        }
      }
    };
    return { runInit, runs };
  }
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));

  it("A signs out and in during A's init: the refused run is remembered and A ends with a ready manager", async () => {
    const overlayOfA = overlay({ userId: "me", deviceServing: true });
    const first = overlayOfA.runInit("me");
    // Sign-out: the account's teardown resets the manager under the init.
    await endCallsForAccountTeardown("me");
    // Sign-in: the effect runs again and the gate refuses it (the first still runs).
    await overlayOfA.runInit("me");
    expect(overlayOfA.runs).toEqual(["me"]);

    signalingBuilt[0].resolveSubscribe();
    await settle();
    // The cut-short init started the refused run again.
    expect(signalingBuilt).toHaveLength(2);
    signalingBuilt[1].resolveSubscribe();
    await first;

    const seated = peekCallManager();
    expect(seated?.getUserId()).toBe("me");
    expect(seated?.isReady()).toBe(true);
    expect(overlayOfA.runs).toEqual(["me", "me"]);
  });

  it("A signs out during A's init and stays out: no retry, no manager for the erased account", async () => {
    const overlayOfA = overlay({ userId: "me", deviceServing: true });
    const first = overlayOfA.runInit("me");
    await endCallsForAccountTeardown("me");
    signalingBuilt[0].resolveSubscribe();
    await first;

    expect(overlayOfA.runs).toEqual(["me"]);
    expect(signalingBuilt).toHaveLength(1);
    expect(peekCallManager()).toBeNull();
  });
});

describe("an init that resumed late does not wire", () => {
  const manager = { m: "manager-of-a" };
  const base = {
    userId: "account-a",
    manager,
    seated: manager,
    serving: { userId: "account-a", deviceServing: true },
    wiringDisposed: false,
  };

  it("wired only while it is still the seated manager of the account serving, with the owner mounted", () => {
    expect(initStillWanted(base)).toBe(true);
    // Another account's manager was seated meanwhile (a switch, or a re-login's new one).
    expect(initStillWanted({ ...base, seated: { m: "manager-of-b" } })).toBe(false);
    expect(initStillWanted({ ...base, seated: null })).toBe(false);
    expect(
      initStillWanted({ ...base, serving: { userId: "account-b", deviceServing: true } }),
    ).toBe(false);
    expect(
      initStillWanted({ ...base, serving: { userId: "account-a", deviceServing: false } }),
    ).toBe(false);
    expect(initStillWanted({ ...base, wiringDisposed: true })).toBe(false);
  });

  it("a wiring slot whose owner is gone refuses to attach, and attaches again once mounted", () => {
    const manager = getCallManager(config("me"));
    const slot = new WiringSlot();
    const handled: string[] = [];
    slot.begin().on(manager, "call:started", () => handled.push("old"));

    slot.dispose();
    expect(slot.isDisposed()).toBe(true);
    expect(manager.listenerCount("call:started")).toBe(0);
    expect(() => slot.begin()).toThrow("disposed");

    // StrictMode's remount: the same slot, mounted again.
    slot.arm();
    expect(slot.isDisposed()).toBe(false);
    slot.begin().on(manager, "call:started", () => handled.push("new"));
    manager.emit("call:started");
    expect(handled).toEqual(["new"]);
  });

  it("the overlay asks before it wires, after the last await in front of it", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path") as typeof import("node:path");
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "src", "calling", "components", "GlobalCallOverlay.tsx"),
      "utf8",
    );
    const firstWire = source.indexOf("wire().on(");
    const lastAwaitBeforeWire = source.lastIndexOf("await ", firstWire);
    const asks = [...source.matchAll(/if \(!stillWanted\(\)\)/g)].map(m => m.index ?? -1);
    // One ask after the CallKeep initialize (before the first wire), one before the
    // manager's own wiring (it covers a CallKeep initialize that threw).
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks[0]).toBeGreaterThan(lastAwaitBeforeWire);
    expect(asks[0]).toBeLessThan(firstWire);
    expect(asks[1]).toBeGreaterThan(firstWire);
  });
});

describe("a manager that failed to initialize is told apart from one not yet there", () => {
  it("a failed initialize is readable as a failure for that account only, and clears on the next ask", async () => {
    const failing = initializeCallManager(config("me"));
    signalingBuilt[0].rejectSubscribe(new Error("subscribe refused"));
    await expect(failing).rejects.toThrow("subscribe refused");

    expect(peekCallManagerInitFailure("me")?.message).toBe("subscribe refused");
    expect(peekCallManagerInitFailure("someone-else")).toBeNull();
    // The hook's snapshot is stable and follows it.
    const uses = React.useSyncExternalStore as unknown as jest.Mock;
    uses.mockClear();
    const Probe = () => {
      useCallManagerInitFailure("me");
      return null;
    };
    renderToString(React.createElement(Probe));
    const getSnapshot = uses.mock.calls[0][1] as () => Error | null;
    expect(getSnapshot()).toBe(getSnapshot());
    expect(getSnapshot()?.message).toBe("subscribe refused");

    const again = initializeCallManager(config("me"));
    expect(peekCallManagerInitFailure("me")).toBeNull();
    signalingBuilt[1].resolveSubscribe();
    await again;
    expect(peekCallManagerInitFailure("me")).toBeNull();
  });

  it("a cut-short initialize is not a failure, and a reset clears a failure", async () => {
    const cutShort = initializeCallManager(config("me"));
    resetCallManager();
    signalingBuilt[0].resolveSubscribe();
    await expect(cutShort).rejects.toBeInstanceOf(CallManagerUnseatedError);
    expect(peekCallManagerInitFailure("me")).toBeNull();

    const failing = initializeCallManager(config("me"));
    signalingBuilt[1].rejectSubscribe(new Error("boom"));
    await expect(failing).rejects.toThrow("boom");
    expect(peekCallManagerInitFailure("me")).not.toBeNull();
    resetCallManager();
    expect(peekCallManagerInitFailure("me")).toBeNull();
  });
});

describe("the reused manager must be subscribed on the stack standing now", () => {
  const stackA = { name: "stack-a" };
  const stackB = { name: "stack-b" };

  async function readyOn(stack: object) {
    mockStack = stack;
    const first = initializeCallManager(config("me"));
    signalingBuilt[0].resolveSubscribe();
    return first;
  }

  it("a ready manager subscribed on another stack is moved to the current one", async () => {
    const ready = await readyOn(stackA);
    expect(ready.isSubscribedOn(stackA)).toBe(true);

    mockStack = stackB;
    const again = await initializeCallManager(config("me"));

    expect(again).toBe(ready);
    expect(signalingBuilt).toHaveLength(1);
    expect(signalingBuilt[0].resubscribed).toBe(1);
    expect(ready.isSubscribedOn(stackB)).toBe(true);
  });

  it("the same stack is left alone", async () => {
    await readyOn(stackA);

    await initializeCallManager(config("me"));

    expect(signalingBuilt[0].resubscribed).toBe(0);
  });

  it("with no infra standing the subscription is not touched", async () => {
    await readyOn(stackA);
    mockStack = null;

    await initializeCallManager(config("me"));

    expect(signalingBuilt[0].resubscribed).toBe(0);
  });

  it("a manager in a call keeps its own topics: no resubscribe", async () => {
    const ready = await readyOn(stackA);
    (ready as unknown as { isInCall: () => boolean }).isInCall = () => true;
    mockStack = stackB;

    await initializeCallManager(config("me"));

    expect(signalingBuilt[0].resubscribed).toBe(0);
  });
});
