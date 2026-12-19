/**
 * A voice memo downloaded moments after it was stored was
 * answered "pinned moments ago and is not yet visible on this node; retry
 * shortly" (a 404) or "the storage cluster could not be reached to locate this
 * content", and every 404 was read as the file's release: the row was marked
 * `unpinned_at` and the bubble said "No longer stored" for good.
 *
 * One rule (`storageAvailability.ts`) tells a wait from a release, from the
 * shapes the SDK (0.4.7) builds of a gateway refusal (`SDKError.fromResponse`).
 * The download asks again a bounded number of times; a wait still not over is a
 * failure kind of its own (`not_yet_available`) that a tap tries again, the same
 * for the picture, the collage's tile, the file and the voice memo.
 *
 * The download path itself (the waits, nothing marked) is held by
 * attachment-download-into.test.ts; the row's marking by dm-attachments.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NetworkError, SDKError } from "@orama-network/orama";

import { isStorageNotFound } from "@/core/use-cases/attachments/directFileReleased";
import { classifyMediaLoadFailure, rearms, retriesOnTap } from "@/shared/mediaLoadFailure";
import {
  AttachmentReleasedError,
  isStorageNotYetAvailable,
  NOT_YET_AVAILABLE_DELAYS_MS,
  retryWhileNotYetAvailable,
} from "@/shared/storageAvailability";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** The two answers seen on a phone, as the SDK raises them. */
const notYetVisible = () =>
  SDKError.fromResponse(404, {
    ok: false,
    error: {
      code: "NOT_FOUND",
      message:
        "content QmTukH was pinned moments ago and is not yet visible on this node; retry shortly",
    },
  });
const clusterUnreachable = () =>
  SDKError.fromResponse(500, {
    error: "the storage cluster could not be reached to locate this content",
  });
const gone = () =>
  SDKError.fromResponse(404, { ok: false, error: { code: "NOT_FOUND", message: "not found" } });

describe("a wait is told from a release", () => {
  it("the two answers seen on a phone are waits, and neither is a release", () => {
    expect(notYetVisible().name).toBe("NotFoundError");
    expect(clusterUnreachable().name).toBe("SDKError");
    for (const err of [notYetVisible(), clusterUnreachable()]) {
      expect(isStorageNotYetAvailable(err)).toBe(true);
      // MUTATION: `httpStatus === 404` alone — the memo is marked released.
      expect(isStorageNotFound(err)).toBe(false);
    }
  });

  it("a 404 that says nothing of a wait is still the release", () => {
    // MUTATION: every 404 a wait — a released DM file is downloaded forever.
    expect(isStorageNotFound(gone())).toBe(true);
    expect(isStorageNotYetAvailable(gone())).toBe(false);
    expect(isStorageNotFound({ httpStatus: 404 })).toBe(true);
  });

  it("the gateway's own verdict and the ask-again statuses are waits; a transfer that never landed is not", () => {
    const flagged = SDKError.fromResponse(404, {
      ok: false,
      error: { code: "NOT_FOUND", message: "x", retryable: true },
    });
    expect(isStorageNotYetAvailable(flagged)).toBe(true);
    expect(isStorageNotFound(flagged)).toBe(false);
    for (const status of [429, 502, 503, 504]) {
      expect(isStorageNotYetAvailable(SDKError.fromResponse(status, { error: "x" }))).toBe(true);
    }
    expect(isStorageNotYetAvailable(SDKError.fromResponse(403, { error: "x" }))).toBe(false);
    // The connection's wait is the reconnect's (`isTransportDown`), not this one.
    expect(isStorageNotYetAvailable(new NetworkError("offline", "NETWORK_ERROR"))).toBe(false);
    expect(isStorageNotYetAvailable(new Error("retry shortly"))).toBe(false);
  });
});

