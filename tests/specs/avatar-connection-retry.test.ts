/**
 * A failed avatar DOWNLOAD is tried again when the connection is
 * established again, not on a timer, and the profile image and the full-screen
 * viewer download through ONE path.
 *
 * On a new device the profile image's download failed (`NETWORK_ERROR`, 22 times
 * in one session) and stayed failed; opening the viewer, which downloaded the
 * same CID its own way, showed the picture. The old 2s/6s timer table
 * guessed when the network was back and, offline, ran out.
 *
 * Two halves:
 *   1. the retry rule and its subscription, executed against a fake connection
 *      with fake timers (a retry that arms a timer fails here);
 *   2. the shared download path, executed over a mocked download (single flight,
 *      admission cap, the three outcomes), and the source readings that tie both
 *      readers to it.
 */

let mockConnectionState: string | null = "connected";
jest.mock("@/infrastructure/infraSingleton", () => ({
  tryGetLocalFirstInfra: () =>
    mockConnectionState === null
      ? null
      : { rpc: { getConnectionState: () => mockConnectionState } },
}));
const mockDownload = jest.fn();
const mockCacheFromDataUri = jest.fn();
jest.mock("@/services/AttachmentService", () => ({
  downloadUserAvatar: (...args: unknown[]) => mockDownload(...args),
}));
jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  documentDirectory: "file:///docs/",
}));
jest.mock("@/shared/avatarCache", () => ({
  cacheAvatarFromDataUri: (...args: unknown[]) => mockCacheFromDataUri(...args),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mediaRootFor, releaseMediaAccount, setMediaAccount } from "@/shared/mediaPaths";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import {
  GATEWAY_RETRY_DELAYS_MS,
  classifyFailure,
  gatewayRetryDelayMs,
  outcomeOfFailure,
  retriesOnConnection,
  retryOnConnection,
  viewAfter,
  type AvatarFailureView,
} from "@/ui/UserAvatar/avatarFetchOutcome";
import type { ConnectionSource } from "@/shared/connectionRestored";
import {
  inFlightAvatarFetches,
  loadUserAvatarFile,
  sessionAvatarUriCache,
  userAvatarCacheKey,
} from "@/ui/UserAvatar/avatarFetch";

const FAILED = viewAfter({ kind: "failed", cause: "connection" });
const GATEWAY_FAILED = viewAfter({ kind: "failed", cause: "gateway" });
const WAITING = viewAfter({ kind: "needs_session" });
const NO_ACCOUNT = viewAfter({ kind: "no_account" });
const RENDERED: AvatarFailureView = { imageError: false, awaitingSession: false, cause: null };

/** A connection the test drives: `emit` is the rpc client's state change. */
function fakeConnection(initial: string) {
  let state = initial;
  const handlers = new Set<(s: string) => void>();
  const source: ConnectionSource = {
    getConnectionState: () => state,
    onStateChange: h => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
  };
  return {
    source,
    handlers,
    emit(next: string) {
      state = next;
      for (const h of [...handlers]) h(next);
    },
  };
}

const fileOf = (key: string) => `${mediaRootFor("u1")}avatars/${key}`;

const read = (file: string) => readFileSync(join(__dirname, "..", "..", file), "utf8");

describe("the rule", () => {
  it("a failed download is retried on each transition into connected", () => {
    for (const previous of ["disconnected", "connecting", "reconnecting"]) {
      expect(retriesOnConnection(FAILED, previous, "connected")).toBe(true);
    }
  });

  it("nothing else is a transition into connected", () => {
    expect(retriesOnConnection(FAILED, "connected", "connected")).toBe(false);
    expect(retriesOnConnection(FAILED, "connected", "reconnecting")).toBe(false);
    expect(retriesOnConnection(FAILED, "disconnected", "connecting")).toBe(false);
    expect(retriesOnConnection(FAILED, "connected", "revoked")).toBe(false);
  });

  it("no account open is neither a failure nor a wait: the initials stay, no retry arms", () => {
    expect(NO_ACCOUNT).toEqual({ imageError: false, awaitingSession: false, cause: null });
    expect(retriesOnConnection(NO_ACCOUNT, "reconnecting", "connected")).toBe(false);
  });

  it("an avatar waiting for a session, or not on an error, is left alone", () => {
    expect(retriesOnConnection(WAITING, "reconnecting", "connected")).toBe(false);
    expect(retriesOnConnection(RENDERED, "reconnecting", "connected")).toBe(false);
  });
});

describe("why a download failed", () => {
  const status = (code: string, httpStatus: number) =>
    Object.assign(new Error(code), { code, httpStatus });

  it("connection: the connection was not up when it failed, whatever the error said", () => {
    for (const state of ["disconnected", "connecting", "reconnecting", "revoked"]) {
      expect(classifyFailure(Object.assign(new Error("n"), { code: "NETWORK_ERROR" }), state)).toBe(
        "connection",
      );
      // A 504 that arrives as the socket drops is the connection's failure.
      expect(classifyFailure(status("HTTP_504", 504), state)).toBe("connection");
    }
  });

  it("connection: NOT_CONNECTED is the connection even when the state reads connected", () => {
    expect(
      classifyFailure(Object.assign(new Error("x"), { code: "NOT_CONNECTED" }), "connected"),
    ).toBe("connection");
    expect(classifyFailure(Object.assign(new Error("x"), { code: "NOT_CONNECTED" }), null)).toBe(
      "connection",
    );
  });

  it("gateway: a 5xx, a timeout or a network error while the connection is up", () => {
    expect(classifyFailure(status("HTTP_504", 504), "connected")).toBe("gateway");
    expect(classifyFailure({ code: "HTTP_502" }, "connected")).toBe("gateway");
    expect(classifyFailure({ status: 503 }, "connected")).toBe("gateway");
    expect(classifyFailure(new Error("Download failed with status 500"), "connected")).toBe(
      "gateway",
    );
    expect(classifyFailure({ code: "TIMEOUT" }, "connected")).toBe("gateway");
    expect(classifyFailure({ code: "NETWORK_ERROR" }, "connected")).toBe("gateway");
  });

  it("gateway: with no connection to ask (null) the error alone decides, and a network error is not 'offline'", () => {
    expect(classifyFailure(status("HTTP_504", 504), null)).toBe("gateway");
    expect(classifyFailure({ code: "NETWORK_ERROR" }, null)).toBe("gateway");
  });

  it("other: a refusal no wait changes", () => {
    expect(classifyFailure(status("HTTP_404", 404), "connected")).toBe("other");
    expect(classifyFailure(new Error("Download failed with status 404"), "connected")).toBe(
      "other",
    );
    expect(classifyFailure(new Error("Invalid raw encryption key length: 5"), "connected")).toBe(
      "other",
    );
    expect(classifyFailure(null, "connected")).toBe("other");
    expect(classifyFailure("boom", "connected")).toBe("other");
  });

  it("the outcome carries the cause, and a missing session is still not a failure", () => {
    expect(outcomeOfFailure(status("HTTP_504", 504), "connected")).toEqual({
      kind: "failed",
      cause: "gateway",
    });
    expect(outcomeOfFailure({ code: "NETWORK_ERROR" }, "disconnected")).toEqual({
      kind: "failed",
      cause: "connection",
    });
    expect(outcomeOfFailure(new StorageSessionMissingError("signed_out"), "connected")).toEqual({
      kind: "needs_session",
    });
  });
});

describe("the gateway's bounded backoff", () => {
  it("is a small fixed table of at most three attempts", () => {
    expect(GATEWAY_RETRY_DELAYS_MS.length).toBeLessThanOrEqual(3);
    expect(GATEWAY_RETRY_DELAYS_MS.length).toBeGreaterThan(0);
  });

  it("a gateway failure gets each entry in turn, then none", () => {
    GATEWAY_RETRY_DELAYS_MS.forEach((delay, attempt) => {
      expect(gatewayRetryDelayMs(GATEWAY_FAILED, attempt)).toBe(delay);
    });
    expect(gatewayRetryDelayMs(GATEWAY_FAILED, GATEWAY_RETRY_DELAYS_MS.length)).toBeNull();
  });

  it("no other failure arms a timer, at any attempt", () => {
    const others = [
      viewAfter({ kind: "failed", cause: "connection" }),
      viewAfter({ kind: "failed", cause: "other" }),
      WAITING,
      RENDERED,
      { imageError: true, awaitingSession: false, cause: null }, // a render failure
    ];
    for (const view of others) {
      for (let attempt = 0; attempt <= GATEWAY_RETRY_DELAYS_MS.length + 1; attempt++) {
        expect(gatewayRetryDelayMs(view, attempt)).toBeNull();
      }
    }
  });

  it("a gateway failure is also tried on the next connection transition, once the backoff has run out", () => {
    expect(retriesOnConnection(GATEWAY_FAILED, "reconnecting", "connected")).toBe(true);
  });
});

describe("the subscription", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("a failure while offline arms no timer, and nothing retries until the connection returns", () => {
    const conn = fakeConnection("disconnected");
    const retry = jest.fn();
    let view = RENDERED;
    retryOnConnection(conn.source, () => view, retry);

    view = FAILED; // the download failed offline
    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(jest.getTimerCount()).toBe(0);
    expect(retry).not.toHaveBeenCalled();

    conn.emit("connecting");
    expect(retry).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("the connection returning triggers exactly one retry, at once", () => {
    const conn = fakeConnection("disconnected");
    const retry = jest.fn();
    retryOnConnection(conn.source, () => FAILED, retry);

    conn.emit("connected");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);

    // The same state emitted again is not another transition.
    conn.emit("connected");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("each later transition is one more retry, and only while the view is still on the error", () => {
    const conn = fakeConnection("connected");
    const retry = jest.fn();
    let view = FAILED;
    retryOnConnection(conn.source, () => view, retry);

    conn.emit("reconnecting");
    conn.emit("connected");
    expect(retry).toHaveBeenCalledTimes(1);

    conn.emit("reconnecting");
    view = RENDERED; // the retry succeeded: the error is cleared
    conn.emit("connected");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("subscribing while already connected arms nothing: a failure under a live connection is not looped", () => {
    const conn = fakeConnection("connected");
    const retry = jest.fn();
    retryOnConnection(conn.source, () => FAILED, retry);
    expect(retry).not.toHaveBeenCalled();
    conn.emit("connected");
    expect(retry).not.toHaveBeenCalled();
  });

  it("an avatar awaiting a session is untouched by the connection", () => {
    const conn = fakeConnection("disconnected");
    const retry = jest.fn();
    retryOnConnection(conn.source, () => WAITING, retry);
    conn.emit("connected");
    expect(retry).not.toHaveBeenCalled();
  });

  it("the unsubscribe stops it", () => {
    const conn = fakeConnection("disconnected");
    const retry = jest.fn();
    const off = retryOnConnection(conn.source, () => FAILED, retry);
    off();
    expect(conn.handlers.size).toBe(0);
    conn.emit("connected");
    expect(retry).not.toHaveBeenCalled();
  });
});

describe("the timer table is gone and the view asks the connection", () => {
  it("no delay table or timed-retry rule is left anywhere in src", () => {
    const outcome = read("src/ui/UserAvatar/avatarFetchOutcome.ts");
    expect(outcome).not.toContain("AVATAR_NET_RETRY_DELAYS_MS");
    expect(outcome).not.toContain("netRetryDelayMs");
    const view = read("src/ui/UserAvatar/UserAvatar.tsx");
    expect(view).not.toContain("netRetryDelayMs");
    expect(view).not.toContain("AVATAR_NET_RETRY_DELAYS_MS");
  });

  it("UserAvatar arms its timer through the one rule, and a transition gives the backoff a fresh budget", () => {
    const view = read("src/ui/UserAvatar/UserAvatar.tsx");
    expect(view).toContain("gatewayRetryDelayMs(");
    expect(view).toContain("setFailureCause(view.cause)");
    expect(view).toMatch(/gatewayAttemptRef\.current = 0;\s+setConnectRetry/);
    expect(view).toMatch(/retryCount,\s+connectRetry,\s+gatewayTick,[\s\S]*?mediaAccount,?\s*\]\)/);
  });

  it("UserAvatar watches the account's rpc connection and bumps its own counter", () => {
    const view = read("src/ui/UserAvatar/UserAvatar.tsx");
    expect(view).toContain("useInfra()");
    expect(view).toContain("retryOnConnection(");
    expect(view).toContain("infra.rpc");
    expect(view).toContain("setConnectRetry(n => n + 1)");
    // The download effect re-runs on it.
  });
});

describe("one download path for the profile image and the viewer", () => {
  beforeEach(() => {
    mockDownload.mockReset();
    mockCacheFromDataUri.mockReset();
    mockConnectionState = "connected";
    // The session map and the single-flight belong to the open account.
    setMediaAccount("u1");
    sessionAvatarUriCache.clear();
    inFlightAvatarFetches.clear();
    mockCacheFromDataUri.mockImplementation(async (key: string) => fileOf(key));
  });
  afterEach(() => releaseMediaAccount("u1"));

  it("two readers of one avatar make ONE download and both get the file", async () => {
    let release!: (v: { decryptedData: Uint8Array }) => void;
    mockDownload.mockReturnValue(new Promise(r => (release = r)));

    const profile = loadUserAvatarFile("Qm1", "k", "u1");
    const viewer = loadUserAvatarFile("Qm1", "k", "u1");
    release({ decryptedData: new Uint8Array([1, 2, 3]) });

    const key = userAvatarCacheKey("u1", "Qm1");
    await expect(profile).resolves.toEqual({ kind: "ready", uri: fileOf(key) });
    await expect(viewer).resolves.toEqual({ kind: "ready", uri: fileOf(key) });
    expect(mockDownload).toHaveBeenCalledTimes(1);
    // What lands is what the profile image reads by.
    expect(sessionAvatarUriCache.get(key)).toBe(fileOf(key));
    expect(inFlightAvatarFetches.size).toBe(0);
  });

  it("a failure is dropped the moment it settles: the next ask downloads again", async () => {
    mockConnectionState = "connected";
    mockDownload.mockRejectedValueOnce(
      Object.assign(new Error("net"), { code: "HTTP_504", httpStatus: 504 }),
    );
    await expect(loadUserAvatarFile("Qm2", "k", "u1")).resolves.toEqual({
      kind: "failed",
      cause: "gateway",
    });
    expect(inFlightAvatarFetches.size).toBe(0);

    mockDownload.mockResolvedValueOnce({ decryptedData: new Uint8Array([1]) });
    await expect(loadUserAvatarFile("Qm2", "k", "u1")).resolves.toMatchObject({ kind: "ready" });
    expect(mockDownload).toHaveBeenCalledTimes(2);
  });

  it("the same error offline is the connection's failure, judged at the moment it failed", async () => {
    mockConnectionState = "disconnected";
    mockDownload.mockRejectedValueOnce(Object.assign(new Error("net"), { code: "NETWORK_ERROR" }));
    await expect(loadUserAvatarFile("Qm2b", "k", "u1")).resolves.toEqual({
      kind: "failed",
      cause: "connection",
    });
    mockConnectionState = null; // no infra: absent, not offline
    mockDownload.mockRejectedValueOnce(Object.assign(new Error("net"), { code: "NETWORK_ERROR" }));
    await expect(loadUserAvatarFile("Qm2c", "k", "u1")).resolves.toEqual({
      kind: "failed",
      cause: "gateway",
    });
  });

  it("no session is a different outcome from a failed download", async () => {
    mockDownload.mockRejectedValueOnce(new StorageSessionMissingError("signed_out"));
    await expect(loadUserAvatarFile("Qm3", "k", "u1")).resolves.toEqual({ kind: "needs_session" });
    expect(sessionAvatarUriCache.size).toBe(0);
  });

  it("the admission cap holds: six distinct avatars never run more than four downloads at once", async () => {
    let running = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    mockDownload.mockImplementation(
      () =>
        new Promise(resolve => {
          running++;
          peak = Math.max(peak, running);
          releases.push(() => {
            running--;
            resolve({ decryptedData: new Uint8Array([1]) });
          });
        }),
    );
    const all = Array.from({ length: 6 }, (_, i) => loadUserAvatarFile(`Qm${i}x`, "k", "u1"));
    await Promise.resolve();
    await new Promise(r => setImmediate(r));
    expect(running).toBe(4);
    while (releases.length) {
      releases.shift()!();
      await new Promise(r => setImmediate(r));
    }
    await Promise.all(all);
    expect(peak).toBe(4);
  });

  it("the viewer does not download on its own", () => {
    const viewer = read("src/ui/AvatarViewer/AvatarViewer.tsx");
    expect(viewer).toContain("loadUserAvatarFile(");
    expect(viewer).toContain("userAvatarCacheKey(");
    expect(viewer).not.toContain("downloadUserAvatar");
    expect(viewer).not.toContain("_viewer_");
  });

  it("UserAvatar's own-avatar branch downloads through it too", () => {
    const view = read("src/ui/UserAvatar/UserAvatar.tsx");
    expect(view).toContain("loadUserAvatarFile(avatarUrl, encryptionKey, userId)");
    expect(view).not.toContain("downloadUserAvatar");
  });
});
