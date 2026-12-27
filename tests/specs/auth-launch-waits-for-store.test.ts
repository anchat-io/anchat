/**
 * The session gate's launch work starts once the phone store is open.
 *
 * The account's tree mounts while the store is still opening (`PhoneStoreGate`). The session's
 * restore (with the iPhone's reinstall rule inside it) and the launch's sweeps read the store and
 * hold once-per-process flags, so `AuthProvider` starts them at the store's open
 * (`onPhoneStoreOpen`, `startLaunchSweepsAtOpen`), and a tree taken down before the open cancels
 * them: a refused or waiting first open restores nothing, sweeps nothing and consumes no flag.
 *
 *   1. the launch's sweeps: never before the open, never over a refusal; once at the open after a
 *      reset; never twice in a process; a removed start never runs;
 *   2. where AuthProvider starts them: the restore and the sweeps at the open, each cancelled by
 *      its effect's cleanup.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function launch() {
  const answers: Array<Error | null> = [];
  let launchSweeps!: typeof import("@/providers/launchSweeps");
  let verdict!: typeof import("@/infrastructure/phoneStore/phoneStoreVerdict");
  jest.isolateModules(() => {
    jest.doMock("@/infrastructure/phoneStore/phoneStorage", () => ({
      __esModule: true,
      default: {
        ready: async () => {
          const answer = answers.shift();
          if (answer) throw answer;
        },
      },
    }));
    jest.doMock("@/infrastructure/sync/retiredSnapshotMarks", () => ({
      sweepRetiredSnapshotMarks: async () => undefined,
    }));
    /* eslint-disable @typescript-eslint/no-require-imports */
    launchSweeps = require("@/providers/launchSweeps");
    verdict = require("@/infrastructure/phoneStore/phoneStoreVerdict");
    /* eslint-enable @typescript-eslint/no-require-imports */
  });
  return { answers, launchSweeps, verdict };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("1. the launch's sweeps", () => {
  it("never over a refusal; once at the open after the reset; never twice", async () => {
    const l = launch();
    l.answers.push(Object.assign(new Error("lost"), { code: "phone_store.key_lost" }));
    const started: string[] = [];
    // The tree mounted beside the open.
    const cancelFirst = l.launchSweeps.startLaunchSweepsAtOpen(() => started.push("first"));
    l.verdict.startPhoneStoreVerdict();
    await flush();
    expect(l.verdict.getPhoneStoreVerdict().kind).toBe("refused");
    // MUTATION: started at mount — the sweeps run over a store whose open failed, and their
    //   once-flag is spent before the reset.
    expect(started).toEqual([]);
    // The refusal takes the tree down: its effect's cleanup.
    cancelFirst();
    // The reset; the tree mounts again over the store made new.
    l.launchSweeps.startLaunchSweepsAtOpen(() => started.push("second"));
    expect(await l.verdict.recheckPhoneStore()).toEqual({ kind: "open" });
    // MUTATION: a removed start run at the open — the chain twice, beside a sign-in starting.
    expect(started).toEqual(["second"]);
    // A provider mounted again in the same process: once per process.
    l.launchSweeps.startLaunchSweepsAtOpen(() => started.push("third"));
    expect(started).toEqual(["second"]);
  });

  it("a store open at mount starts them at once, with no microtask between", async () => {
    const l = launch();
    l.verdict.startPhoneStoreVerdict();
    await flush();
    const started: string[] = [];
    l.launchSweeps.startLaunchSweepsAtOpen(() => started.push("now"));
    expect(started).toEqual(["now"]);
  });
});

describe("2. where AuthProvider starts them", () => {
  const auth = read("src/providers/AuthProvider.tsx");

  it("the restore at the open, cancelled by the effect's cleanup", () => {
    // MUTATION: `void restore();` at mount — the restore reads the store as its open fails.
    expect(auth).not.toMatch(/^\s*void restore\(\);/m);
    expect(auth).toContain("const cancelRestore = onPhoneStoreOpen(() => void restore());");
    expect(auth).toMatch(/return \(\) => \{\s*mounted = false;\s*cancelRestore\(\);\s*\};/);
  });

  it("the launch's sweeps through their start at the open, as the effect's cleanup", () => {
    expect(auth).toMatch(/useEffect\(\s*\(\) =>\s*startLaunchSweepsAtOpen\(\(\) => \{/);
    expect(auth).toContain("void runLaunchSweeps(accountSweepsOnce);");
    // The once-flag lives with the start alone.
    expect(auth).not.toMatch(/launchSweepsStarted/);
    expect(read("src/providers/launchSweeps.ts")).toMatch(
      /return onPhoneStoreOpen\(\(\) => \{[\s\S]*if \(launchSweepsStarted\) return;\s*launchSweepsStarted = true;/,
    );
  });
});
