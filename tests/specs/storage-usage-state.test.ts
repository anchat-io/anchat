/**
 * What the Storage card says about "Free up space" is what is TRUE, read from
 * the server's `storage.usage` answer and this phone's outbox — no timer: the
 * space comes back in the server's commit, and the removal from the network
 * that follows is named, blocking nothing.
 *
 * A failure seen on a test network: the card showed "Freeing up space…" until usage hit
 * 0 or 45 s passed, then silently gave the button back while the server was
 * still releasing (and, for the storage network's 15-26 s a file, would be for
 * minutes). Two facts that look alike were one boolean.
 */
import {
  REMOVAL_SLOW_AFTER_MS,
  readStorageUsage,
  storageCardState,
  storageStatusText,
} from "@/features/subscription/storageUsage";
import { removalPollDelayMs } from "@/features/subscription/hooks/useStorageQuota";

describe("readStorageUsage", () => {
  it("reads used and releasing bytes as the server said them", () => {
    expect(
      readStorageUsage({
        used_bytes: 300,
        releasing_bytes: 120,
        releasing_since_ms: 1_700_000_000_000,
      }),
    ).toEqual({ usedBytes: 300, releasingBytes: 120, releasingSinceMs: 1_700_000_000_000 });
  });

  it("a server that says nothing is being released says 0: an answer", () => {
    expect(
      readStorageUsage({ used_bytes: 300, releasing_bytes: 0, releasing_since_ms: 0 }),
    ).toEqual({
      usedBytes: 300,
      releasingBytes: 0,
      releasingSinceMs: null,
    });
  });

  it("an answer without releasing_bytes leaves it unknown — null, never 0", () => {
    // MUTATION: `?? 0` — an older server's answer reads as "nothing is being
    // released" and the card hands the button back mid-release.
    expect(readStorageUsage({ used_bytes: 300 })).toEqual({
      usedBytes: 300,
      releasingBytes: null,
      releasingSinceMs: null,
    });
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: "12" })).toEqual({
      usedBytes: 300,
      releasingBytes: null,
      releasingSinceMs: null,
    });
    expect(readStorageUsage({ used_bytes: 300, releasing_bytes: -1 })).toEqual({
      usedBytes: 300,
      releasingBytes: null,
      releasingSinceMs: null,
    });
  });

  it("an answer with no usable used_bytes is no answer", () => {
    expect(readStorageUsage(null)).toBeNull();
    expect(readStorageUsage(undefined)).toBeNull();
    expect(readStorageUsage({})).toBeNull();
    expect(readStorageUsage({ used_bytes: "300" })).toBeNull();
    expect(readStorageUsage({ used_bytes: Number.NaN })).toBeNull();
  });
});

const NOW = 1_800_000_000_000;
const base = {
  usedBytes: 300,
  clearQueued: false,
  online: true,
  clearFailed: false,
  releasingBytes: 0 as number | null,
  releasingSinceMs: null as number | null,
  nowMs: NOW,
  justFinished: false,
};

describe("storageCardState", () => {
  it("offers the button and says nothing when nothing is on its way", () => {
    expect(storageCardState(base)).toEqual({ line: null, showButton: true, slot: "button" });
    // Nothing to free: the button is still drawn, dimmed and not pressable.
    // MUTATION: an empty slot — the card loses its button and its look.
    expect(storageCardState({ ...base, usedBytes: 0 })).toEqual({
      line: null,
      showButton: false,
      slot: "button",
    });
  });

  it("a clear still in this phone's outbox is being sent, or waits for the network — no button", () => {
    expect(storageCardState({ ...base, clearQueued: true })).toEqual({
      line: { kind: "sending" },
      showButton: false,
      slot: "line",
    });
    // MUTATION: offline said as "freeing" — the user waits on a request that is
    // not leaving the phone.
    expect(storageCardState({ ...base, clearQueued: true, online: false })).toEqual({
      line: { kind: "offline" },
      showButton: false,
      slot: "line",
    });
  });

  it("acknowledged, the space is freed and what is still removed from the network is named — the button stays", () => {
    // MUTATION: the removal blocking the button — the old wait of many minutes.
    expect(
      storageCardState({
        ...base,
        usedBytes: 0,
        releasingBytes: 5_000_000,
        releasingSinceMs: NOW - 1000,
      }),
    ).toEqual({
      line: { kind: "removing", bytesLeft: 5_000_000 },
      showButton: false,
      slot: "line",
    });
    // Something new to free while the removal runs: the button, not the line.
    // MUTATION: the slot drawing the line over the button.
    expect(
      storageCardState({ ...base, releasingBytes: 5_000_000, releasingSinceMs: NOW - 1000 }),
    ).toEqual({
      line: { kind: "removing", bytesLeft: 5_000_000 },
      showButton: true,
      slot: "button",
    });
  });

  it("a removal past its usual time is said to go on by itself", () => {
    expect(
      storageCardState({
        ...base,
        releasingBytes: 10,
        releasingSinceMs: NOW - REMOVAL_SLOW_AFTER_MS - 1,
      }).line,
    ).toEqual({ kind: "slow" });
    expect(
      storageCardState({
        ...base,
        releasingBytes: 10,
        releasingSinceMs: NOW - REMOVAL_SLOW_AFTER_MS,
      }).line,
    ).toEqual({ kind: "removing", bytesLeft: 10 });
  });

  it("a refusal is said, and the line saying it is the retry", () => {
    // MUTATION: the refusal silent — the button comes back and nothing says why.
    // MUTATION: the failed line drawn as words only — "Try again" with nothing to tap.
    expect(storageCardState({ ...base, clearFailed: true })).toEqual({
      line: { kind: "failed" },
      showButton: true,
      slot: "retry",
    });
    // Nothing left to free since: no "Try again" with nothing to tap.
    // MUTATION: the failed words kept with nothing to retry.
    expect(storageCardState({ ...base, usedBytes: 0, clearFailed: true })).toEqual({
      line: null,
      showButton: false,
      slot: "button",
    });
  });

  it("the end of a removal is said for a moment", () => {
    expect(storageCardState({ ...base, justFinished: true }).line).toEqual({ kind: "done" });
  });

  it("claims nothing from an unknown measurement", () => {
    expect(storageCardState({ ...base, releasingBytes: null })).toEqual({
      line: null,
      showButton: true,
      slot: "button",
    });
  });
});

describe("removalPollDelayMs", () => {
  it("reads every few seconds at first, then less often", () => {
    expect(removalPollDelayMs(0)).toBe(3_000);
    expect(removalPollDelayMs(9)).toBe(3_000);
    expect(removalPollDelayMs(10)).toBe(10_000);
  });
});

describe("the status line's words", () => {
  const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`;
  // One line each beside its icon.
  // MUTATION: a word changed without the owner's approval of it.
  it.each([
    [{ kind: "sending" as const }, "Freeing up space…"],
    [{ kind: "offline" as const }, "Will free up space when you're online."],
    [{ kind: "failed" as const }, "Couldn't free up space. Try again."],
    [
      { kind: "removing" as const, bytesLeft: 18_700_000 },
      "Removing files from the network… 18.7 MB left",
    ],
    [{ kind: "slow" as const }, "Still removing files. This continues on its own."],
    [{ kind: "done" as const }, "Space freed. Your files are off the network."],
  ])("%j reads as approved", (line, words) => {
    expect(storageStatusText(line, mb)).toBe(words);
  });
});
