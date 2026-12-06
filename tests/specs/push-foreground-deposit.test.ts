/**
 * An iPhone with the app in FRONT shows no banner, sound or list entry for a
 * deposit push (`main` suppressed an in-app banner for a DM).
 *
 * Every direct message, request and receipt is a `deposit` wake that names no
 * conversation, so the rule that hides the open chat's banner (keyed on
 * `conversationId`) could never match it, and each incoming DM announced itself
 * over the chat list that was already showing it. Runs the real handler the
 * service installs with expo-notifications scripted.
 */

type Behavior = {
  shouldPlaySound: boolean;
  shouldShowBanner: boolean;
  shouldShowList: boolean;
  shouldSetBadge: boolean;
};
type Handler = (n: { request: { content: { data: unknown } } }) => Promise<Behavior>;

function setup(appState: string, activeUserId: string | null = "me") {
  let handler!: Handler;
  const appStateModule = { currentState: appState, addEventListener: jest.fn() };
  jest.doMock("react-native", () => ({
    AppState: appStateModule,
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
    authStore: { getState: () => ({ userId: activeUserId }) },
  }));
  jest.doMock("@/infrastructure/permissions", () => ({ status: async () => "granted" }));
  let service!: typeof import("@/services/PushNotificationService").PushNotificationService;
  jest.isolateModules(() => {
    service = require("@/services/PushNotificationService").PushNotificationService;
  });
  // The service reads its own copy of the app state, set by `change` events and
  // at load; the scripted AppState carries the state it starts from.
  (service as unknown as { appState: string }).appState = appState;
  service.setupNotificationHandler();
  return (data: unknown) => handler({ request: { content: { data } } });
}

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  jest.resetModules();
});

describe("a deposit push with the app in front", () => {
  it("shows no banner, no sound and no list entry", async () => {
    const handle = setup("active");
    const shown = await handle({ type: "deposit", recipientUserId: "me" });
    // MUTATION: the deposit rule removed from `suppress` — every incoming DM
    // banners and sounds over the chat list that already shows it.
    expect(shown.shouldShowBanner).toBe(false);
    expect(shown.shouldPlaySound).toBe(false);
    expect(shown.shouldShowList).toBe(false);
  });

  it("is shown with the app behind (the extension's placeholder is the notice)", async () => {
    const handle = setup("background");
    const shown = await handle({ type: "deposit", recipientUserId: "me" });
    // MUTATION: the app-state test dropped — a backgrounded phone loses the notice.
    expect(shown.shouldShowBanner).toBe(true);
    expect(shown.shouldPlaySound).toBe(true);
    expect(shown.shouldShowList).toBe(true);
  });

  it("does not make a message wake of another type vanish in front", async () => {
    const handle = setup("active");
    const shown = await handle({
      type: "message.new",
      recipientUserId: "me",
      conversationId: "c1",
    });
    // MUTATION: the rule widened to every push in front — a group message in
    // another chat, a ring's companion or a subscription notice is hidden.
    expect(shown.shouldShowBanner).toBe(true);
  });
});
