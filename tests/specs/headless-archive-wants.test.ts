/**
 * A holder woken for a want answers it with the app not in front (Android).
 *
 * The server owes each holder account a silent wake for a new want; the native side starts the
 * headless task `AnchatArchiveWants`, and the task runs the account's wants-pending pass on the
 * app's stack behind or on one it builds. Here: the run's decisions with fakes, and the native
 * wiring read from its source (a wake that reached no task is the bug).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  runHeadlessArchiveWants,
  type HeadlessWantsBuilt,
  type HeadlessWantsDeps,
  type HeadlessWantsLive,
} from "@/infrastructure/sync/runHeadlessArchiveWants";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ME = "user-me";

function deps(over: Partial<HeadlessWantsDeps> = {}, answered: number | null = 2) {
  const calls: string[] = [];
  const live: HeadlessWantsLive = {
    standing: async () => "member",
    sessionBound: () => true,
    proveConnected: async () => {
      calls.push("prove");
      return true;
    },
    answer: async () => {
      calls.push("answer:live");
      return answered;
    },
  };
  const built: HeadlessWantsBuilt = {
    standing: async () => "member",
    whenSessionBound: async () => "bound",
    answer: async () => {
      calls.push("answer:built");
      return answered;
    },
  };
  const d: HeadlessWantsDeps = {
    appOwnsInfra: () => false,
    liveStack: () => live,
    restoreAccount: async () => ({ kind: "account", userId: ME }),
    withInfra: async (_userId, work) => ({ ran: true, value: await work(built) }),
    now: () => 0,
    budgetMs: 45_000,
    ...over,
  };
  return { d, calls, live, built };
}

describe("runHeadlessArchiveWants", () => {
  it("with no app: builds the account's stack, passes its gates and answers the waiting wants", async () => {
    const { d, calls } = deps();
    expect(await runHeadlessArchiveWants({ userId: ME }, d)).toEqual({
      outcome: "answered",
      detail: "2 conversations",
    });
    expect(calls).toEqual(["answer:built"]);
  });

  it("beside the app behind: proves the connection first, then answers on the app's stack", async () => {
    const { d, calls } = deps({ appOwnsInfra: () => true });
    expect(await runHeadlessArchiveWants({ userId: ME }, d)).toMatchObject({
      outcome: "answered_live",
    });
    // MUTATION: the pass without the proof — behind, the socket is closed and nothing reopens it.
    expect(calls).toEqual(["prove", "answer:live"]);
  });

  it("names every way it does nothing", async () => {
    const unreachable = deps({ appOwnsInfra: () => true });
    unreachable.live.proveConnected = async () => false;
    expect((await runHeadlessArchiveWants({ userId: ME }, unreachable.d)).outcome).toBe(
      "live_unreachable",
    );
    expect(
      (
        await runHeadlessArchiveWants(
          { userId: ME },
          deps({ appOwnsInfra: () => true, liveStack: () => ({ absent: "other-account" }) }).d,
        )
      ).outcome,
    ).toBe("live_not_serving");
    expect(
      (
        await runHeadlessArchiveWants(
          { userId: ME },
          deps({ restoreAccount: async () => ({ kind: "account", userId: "other" }) }).d,
        )
      ).outcome,
    ).toBe("other_account");
    const unbound = deps();
    unbound.built.whenSessionBound = async () => "deadline";
    expect((await runHeadlessArchiveWants({ userId: ME }, unbound.d)).outcome).toBe(
      "session_unbound",
    );
    expect((await runHeadlessArchiveWants({ userId: ME }, deps({}, 0).d)).outcome).toBe(
      "none_waiting",
    );
    expect((await runHeadlessArchiveWants({ userId: ME }, deps({}, null).d)).outcome).toBe(
      "no_device_identity",
    );
  });
});

describe("the native wiring", () => {
  const ROOT = join(__dirname, "..", "..");
  const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
  const NTFY = "modules/anchat-ntfy/android/src/main";

  it("routes the wake to the task before anything that could render it, under the task's own name", () => {
    const dispatch = read(NTFY, "java/expo/modules/anchatntfy/WakeDispatch.kt");
    const routed = dispatch.indexOf("ArchiveWantsWake.parse(body)");
    // MUTATION: the wake left to the composer — a want wake renders nothing and runs nothing.
    expect(routed).toBeGreaterThan(0);
    expect(routed).toBeLessThan(dispatch.indexOf("WakeComposer.parse(body)"));
    const wake = read(NTFY, "java/expo/modules/anchatntfy/ArchiveWantsWake.kt");
    expect(wake).toContain('const val TYPE = "archive_wants"');
    expect(wake).toContain('const val TASK_NAME = "AnchatArchiveWants"');
    expect(read("src/headless/registerHeadlessTasks.ts")).toContain(
      'ARCHIVE_WANTS_TASK = "AnchatArchiveWants"',
    );
    expect(read(NTFY, "AndroidManifest.xml")).toMatch(
      /<service\s+android:name="expo\.modules\.anchatntfy\.AnchatArchiveWantsTaskService"\s+android:exported="false"\s*\/>/,
    );
  });

  it("the server's wake type is the one both platforms act on", () => {
    expect(read("serverless/oramahost/pushwake.go")).toContain(
      'WakeArchiveWants = "archive_wants"',
    );
    expect(read("src/headless/iosBackgroundWake.ts")).toContain('case "archive_wants":');
  });
});
