/**
 * The account picker downloaded every stored account's avatar with no
 * session, was refused `AUTH_MISSING` ("no credential was presented") and tried
 * the same request again on a timer, three times, with a spinner in front.
 *
 * "No credential was presented" cannot change without somebody signing in, so:
 *   - a storage read with no session sends NOTHING and says so by name;
 *   - that answer — raised locally or refused by the gateway — is classified
 *     "needs a session", not "failed";
 *   - the avatar's timed retries apply to a failed download only.
 */

const mockGetAuthToken = jest.fn<Promise<string | null>, []>();
const mockRequestRefresh = jest.fn<Promise<void>, []>();
const mockUpdateAuth = jest.fn<Promise<void>, [string]>();
let mockConnJwt: string | null = null;
const mockGetBinary = jest.fn();

jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: () => mockGetAuthToken() }));
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: () => mockRequestRefresh() }),
}));
jest.mock("@/infrastructure/sync/connection/ConnectionLayer", () => ({
  getConnectionLayer: () => ({
    getJwt: () => mockConnJwt,
    updateAuth: (jwt: string) => mockUpdateAuth(jwt),
  }),
}));
jest.mock("@/infrastructure/sdk/client", () => ({
  getClient: () => ({ storage: { httpClient: { getBinary: mockGetBinary } } }),
}));

import {
  AUTH_MISSING_CODE,
  StorageSessionMissingError,
  isSessionMissing,
} from "@/auth/sessionMissing";
import { ensureStorageReadSession, hasStorageReadSession } from "@/data/attachments/storageAuth";
import { downloadUserAvatar } from "@/services/AttachmentService";
import {
  outcomeOfFailure,
  rearmsOnAuthStatus,
  keyHeldSinceLoad,
  rearmsOnMediaKey,
  retriesOnConnection,
  viewAfter,
  waitsForMediaKey,
} from "@/ui/UserAvatar/avatarFetchOutcome";
import { authStore } from "@/state/stores/authStore";
import { ERROR_CODES, describeLoadFailure } from "@/shared/errorMessages";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SIGNED_OUT = {
  status: "unauthenticated" as const,
  userId: null,
  rootId: null,
  walletAddress: null,
  chainType: null,
};
const SIGNED_IN = {
  status: "authenticated" as const,
  userId: "user-1",
  rootId: "root-1",
  walletAddress: "wallet-1",
  chainType: "solana" as const,
};

/** What the SDK raises for a gateway refusal: a typed error with `code` and `httpStatus`. */
function gatewayRefusal(code: string, httpStatus: number) {
  return Object.assign(new Error(code), { code, httpStatus });
}

beforeEach(() => {
  authStore.setState(SIGNED_OUT);
  mockConnJwt = null;
  mockGetAuthToken.mockReset();
  mockRequestRefresh.mockReset().mockResolvedValue(undefined);
  mockUpdateAuth.mockReset().mockResolvedValue(undefined);
  mockGetBinary.mockReset();
});

describe("ensureStorageReadSession", () => {
  it("with nobody signed in it throws before asking for a token or minting one", async () => {
    await expect(ensureStorageReadSession()).rejects.toMatchObject({
      name: "StorageSessionMissingError",
      reason: "signed_out",
    });
    expect(hasStorageReadSession()).toBe(false);
    expect(mockGetAuthToken).not.toHaveBeenCalled();
    expect(mockRequestRefresh).not.toHaveBeenCalled();
  });

  it("signed in with a live JWT binds it to the SDK and returns", async () => {
    authStore.setState(SIGNED_IN);
    mockGetAuthToken.mockResolvedValue("jwt-live");
    await ensureStorageReadSession();
    expect(mockUpdateAuth).toHaveBeenCalledWith("jwt-live");
    expect(mockRequestRefresh).not.toHaveBeenCalled();
  });

  it("signed in with no JWT joins the mint, and uses the token it produced", async () => {
    authStore.setState(SIGNED_IN);
    mockGetAuthToken.mockResolvedValueOnce(null).mockResolvedValueOnce("jwt-minted");
    await ensureStorageReadSession();
    expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
    expect(mockUpdateAuth).toHaveBeenCalledWith("jwt-minted");
  });

  it("signed in but still no JWT after the mint is a different fact from signed out", async () => {
    authStore.setState(SIGNED_IN);
    mockGetAuthToken.mockResolvedValue(null);
    await expect(ensureStorageReadSession()).rejects.toMatchObject({
      name: "StorageSessionMissingError",
      reason: "no_live_jwt",
    });
  });
});

