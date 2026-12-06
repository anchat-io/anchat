/**
 * While this phone approves a join by its own link, the
 * push handler draws no banner for the security alert ABOUT that device, and
 * shows every other alert — another device's join, a recovery, one naming no
 * device. The join card leaves out only the linked device's request, by its
 * device id. Runs the real handler.
 *
 * The wake names no device, only its position
 * `p` on the account's own topic; the handler reads the device there, on the
 * live stack (the real `stackWakeReader` over a fake `sync.deltas`), and shows
 * the alert on any doubt.
 */

type Behavior = { shouldShowBanner: boolean; shouldPlaySound: boolean; shouldShowList: boolean };
type Handler = (n: { request: { content: { data: unknown } } }) => Promise<Behavior>;
type TopicEvent = { seq: number; type: string; data: Record<string, unknown> };

/** `account`: the events of `user/me/account`; `live`: whether the app's stack is up for `me`. */
function setup(account: TopicEvent[] = [], live = true) {
  let handler!: Handler;
  const reads: Array<{ topic: string; since_seq: number }> = [];
  jest.doMock("react-native", () => ({
    AppState: { currentState: "active", addEventListener: jest.fn() },
    Platform: { OS: "ios" },
  }));
  jest.doMock("expo-notifications", () => ({
    setAutoServerRegistrationEnabledAsync: async () => undefined,
    setNotificationHandler: (h: { handleNotification: Handler }) => {
      handler = h.handleNotification;
    },
  }));
  jest.doMock("expo-device", () => ({ isDevice: true }));
  jest.doMock("anchat-ntfy", () => ({ setNtfyActiveConversation: () => undefined }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => ({ userId: "me" }) },
  }));
  jest.doMock("@/infrastructure/permissions", () => ({ status: async () => "granted" }));
  jest.doMock("@/data/crypto/v2/deviceInstallId", () => ({
    readDeviceInstallId: async () => "this-phone",
  }));
  jest.doMock("@/infrastructure/infraLifecycle", () => ({
    appInfraState: () =>
      live
        ? {
            state: "live",
            userId: "me",
            infra: {
              rpc: {
                invoke: async (op: string, payload: { topic: string; since_seq: number }) => {
                  if (op !== "sync.deltas") throw new Error(`unexpected ${op}`);
                  reads.push({ topic: payload.topic, since_seq: payload.since_seq });
                  if (payload.topic !== "user/me/account") return { events: [] };
                  return { events: account.filter(e => e.seq > payload.since_seq).slice(0, 1) };
                },
              },
              db: { getFresh: async () => null },
              devicePrekeySecretRepo: {},
            },
          }
        : { state: "none", wanted: false },
  }));
  let service!: typeof import("@/services/PushNotificationService").PushNotificationService;
  let store!: typeof import("@/features/deviceLink/linkApproving").linkApprovingStore;
  jest.isolateModules(() => {
    service = require("@/services/PushNotificationService").PushNotificationService;
    store = require("@/features/deviceLink/linkApproving").linkApprovingStore;
  });
  (service as unknown as { appState: string }).appState = "active";
  service.setupNotificationHandler();
  return { store, reads, handle: (data: unknown) => handler({ request: { content: { data } } }) };
}

const join = (seq: number, device: string): TopicEvent => ({
  seq,
  type: "device.join_requested",
  data: { device_id: device },
});

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  jest.resetModules();
});

describe("a security alert while this phone approves a link", () => {
  it("about the linked device itself, read at its position: no banner, no sound, no list entry", async () => {
    const { store, handle, reads } = setup([join(7, "ios-abc")]);
    store.set("ios-abc");
    const shown = await handle({ type: "security_alert", p: 7 });
    // MUTATION: matched on `data.deviceId` — no wake carries one, so the owner's own link
    // banners over the link screen.
    expect(shown.shouldShowBanner).toBe(false);
    expect(shown.shouldPlaySound).toBe(false);
    expect(shown.shouldShowList).toBe(false);
    // MUTATION: read on the feed — the alert's position is on the account topic.
    expect(reads).toEqual([{ topic: "user/me/account", since_seq: 6 }]);
  });

  it("about another device, naming none, or nothing at its position: shown", async () => {
    const { store, handle } = setup([
      join(7, "android-other"),
      { seq: 8, type: "recovery.used", data: {} },
    ]);
    store.set("ios-abc");
    for (const p of [7, 8, 9]) {
      const shown = await handle({ type: "security_alert", p });
      // MUTATION: suppressed on the type alone — another device's join or a
      // recovery in that window shows nothing.
      expect([p, shown.shouldShowBanner]).toEqual([p, true]);
    }
  });

  it("on any doubt — no position, no live stack, a wake carrying its own id: shown", async () => {
    // MUTATION: the wake's own `deviceId` believed, or a missing position read as "the newest".
    const noP = setup([join(7, "ios-abc")]);
    noP.store.set("ios-abc");
    const a = await noP.handle({ type: "security_alert", deviceId: "ios-abc" });
    expect(a.shouldShowBanner).toBe(true);
    expect(noP.reads).toEqual([]);
    jest.resetModules();
    // MUTATION: no stack taken as "own" — the alert is dropped while the app starts.
    const down = setup([join(7, "ios-abc")], false);
    down.store.set("ios-abc");
    expect((await down.handle({ type: "security_alert", p: 7 })).shouldShowBanner).toBe(true);
  });

  it("with no link running: shown, and nothing is read", async () => {
    const { handle, reads } = setup([join(7, "ios-abc")]);
    const shown = await handle({ type: "security_alert", p: 7 });
    expect(shown.shouldShowBanner).toBe(true);
    // MUTATION: every alert reads the server — a read for an alert shown anyway.
    expect(reads).toEqual([]);
  });

  it("in the grace window after a linked approval: the late alert about that device is not shown", async () => {
    const { store, handle } = setup([join(7, "ios-abc"), join(8, "android-other")]);
    store.set("ios-abc");
    store.set(null, { linked: true });
    expect((await handle({ type: "security_alert", p: 7 })).shouldShowBanner).toBe(false);
    expect((await handle({ type: "security_alert", p: 8 })).shouldShowBanner).toBe(true);
    store.set("x");
    store.set(null); // ends the window's timer
  });
});

