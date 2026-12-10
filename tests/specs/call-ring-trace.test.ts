/**
 * The native ring trace: what each ring push on this phone came to, read by the app and logged.
 *
 *   - the trace's lines are logged once, in one entry (`push.ring_outcomes`), and the trace is
 *     emptied: a start and a foreground asking together log each line once;
 *   - what goes out is names only: an outcome or reason that is no plain name (an id, a tag)
 *     is logged as `unknown`;
 *   - both native handlers trace each staleness outcome by its own name, and every way a ring
 *     is not shown by a name of its own (held at the source: they cannot run under Node).
 *
 * MUTATIONS (each fails the named case):
 *   - the lines passed through as the native side wrote them → "an id the native side wrote never reaches the log"
 *   - each line logged in an entry of its own                 → "logs the lines and empties the trace; a second read logs nothing"
 *   - one name for every staleness outcome (iOS or Android)    → "each staleness outcome is traced by its own name"
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { logRingOutcomes } from "@/calling/native/ringOutcomes";
import { logger } from "@/infrastructure/logger";

const notify = require("anchat-notify") as {
  __ringOutcomes: Array<Record<string, unknown>>;
  __reset(): void;
};

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

let info: jest.SpyInstance;
beforeEach(() => {
  notify.__reset();
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
});
afterEach(() => info.mockRestore());

const outcomeLogs = () => info.mock.calls.filter(([msg]) => msg === "push.ring_outcomes");

describe("the trace's lines are logged once", () => {
  it("logs the lines and empties the trace; a second read logs nothing", async () => {
    notify.__ringOutcomes.push(
      { at_s: 1_800_000_000, outcome: "rang" },
      { at_s: 1_800_000_010, outcome: "ring.unopened", reason: "no_ring_keys" },
    );
    await logRingOutcomes();
    expect(outcomeLogs()).toEqual([
      [
        "push.ring_outcomes",
        {
          lines: [
            { at_s: 1_800_000_000, outcome: "rang" },
            { at_s: 1_800_000_010, outcome: "ring.unopened", reason: "no_ring_keys" },
          ],
        },
      ],
    ]);
    await logRingOutcomes();
    expect(outcomeLogs()).toHaveLength(1);
  });

  it("a start and a foreground asking together log the lines once", async () => {
    notify.__ringOutcomes.push({ at_s: 1_800_000_000, outcome: "ring.stale" });
    await Promise.all([logRingOutcomes(), logRingOutcomes()]);
    expect(outcomeLogs()).toHaveLength(1);
  });

  it("an empty trace logs nothing", async () => {
    await logRingOutcomes();
    expect(outcomeLogs()).toHaveLength(0);
  });
});

describe("only names go out", () => {
  it("an id the native side wrote never reaches the log", async () => {
    const id = "158d1da4-3c2e-4f0e-9a51-0f4c2b9e7d10";
    notify.__ringOutcomes.push(
      { at_s: 1_800_000_000, outcome: id },
      { at_s: 1_800_000_001, outcome: "ring.unopened", reason: `push.tag_unknown ${id}` },
    );
    await logRingOutcomes();
    const logged = JSON.stringify(outcomeLogs());
    expect(logged).not.toContain(id);
    expect(outcomeLogs()[0][1]).toEqual({
      lines: [
        { at_s: 1_800_000_000, outcome: "unknown" },
        { at_s: 1_800_000_001, outcome: "ring.unopened", reason: "unknown" },
      ],
    });
  });
});

describe("each staleness outcome is traced by its own name", () => {
  const plugin = read("plugins", "withPushKitAppDelegate.js");
  const kotlin = read(
    "modules",
    "anchat-ntfy",
    "android",
    "src",
    "main",
    "java",
    "expo",
    "modules",
    "anchatntfy",
    "CallNotifications.kt",
  );

  it("iOS traces the staleness rule's own answer, else `rang`, before the report", () => {
    expect(plugin).toContain('RingTrace.append(staleness ?? "rang")');
    const traced = plugin.indexOf('RingTrace.append(staleness ?? "rang")');
    const reported = plugin.indexOf("RNCallKeep.reportNewIncomingCall(\n        callUUID");
    expect(traced).toBeGreaterThan(0);
    expect(traced).toBeLessThan(reported);
    // The staleness line is a notice: a device log capture shows it.
    expect(plugin).toContain('pushKitLog.notice("\\\\(why, privacy: .public): reported and ended');
  });

  it("Android traces the staleness rule's own answer", () => {
    expect(kotlin).toMatch(/Log\.i\(logTag, "\$why: the ring is not shown"\)\s+trace\(why, null\)/);
  });

  it("both name every way a ring is not shown", () => {
    for (const name of ['"ring.unopened_locked"', '"push.tag_unknown"']) {
      expect(kotlin).toContain(name);
    }
    expect(plugin).toContain('RingTrace.append("ring.unopened_locked")');
    expect(plugin).toContain('code: "push.tag_unknown"');
    expect(kotlin).toContain('trace("not_active_account", null)');
    expect(kotlin).toContain('trace("rang", null)');
  });

  it("the staleness names are the same on both, one per rule", () => {
    for (const name of [
      "ring.stale",
      "ring.stale_future",
      "ring.clock_skew",
      "ring.stale_no_server_second",
    ]) {
      expect(plugin).toContain(`"${name}"`);
      expect(kotlin).toContain(`"${name}"`);
    }
  });
});