describe("a download with no session sends nothing", () => {
  it("downloadUserAvatar never reaches the storage endpoint and reports a missing session", async () => {
    const err = await downloadUserAvatar("Qm".padEnd(46, "a"), "00".repeat(32)).catch(e => e);
    expect(err).toBeInstanceOf(StorageSessionMissingError);
    expect(isSessionMissing(err)).toBe(true);
    expect(mockGetBinary).not.toHaveBeenCalled();
  });
});

describe("what counts as 'needs a session'", () => {
  it("both the local refusal and the gateway's AUTH_MISSING are the same fact", () => {
    expect(isSessionMissing(new StorageSessionMissingError("signed_out"))).toBe(true);
    expect(isSessionMissing(gatewayRefusal(AUTH_MISSING_CODE, 401))).toBe(true);
  });

  it("every other failure stays a failure, including other auth refusals", () => {
    for (const err of [
      gatewayRefusal("AUTH_EXPIRED", 401),
      gatewayRefusal("AUTH_REVOKED", 401),
      gatewayRefusal("AUTH_UNAVAILABLE", 503),
      gatewayRefusal("HTTP_504", 504),
      new Error("Download failed with status 500"),
      null,
      undefined,
      "AUTH_MISSING",
    ]) {
      expect(isSessionMissing(err)).toBe(false);
    }
  });

  it("the avatar view classifies by it", () => {
    expect(outcomeOfFailure(gatewayRefusal(AUTH_MISSING_CODE, 401), "connected")).toEqual({
      kind: "needs_session",
    });
    expect(outcomeOfFailure(gatewayRefusal("HTTP_504", 504), "connected")).toEqual({
      kind: "failed",
      cause: "gateway",
    });
  });
});

describe("the avatar's retry on the connection", () => {
  it("an avatar waiting for a session is not retried when the connection returns, from any state", () => {
    const view = viewAfter({ kind: "needs_session" });
    expect(view).toEqual({ imageError: false, awaitingSession: true, cause: null });
    for (const previous of ["disconnected", "connecting", "reconnecting"]) {
      expect(retriesOnConnection(view, previous, "connected")).toBe(false);
    }
  });

  it("a failed download is retried when the connection returns", () => {
    const view = viewAfter({ kind: "failed", cause: "connection" });
    expect(view).toEqual({ imageError: true, awaitingSession: false, cause: "connection" });
    expect(retriesOnConnection(view, "reconnecting", "connected")).toBe(true);
  });
});

