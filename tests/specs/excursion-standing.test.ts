/**
 * A photo picked is not the user leaving. On Android the picker, the camera, a document, a
 * permission prompt and the share sheet take the app to the background; everything a leave and a
 * return run (the presence going offline, a reconnect and a full sync of every topic, the push
 * topic pass, the wallet's reads, the mailbox) ran for each one, and the photo's send waited
 * behind it. The work of "the user left / the user is back" follows the app's standing
 * (`onAppStanding`): a held excursion in OS-granted time is still `front`; when it ends behind
 * (its bound, the time refused, the screen off, a lock) the leave it withheld happens then, once.
 *
 * The REAL excursion; AppState a switch, the OS's background time a mock.
 *
 * MUTATIONS, each fails a case below:
 *   - the standing derived from the raw `AppState` alone (the picker is a leave and a return);
 *   - no leave when an excursion ends behind (a picker left open never says the user went);
 *   - `inactive` taken for a leave (an iPhone's sheet is a leave and a return).
 */
const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
};
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = { refuse: false, begins: 0 };
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    if (mockBackground.refuse) throw Object.assign(new Error("denied"), { code: "E_BG_DENIED" });
    mockBackground.begins += 1;
    return `bg-${mockBackground.begins}`;
  },
  endBackgroundTime: () => undefined,
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  EXCURSION_MAX_MS,
  appStanding,
  beginAppExcursion,
  endAppExcursion,
  onAppStanding,
  runAppHandOff,
  type AppStandingEdge,
} from "@/infrastructure/lifecycle/appExcursion";

const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
async function appGoes(next: "active" | "inactive" | "background"): Promise<void> {
  mockAppState.currentState = next;
  for (const fn of [...mockAppState.listeners]) fn(next);
  await flush();
}

let edges: AppStandingEdge[] = [];
let off: (() => void) | null = null;

beforeAll(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
});
afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  mockAppState.currentState = "active";
  mockBackground.refuse = false;
  mockBackground.begins = 0;
  edges = [];
  off = onAppStanding(edge => edges.push(edge));
});

afterEach(async () => {
  endAppExcursion("spec");
  off?.();
  off = null;
  await appGoes("active");
  jest.clearAllTimers();
});

describe("a held excursion is not a leave", () => {
  for (const kind of ["picker", "camera", "document", "permission", "share"] as const) {
    it(`${kind}: behind and back inside the hold — no leave, no return`, async () => {
      beginAppExcursion(kind);
      await appGoes("background");
      expect(appStanding()).toBe("front");
      await appGoes("active");
      expect(edges).toEqual([]);
      expect(appStanding()).toBe("front");
    });
  }

  it("a picker handed off and answered on the way back: nothing heard", async () => {
    await runAppHandOff("picker", async () => {
      await appGoes("background");
      await appGoes("active");
      return "two photos";
    });
    expect(edges).toEqual([]);
  });

  it("after it, a plain leave and return are heard as before", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    await appGoes("active");
    await appGoes("background");
    expect(appStanding()).toBe("away");
    await appGoes("active");
    expect(edges).toEqual(["leave", "return"]);
  });
});

describe("a leave and a return", () => {
  it("behind with nothing held is a leave; back is a return; once each", async () => {
    await appGoes("background");
    await appGoes("background");
    await appGoes("active");
    await appGoes("active");
    expect(edges).toEqual(["leave", "return"]);
  });

  it("an iPhone's sheet or the control centre (inactive) is neither", async () => {
    await appGoes("inactive");
    expect(appStanding()).toBe("front");
    await appGoes("active");
    expect(edges).toEqual([]);
  });

  it("a launch into another app (a link in the browser) is a leave", async () => {
    await runAppHandOff("browser", async () => true, { launch: true });
    await appGoes("background");
    expect(edges).toEqual(["leave"]);
  });
});

describe("an excursion that ends behind is the leave it withheld, once", () => {
  it("past its bound", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    for (let ms = 0; ms < EXCURSION_MAX_MS; ms += 5_000) {
      jest.advanceTimersByTime(5_000);
      await flush();
      // Held all along: nothing said before the bound.
      if (ms + 5_000 < EXCURSION_MAX_MS) expect(edges).toEqual([]);
    }
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(edges).toEqual(["leave"]);
    expect(appStanding()).toBe("away");
    await appGoes("active");
    expect(edges).toEqual(["leave", "return"]);
  });

  it("no background time from the OS", async () => {
    mockBackground.refuse = true;
    beginAppExcursion("share");
    await appGoes("background");
    expect(edges).toEqual(["leave"]);
  });

  it("ended from outside while behind (the screen off, a lock)", async () => {
    beginAppExcursion("picker");
    await appGoes("background");
    expect(edges).toEqual([]);
    endAppExcursion("device_locked");
    endAppExcursion("device_locked");
    expect(edges).toEqual(["leave"]);
  });

  it("ended in front (the return, the grace) is no leave", async () => {
    beginAppExcursion("permission");
    endAppExcursion("not_left");
    expect(edges).toEqual([]);
  });
});

describe("the raw AppState is heard only while someone listens", () => {
  it("the last unsubscribe lets it go; a new listener starts from where the app is", async () => {
    off?.();
    off = null;
    expect(mockAppState.listeners.size).toBe(0);
    await appGoes("background");
    off = onAppStanding(edge => edges.push(edge));
    expect(appStanding()).toBe("away");
    await appGoes("active");
    expect(edges).toEqual(["return"]);
  });
});
