/**
 * Android's background time is a headless task that lasts until its id is
 * ended (modules/anchat-background-task). The task's body is this module's: it
 * must end when its id is ended, whether the end comes after the task started
 * or before (the service starts the task a moment after `begin` resolves).
 */
const mockPlatform = { OS: "android" };
const mockTasks = new Map<string, () => (data: unknown) => Promise<void>>();
const mockNative = {
  begins: [] as string[],
  ends: [] as string[],
  next: 0,
};

jest.mock("react-native", () => ({
  get Platform() {
    return mockPlatform;
  },
  AppRegistry: {
    registerHeadlessTask: (name: string, provider: () => (data: unknown) => Promise<void>) =>
      void mockTasks.set(name, provider),
  },
}));

jest.mock("expo", () => ({
  requireNativeModule: () => ({
    begin: async (name: string) => {
      mockNative.begins.push(name);
      mockNative.next += 1;
      return `id-${mockNative.next}`;
    },
    end: (id: string) => {
      mockNative.ends.push(id);
      return true;
    },
    remainingSeconds: async () => 12,
  }),
}));

type Module = typeof import("../../modules/anchat-background-task/src");

function load(): Module {
  let mod: Module | undefined;
  jest.isolateModules(() => {
    mod = jest.requireActual<Module>("../../modules/anchat-background-task/src");
  });
  return mod as Module;
}

/** Start the task the way AppRegistry does, and say when it ended. */
function runTask(id: string) {
  const provider = mockTasks.get("AnchatBackgroundTime");
  if (!provider) throw new Error("the task was not registered");
  let ended = false;
  const done = provider()({ id, name: "outbox-drain" }).then(() => {
    ended = true;
  });
  return { done, ended: () => ended };
}

const settle = () => new Promise(r => setImmediate(r));

beforeEach(() => {
  mockPlatform.OS = "android";
  mockTasks.clear();
  mockNative.begins = [];
  mockNative.ends = [];
  mockNative.next = 0;
});

describe("background time on Android", () => {
  it("registers the task before the first begin and ends it when its id is ended", async () => {
    const { beginBackgroundTime, endBackgroundTime } = load();
    const id = await beginBackgroundTime("outbox-drain");
    expect(id).toBe("id-1");
    expect(mockTasks.has("AnchatBackgroundTime")).toBe(true);

    const task = runTask("id-1");
    await settle();
    // MUTATION: the task ends at once — the timers stop while the drain still runs.
    expect(task.ended()).toBe(false);
    endBackgroundTime("id-1");
    await task.done;
    expect(task.ended()).toBe(true);
    // Ended on this side: nothing native to call.
    expect(mockNative.ends).toEqual([]);
  });

  it("ends a task at once whose id was ended before it started", async () => {
    const { beginBackgroundTime, endBackgroundTime } = load();
    await beginBackgroundTime("outbox-drain");
    endBackgroundTime("id-1");
    // MUTATION: the early end forgotten — the task holds the time to its timeout.
    const task = runTask("id-1");
    await task.done;
    expect(task.ended()).toBe(true);
  });

  it("ends only the task whose id is ended", async () => {
    const { beginBackgroundTime, endBackgroundTime } = load();
    await beginBackgroundTime("a");
    await beginBackgroundTime("b");
    const first = runTask("id-1");
    const second = runTask("id-2");
    endBackgroundTime("id-2");
    await second.done;
    await settle();
    expect(first.ended()).toBe(false);
    endBackgroundTime("id-1");
    await first.done;
    expect(first.ended()).toBe(true);
  });

  it("says no seconds remaining off iOS", async () => {
    const { backgroundSecondsRemaining } = load();
    expect(await backgroundSecondsRemaining()).toBeNull();
  });
});

describe("background time on iOS", () => {
  it("is ended natively, and registers no task", async () => {
    mockPlatform.OS = "ios";
    const { beginBackgroundTime, endBackgroundTime, backgroundSecondsRemaining } = load();
    const id = await beginBackgroundTime("outbox-drain");
    endBackgroundTime(id as string);
    expect(mockNative.ends).toEqual(["id-1"]);
    expect(mockTasks.size).toBe(0);
    expect(await backgroundSecondsRemaining()).toBe(12);
  });
});