describe("the missing-session text is coded copy, not a log line", () => {
  it("describeLoadFailure shows the coded text, never the error's own message", () => {
    const err = new StorageSessionMissingError("signed_out");
    const shown = describeLoadFailure(err, "Failed to load image");
    expect(shown).toContain("(AUTH-050)");
    expect(shown).not.toContain(err.message);
    expect(shown).not.toMatch(/storage read|not sent|JWT/i);
    // The gateway's own AUTH_MISSING is the same fact and reads the same.
    expect(describeLoadFailure(gatewayRefusal(AUTH_MISSING_CODE, 401), "x")).toBe(shown);
  });

  it("signed in with the JWT still on its way reads 'still connecting', with its own code", () => {
    const shown = describeLoadFailure(
      new StorageSessionMissingError("no_live_jwt"),
      "Failed to load image",
    );
    expect(shown).toBe("Still connecting. Try again in a moment. (AUTH-051)");
    expect(shown).not.toContain("Sign in");
  });

  it("signed out reads 'sign in', with its own code", () => {
    expect(
      describeLoadFailure(new StorageSessionMissingError("signed_out"), "Failed to load image"),
    ).toBe("Sign in to load this. (AUTH-050)");
  });

  it("every other failure shows what it showed before", () => {
    expect(describeLoadFailure(new Error("Missing key v3"), "Failed to load image")).toBe(
      "Missing key v3",
    );
    expect(describeLoadFailure("nope", "Failed to load image")).toBe("Failed to load image");
  });

  it("AUTH-050 and AUTH-051 are in the support registry", () => {
    expect(ERROR_CODES["AUTH-050"]).toBeDefined();
    expect(ERROR_CODES["AUTH-051"]).toBeDefined();
  });

  it("the bubbles that show a load failure go through it", () => {
    // The document bubble shows the failure's text; the media bubble shows a
    // failure by its KIND (`classifyMediaLoadFailure`, where a missing
    // session is `no_session`), and neither shows a raw message.
    const read = (file: string) => readFileSync(join(__dirname, "..", "..", file), "utf8");
    expect(read("src/ui/DocumentBubble/DocumentBubble.tsx")).toContain("describeLoadFailure(");
    expect(read("src/ui/AttachmentBubble/AttachmentBubble.tsx")).toContain(
      "classifyMediaLoadFailure(",
    );
    for (const file of [
      "src/ui/AttachmentBubble/AttachmentBubble.tsx",
      "src/ui/DocumentBubble/DocumentBubble.tsx",
    ]) {
      const source = read(file);
      expect(source).not.toMatch(/setError\(err instanceof Error \? err\.message/);
      expect(source).not.toMatch(/errorMessage = err instanceof Error \? err\.message/);
    }
  });
});

describe("an avatar waiting for a session re-arms when one appears", () => {
  it("the auth status turning authenticated re-arms a waiting avatar", () => {
    expect(rearmsOnAuthStatus("unauthenticated", "authenticated", true)).toBe(true);
    expect(rearmsOnAuthStatus("loading", "authenticated", true)).toBe(true);
    expect(rearmsOnAuthStatus("pending_encryption", "authenticated", true)).toBe(true);
  });

  it("nothing else does — not staying authenticated, not signing out, not an avatar that is not waiting", () => {
    expect(rearmsOnAuthStatus("authenticated", "authenticated", true)).toBe(false);
    expect(rearmsOnAuthStatus("authenticated", "unauthenticated", true)).toBe(false);
    expect(rearmsOnAuthStatus("unauthenticated", "loading", true)).toBe(false);
    expect(rearmsOnAuthStatus("unauthenticated", "authenticated", false)).toBe(false);
  });

  it("the avatar view subscribes to the auth store and asks that rule", () => {
    const source = readFileSync(
      join(__dirname, "..", "..", "src/ui/UserAvatar/UserAvatar.tsx"),
      "utf8",
    );
    expect(source).toContain("authStore.subscribe(");
    expect(source).toContain(
      "rearmsOnAuthStatus(previous, state.status, awaitingSessionRef.current)",
    );
  });
});

describe("an avatar whose load met the lock loads again at the unlock, without clearing its cache", () => {
  it("the lock is told by the gate's code, not by any failure", () => {
    expect(waitsForMediaKey(Object.assign(new Error("x"), { code: "media.locked" }))).toBe(true);
    expect(waitsForMediaKey(Object.assign(new Error("x"), { code: "media.file_missing" }))).toBe(
      false,
    );
    expect(waitsForMediaKey(new Error("media.locked"))).toBe(false);
    expect(waitsForMediaKey(null)).toBe(false);
  });

  it("only a view waiting for the key re-arms when it is held", () => {
    expect(rearmsOnMediaKey(true)).toBe(true);
    expect(rearmsOnMediaKey(false)).toBe(false);
  });

  it("a key held while the load was refused loads again at once, not at the next unlock", () => {
    expect(keyHeldSinceLoad(3, 4)).toBe(true);
    expect(keyHeldSinceLoad(3, 3)).toBe(false);
    const source = readFileSync(
      join(__dirname, "..", "..", "src/ui/UserAvatar/UserAvatar.tsx"),
      "utf8",
    );
    // MUTATION: the wait drawn without asking whether the unlock already came — the listener
    // was not armed yet, and the avatar stays on its initials until the next unlock.
    expect(source).toContain("const keyAtLoad = mediaKeyHeldEpoch();");
    expect(source).toContain("if (keyHeldSinceLoad(keyAtLoad, mediaKeyHeldEpoch())) {");
    expect(source).toContain("awaitingKeyRef.current = true;");
  });

  it("the view hears the key being held and loads on a counter of its own, never retryCount", () => {
    const source = readFileSync(
      join(__dirname, "..", "..", "src/ui/UserAvatar/UserAvatar.tsx"),
      "utf8",
    );
    expect(source).toContain("return onMediaKeyHeld(() => {");
    // MUTATION: routed through retryCount — the unlock clears a good sealed cache and downloads.
    expect(source).toContain(
      "if (rearmsOnMediaKey(awaitingKeyRef.current)) setKeyRetry(n => n + 1);",
    );
    expect(source).toMatch(/gatewayTick,\n\s+keyRetry,/);
  });
});