describe("the download's waits are bounded", () => {
  const run = async (answers: unknown[]) => {
    const slept: number[] = [];
    let asked = 0;
    const result = await retryWhileNotYetAvailable(
      async () => {
        const answer = answers[asked++];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      { sleep: async ms => void slept.push(ms) },
    ).then(
      value => ({ value }),
      (error: unknown) => ({ error }),
    );
    return { result, slept, asked };
  };

  it("asks again after a wait, and returns what a later attempt finds", async () => {
    const { result, slept, asked } = await run([notYetVisible(), clusterUnreachable(), "kept"]);
    expect(result).toEqual({ value: "kept" });
    expect(asked).toBe(3);
    expect(slept).toEqual(NOT_YET_AVAILABLE_DELAYS_MS.slice(0, 2));
  });

  it("gives up after every wait, throwing the last answer as it came", async () => {
    const answers = Array.from({ length: 10 }, notYetVisible);
    const { result, slept, asked } = await run(answers);
    // MUTATION: an unbounded loop — the bubble never leaves "Loading".
    expect(asked).toBe(NOT_YET_AVAILABLE_DELAYS_MS.length + 1);
    expect(slept).toEqual([...NOT_YET_AVAILABLE_DELAYS_MS]);
    expect((result as { error: unknown }).error).toBe(answers[NOT_YET_AVAILABLE_DELAYS_MS.length]);
    // About half a minute: long enough for a fresh pin, short enough to be told.
    const total = NOT_YET_AVAILABLE_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(20_000);
    expect(total).toBeLessThanOrEqual(60_000);
  });

  it("a release, or any other failure, is thrown at once", async () => {
    for (const err of [gone(), new Error("boom"), new NetworkError("offline", "NETWORK_ERROR")]) {
      const { result, slept, asked } = await run([err, "kept"]);
      // MUTATION: every failure waited for — a released file spins for half a minute.
      expect(result).toEqual({ error: err });
      expect(slept).toEqual([]);
      expect(asked).toBe(1);
    }
  });
});

describe("one kind for every bubble, and a tap tries it again", () => {
  it("a wait still not over is `not_yet_available`: re-armed by a reconnect and a tap", () => {
    for (const err of [notYetVisible(), clusterUnreachable()]) {
      const { kind } = classifyMediaLoadFailure(err);
      // MUTATION: folded into no_connection's default — the log says nothing of the network.
      expect(kind).toBe("not_yet_available");
      expect(rearms(kind, "reconnected")).toBe(true);
      expect(rearms(kind, "jwt_refreshed")).toBe(false);
      expect(retriesOnTap(kind)).toBe(true);
    }
    // What no wait changes is not tried again by a tap.
    expect(retriesOnTap("older_version")).toBe(false);
    expect(retriesOnTap("damaged")).toBe(false);
  });

  it("the memo and the attachments download, classify and retry by the same rule", () => {
    const service = read("src/services/AttachmentService.ts");
    // The one download of every kind waits; the release is the narrowed 404.
    expect(service).toMatch(/retryWhileNotYetAvailable\(\s*\(\) =>\s*withDownloadedFile/);
    expect(service).toMatch(/isStorageNotYetAvailable\(error\)[\s\S]*isStorageNotFound\(error\)/);

    const memo = read("src/features/chats/hooks/useMemoAudioPlayer.ts");
    // MUTATION: the memo given its own download or its own reading of the error.
    expect(memo).toMatch(/await downloadAttachmentInto\(/);
    expect(memo).toMatch(/classifyMediaLoadFailure\(err\)\.kind/);
    expect(memo).toMatch(/setFailureRetries\(retriesOnTap\(kind\)\)/);
    const memoBubble = read("src/ui/VoiceMemoBubble/VoiceMemoBubble.tsx");
    // MUTATION: a retryable memo drawn by its words ("not found") as unavailable, with no tap.
    expect(memoBubble).toMatch(
      /if \(error && retryable\)[\s\S]{0,200}<TouchableOpacity[\s\S]{0,200}onPress=\{retry\}/,
    );

    const bubble = read("src/ui/AttachmentBubble/AttachmentBubble.tsx");
    expect(bubble).toMatch(/const tapRetries = retriesOnTap\(error\.kind\)/);
    expect(read("src/ui/AttachmentGrid/tileLoads.ts")).toMatch(
      /retriesOnTap\(state\.failure\.kind\)/,
    );
  });
});

describe("a video thumbnail read ahead waits for a fresh pin too", () => {
  const root = readFileSync(
    join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
    "utf8",
  );
  const prefetch = root.slice(
    root.indexOf("const prefetchThumbnailOf"),
    root.indexOf("ATTACHMENT_THUMBNAIL_READABLE);"),
  );

  it("asks again after the downloads' waits, never logging the wait as an error", () => {
    expect(prefetch).toMatch(/if \(isStorageNotYetAvailable\(err\)\) \{/);
    expect(prefetch).toMatch(/NOT_YET_AVAILABLE_DELAYS_MS\[attempt\]/);
    expect(prefetch).toMatch(
      /lifetime\.after\(delayMs, \(\) => prefetchThumbnailOf\(attachmentId, attempt \+ 1\)\)/,
    );
    // The wait is answered before the rethrow that ends in thumbnail_prefetch_failed.
    expect(prefetch.indexOf("isStorageNotYetAvailable(err)")).toBeLessThan(
      prefetch.lastIndexOf("throw err;"),
    );
  });
});

describe("the gateway's codes for a wait", () => {
  /** An answer whose words say nothing of a wait: only its code can. */
  const coded = (status: number, code: string) =>
    SDKError.fromResponse(status, {
      ok: false,
      error: { code, message: "refused", retryable: false },
    });

  it("CONTENT_NOT_YET_VISIBLE and STORAGE_UNREACHABLE are waits whatever their words", () => {
    for (const err of [
      coded(404, "CONTENT_NOT_YET_VISIBLE"),
      coded(409, "CONTENT_NOT_YET_VISIBLE"),
      coded(500, "STORAGE_UNREACHABLE"),
    ]) {
      expect((err as { code?: string }).code).toMatch(
        /CONTENT_NOT_YET_VISIBLE|STORAGE_UNREACHABLE/,
      );
      // MUTATION: the code not read — a 404 whose words name no wait is a release.
      expect(isStorageNotYetAvailable(err)).toBe(true);
      expect(isStorageNotFound(err)).toBe(false);
    }
  });

  it("NOT_FOUND for content that is gone stays the file's release", () => {
    const neverPinned = SDKError.fromResponse(404, {
      ok: false,
      error: {
        code: "NOT_FOUND",
        message:
          "content QmTukH is not stored in the cluster (never pinned, or unpinned and reclaimed); it cannot be retrieved",
      },
    });
    expect(isStorageNotYetAvailable(neverPinned)).toBe(false);
    expect(isStorageNotFound(neverPinned)).toBe(true);
  });
});

describe("a file the network released is its own kind", () => {
  it("the final 404 and the row's own word are `released`; a wait is still a wait", () => {
    // MUTATION: the release folded into no_connection — a red error and a retry
    // icon for a file that is simply gone.
    expect(classifyMediaLoadFailure(gone()).kind).toBe("released");
    expect(classifyMediaLoadFailure(new AttachmentReleasedError()).kind).toBe("released");
    // MUTATION: a wait read as a release (the old bug back).
    expect(classifyMediaLoadFailure(notYetVisible()).kind).toBe("not_yet_available");
    expect(classifyMediaLoadFailure(clusterUnreachable()).kind).toBe("not_yet_available");
  });

  it("nothing re-arms a released file and a tap does nothing", () => {
    for (const trigger of ["jwt_refreshed", "reconnected", "caps_arrived", "history_unlocked"] as const) {
      // MUTATION: a 404 downloaded again on every reconnect.
      expect(rearms("released", trigger)).toBe(false);
    }
    expect(retriesOnTap("released")).toBe(false);
  });
});