describe("the join card while this phone approves a link", () => {
  const { joinRequestsShownWhileLinking } = jest.requireActual<
    typeof import("@/features/deviceLink/linkApproving")
  >("@/features/deviceLink/linkApproving");
  const reqs = [{ device_id: "ios-abc" }, { device_id: "android-x" }];

  it("leaves out only the linked device's request", () => {
    expect(joinRequestsShownWhileLinking(reqs, "ios-abc")).toEqual([{ device_id: "android-x" }]);
  });

  it("shows every request without a running link", () => {
    expect(joinRequestsShownWhileLinking(reqs, null)).toEqual(reqs);
  });
});

/**
 * The alert about the linked device came after the
 * approval ended (ntfy lags) and was shown. For a grace window after the end,
 * only the alert naming THAT device id stays silent; then it is shown again.
 */
describe("the alert after the approval ends", () => {
  function fresh() {
    let mod!: typeof import("@/features/deviceLink/linkApproving");
    jest.isolateModules(() => {
      mod = require("@/features/deviceLink/linkApproving");
    });
    return mod;
  }
  const about = (deviceId?: string) => ({ type: "security_alert", deviceId });

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("about that device: silent within the grace window, shown after it", () => {
    const { linkApprovingStore: store, isOwnLinkJoinAlert, LINK_ALERT_GRACE_MS } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: true });
    // MUTATION: the approval's end clears at once — a late push about the linked device is shown.
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(true);
    jest.advanceTimersByTime(LINK_ALERT_GRACE_MS - 1);
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(true);
    jest.advanceTimersByTime(1);
    // MUTATION: the grace never ends — a later, real join by that id is hidden for good.
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(false);
  });

  it("after an approval that did not link the device: shown at once", () => {
    // MUTATION: the grace started on every ending — after a mismatch (a request
    // under that device id with other keys) or an interruption, the alert about
    // that device would stay silenced.
    const { linkApprovingStore: store, isOwnLinkJoinAlert } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: false });
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(false);
    store.set("ios-abc");
    store.set(null);
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(false);
  });

  it("about another device, or naming none, in the grace window: shown", () => {
    const { linkApprovingStore: store, isOwnLinkJoinAlert } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: true });
    // MUTATION: the grace silences every security alert.
    expect(isOwnLinkJoinAlert(about("android-other"))).toBe(false);
    expect(isOwnLinkJoinAlert(about())).toBe(false);
    expect(isOwnLinkJoinAlert({ type: "message", deviceId: "ios-abc" })).toBe(false);
  });

  it("a second end while nothing is armed keeps the window", () => {
    const { linkApprovingStore: store, isOwnLinkJoinAlert } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: true });
    // MUTATION: a null while unarmed wipes the grace (the approval and the session both end it).
    store.set(null, { linked: true });
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(true);
  });

  it("a new link offer replaces the armed id and the old one's grace", () => {
    const { linkApprovingStore: store, isOwnLinkJoinAlert } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: true });
    store.set("android-new");
    // MUTATION: the old device stays silenced while another link runs.
    expect(isOwnLinkJoinAlert(about("ios-abc"))).toBe(false);
    expect(isOwnLinkJoinAlert(about("android-new"))).toBe(true);
  });

  it("the join card reads only the device being approved, never one in grace", () => {
    const { linkApprovingStore: store } = fresh();
    store.set("ios-abc");
    store.set(null, { linked: true });
    // MUTATION: the grace id kept as the approving one — a failed link's request card stays hidden.
    expect(store.get()).toBeNull();
  });
});

describe("the session that armed it disarms it", () => {
  const src = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "..", "src/features/deviceLink/linkSessions.ts"),
    "utf8",
  ) as string;

  it("a session no longer running arms nothing", () => {
    // MUTATION: onApproving arms unconditionally — a session backgrounded before its
    // grant, whose grant then fails, leaves the id armed until a restart.
    expect(src).toContain("if (offer?.handle !== handle) return;");
  });

  it("its end disarms the id it armed, even after it stopped being the running one", () => {
    // MUTATION: done.finally disarms only while `offer === mine`.
    expect(src).toContain(
      "if (armed !== null && approvingStore.get() === armed) approvingStore.set(null);",
    );
  });

  it("only a linked approval leaves the grace", () => {
    expect(src).toContain("approvingStore.set(null, { linked });");
  });
});
