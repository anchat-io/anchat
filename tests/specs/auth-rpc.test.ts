/**
 * authRpc timeout accounting.
 *
 * `authRpc` is the ONE pre-bootstrap RPC path — it runs before CompositionRoot
 * exists, so every other client-side guarantee in this suite is unavailable to
 * it. It had no coverage at all until this file.
 *
 * What is pinned here is the budget, not the transport: that `timeoutMs` is
 * spent on the two phases in order (acquire a JWT, then the request), that the
 * abort clock covers only the second, and that every duration reported is
 * MEASURED rather than the configured limit.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { authRpcInvoke, AuthRpcError } from "@/auth/authRpc";
import { reactNativeAbortController } from "../helpers/reactNativeAbort";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** A token cache we can make arbitrarily slow — the phase that outlasted the budget. */
const mockGetAuthToken = jest.fn<Promise<string | null>, []>();
jest.mock("@/auth/getAuthToken", () => ({ getAuthToken: () => mockGetAuthToken() }));
// Reached only when the cache misses; irrelevant to these cases but must exist.
const mockRequestRefresh = jest.fn(async () => undefined);
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: () => mockRequestRefresh() }),
}));
// The one place a call over HTTP attests: scripted per test.
const mockAttestForHttpRetry = jest.fn<Promise<boolean>, [string, string | null]>();
jest.mock("@/infrastructure/auth/deviceAttestation", () => ({
  attestForHttpRetry: (address: string, sent: string | null) =>
    mockAttestForHttpRetry(address, sent),
}));

/**
 * `fetch` that never settles until aborted, and then takes `teardownMs` to
 * actually reject.
 *
 * The delay is not decoration. Without it the elapsed time lands within a
 * millisecond or two of `timeoutMs`, so an assertion on the reported duration
 * passes whether the code reports the measurement or the configured limit —
 * mutation-verified: reverting the fix left this file green. A teardown that
 * outlives the abort is also what really happens (a socket does not close
 * instantly), and it is the shape of the bug: 10688ms spent, "5000ms" reported.
 */
function hangingFetch(teardownMs = 0) {
  const calls: string[] = [];
  const fn = (url: string, init: { signal: AbortSignal }) =>
    new Promise<Response>((_resolve, reject) => {
      calls.push(url);
      init.signal.addEventListener("abort", () => {
        const err = new Error("aborted") as Error & { name: string };
        err.name = "AbortError";
        setTimeout(() => reject(err), teardownMs);
      });
    });
  (global as unknown as { fetch: unknown }).fetch = fn;
  return calls;
}

/** `fetch` that answers with a canonical AckEnvelope after `delay` ms. */
function respondingFetch(delay: number, body: unknown = { ok: true, result: { hi: 1 } }) {
  const calls: string[] = [];
  (global as unknown as { fetch: unknown }).fetch = async (url: string) => {
    calls.push(url);
    await sleep(delay);
    return { status: 200, json: async () => body } as unknown as Response;
  };
  return calls;
}

beforeEach(() => {
  mockGetAuthToken.mockReset();
  mockGetAuthToken.mockResolvedValue("jwt-token");
  mockRequestRefresh.mockClear();
  mockAttestForHttpRetry.mockReset();
});

describe("timeout accounting", () => {
  it("reports the MEASURED elapsed time, not the configured limit", async () => {
    // 60ms budget, then 80ms of teardown after the abort — so the call really
    // costs ~140ms while the configured limit says 60.
    hangingFetch(80);

    const err: AuthRpcError = await authRpcInvoke("user.search", {}, { timeoutMs: 60 }).catch(
      e => e,
    );

    expect(err).toBeInstanceOf(AuthRpcError);
    expect(err.code).toBe("TIMEOUT");
    // The reported number used to be `timeoutMs` verbatim, which is how a call
    // that spent 10688ms logged "timed out after 5000ms" and sent the reader
    // hunting a slow server function. Strictly greater than the limit is what
    // separates a measurement from an echo of the input.
    const reported = Number(/after (\d+)ms/.exec(err.message)?.[1]);
    expect(reported).toBeGreaterThan(60);
  });

  it("does not spend the request's budget on token acquisition", async () => {
    // The token cache takes 40ms of a 200ms budget. The request must still get
    // what remains and succeed — it used to share a clock that had been running
    // since function entry.
    mockGetAuthToken.mockImplementation(async () => {
      await sleep(40);
      return "jwt-token";
    });
    const calls = respondingFetch(80);

    const out = await authRpcInvoke<Record<string, never>, { hi: number }>(
      "user.search",
      {},
      { timeoutMs: 200 },
    );

    expect(out).toEqual({ hi: 1 });
    expect(calls).toHaveLength(1);
  });

  it("names the token phase and never sends the request when the budget is gone", async () => {
    // The original failure's shape: acquisition outlasts the whole budget.
    //
    // Before the fix the AbortController had ALREADY fired by the time `fetch`
    // was reached, so the request was issued and rejected instantly, and the
    // catch blamed the request with a fabricated duration. Now the function
    // stops before the request and says which phase ran out.
    mockGetAuthToken.mockImplementation(async () => {
      await sleep(120);
      return "jwt-token";
    });
    const calls = hangingFetch();

    const err: AuthRpcError = await authRpcInvoke("user.search", {}, { timeoutMs: 50 }).catch(
      e => e,
    );

    expect(err.code).toBe("TIMEOUT");
    expect(err.message).toContain("acquiring an auth token");
    // Not merely a nicer message: no request is sent at all.
    expect(calls).toHaveLength(0);
  });

  it("marks a timeout retryable so the caller can back off rather than fail", async () => {
    hangingFetch();

    const err: AuthRpcError = await authRpcInvoke("user.search", {}, { timeoutMs: 40 }).catch(
      e => e,
    );

    expect(err.retryable).toBe(true);
  });

  it("skips token acquisition entirely when the caller supplies one", async () => {
    const calls = respondingFetch(5);

    await authRpcInvoke("user.search", {}, { timeoutMs: 500, bearerToken: "caller-jwt" });

    // A pre-bootstrap caller that already holds a JWT must not pay the cache
    // poll — this is the path signup uses before any session exists.
    expect(mockGetAuthToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });
});

describe("error envelope", () => {
  it("surfaces the gateway's code and message rather than a generic failure", async () => {
    respondingFetch(0, {
      ok: false,
      error: { code: "VALIDATION_FAILED", message: "username too short", retryable: false },
    });

    const err: AuthRpcError = await authRpcInvoke("user.create", {}, { timeoutMs: 500 }).catch(
      e => e,
    );

    // Gateway 0.122.2+ guarantees this shape on every path; the
    // client must not flatten it back into "something went wrong".
    expect(err.code).toBe("VALIDATION_FAILED");
    expect(err.message).toContain("username too short");
    expect(err.retryable).toBe(false);
  });

  it("reports a non-JSON body as a server error, not a parse crash", async () => {
    (global as unknown as { fetch: unknown }).fetch = async () =>
      ({
        status: 502,
        json: async () => {
          throw new Error("not json");
        },
      }) as unknown as Response;

    const err: AuthRpcError = await authRpcInvoke("user.search", {}, { timeoutMs: 500 }).catch(
      e => e,
    );

    expect(err).toBeInstanceOf(AuthRpcError);
    expect(err.code).toBe("SERVER_ERROR");
    expect(err.retryable).toBe(true);
  });
});

/**
 * `device.revoke-self` is sent by a phone that erased the account it
 * names, so it holds no session of it — and any session it does hold is
 * another account's, which must not be attached (the server would learn the
 * two accounts share a phone).
 */
describe("withoutSession [E4]", () => {
  function recordingFetch(status: number, body: unknown) {
    const sent: { url: string; headers: Record<string, string> }[] = [];
    (global as unknown as { fetch: unknown }).fetch = async (
      url: string,
      init: { headers: Record<string, string> },
    ) => {
      sent.push({ url, headers: init.headers });
      return { status, json: async () => body } as unknown as Response;
    };
    return sent;
  }

  it("sends no credential and never looks for one, even while another account is signed in", async () => {
    const sent = recordingFetch(200, { ok: true, result: { outcome: "landed" } });

    const out = await authRpcInvoke("device.revoke-self", {}, { withoutSession: true });

    expect(out).toEqual({ outcome: "landed" });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toMatch(/\/device-revoke-self$/);
    // MUTATION: the token phase run for it — the signed-in account's JWT rides
    // along with another account's removal.
    expect(sent[0].headers.Authorization).toBeUndefined();
    expect(mockGetAuthToken).not.toHaveBeenCalled();
    expect(mockRequestRefresh).not.toHaveBeenCalled();
  });

  it("answers a 401 as the refusal it is: no renewal, no second request", async () => {
    const sent = recordingFetch(401, { error: "unauthorized", code: "AUTH_REQUIRED" });

    const err: AuthRpcError = await authRpcInvoke(
      "device.revoke-self",
      {},
      { withoutSession: true },
    ).catch(e => e);

    expect(err).toBeInstanceOf(AuthRpcError);
    expect(err.code).toBe("AUTH_REQUIRED");
    // MUTATION: the renew-and-retry kept — a refresh of whoever is signed in,
    // and the request sent again under that session.
    expect(sent).toHaveLength(1);
    expect(mockRequestRefresh).not.toHaveBeenCalled();
  });
});

describe("the caller's signal", () => {
  // React Native's own controller: `aborted` and the abort event, nothing newer.
  const RNAbortController = reactNativeAbortController();

  it("ends a request in flight at once as ABORTED, not retryable, long before its budget", async () => {
    const calls = hangingFetch();
    const caller = new RNAbortController();
    const started = Date.now();
    const pending = authRpcInvoke(
      "link.relay",
      {},
      { withoutSession: true, timeoutMs: 10_000, signal: caller.signal },
    ).catch(e => e);
    await sleep(20);
    caller.abort();
    const err: AuthRpcError = await pending;
    // MUTATION: the caller's signal not linked to the request — it runs to its
    // 10 s budget and ends TIMEOUT (retryable).
    expect(err).toBeInstanceOf(AuthRpcError);
    expect(err.code).toBe("ABORTED");
    expect(err.retryable).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toHaveLength(1);
  });

  it("sends nothing for a signal already aborted", async () => {
    const calls = hangingFetch();
    const caller = new RNAbortController();
    caller.abort();
    const err: AuthRpcError = await authRpcInvoke(
      "link.relay",
      {},
      { withoutSession: true, signal: caller.signal },
    ).catch(e => e);
    expect(err.code).toBe("ABORTED");
    expect(calls).toHaveLength(0);
  });
});

/**
 * Under an enforcing attestation policy the gateway refuses an
 * unattested token 403 ATTESTATION_REQUIRED, on an HTTP call as on the socket.
 * The call attests in one place and is sent again ONCE.
 */
describe("a call the attestation policy refused", () => {
  const { authStore } =
    require("@/state/stores/authStore") as typeof import("@/state/stores/authStore");
  const REFUSED = { error: "attestation required", code: "ATTESTATION_REQUIRED" };

  function scriptedFetch(answers: { status: number; body: unknown }[]) {
    const sent: (string | null)[] = [];
    (global as unknown as { fetch: unknown }).fetch = async (
      _url: string,
      init: { headers: HeadersInit },
    ) => {
      sent.push(new Headers(init.headers).get("Authorization"));
      const next = answers.shift();
      if (!next) throw new Error("unscripted request");
      return { status: next.status, json: async () => next.body } as unknown as Response;
    };
    return sent;
  }

  beforeEach(() => {
    authStore.setState({ walletAddress: "AliceWallet" } as never);
  });

  it("attests and is sent again once, with the token the attestation left", async () => {
    const sent = scriptedFetch([
      { status: 403, body: REFUSED },
      { status: 200, body: { ok: true, result: { hi: 2 } } },
    ]);
    mockGetAuthToken.mockResolvedValueOnce("unattested").mockResolvedValueOnce("attested");
    mockAttestForHttpRetry.mockResolvedValue(true);

    // MUTATION: no retry — every HTTP call of a session whose token lacks `att` fails under
    // enforce (the signup, the bootstrap sync), though one proof would let it through.
    await expect(authRpcInvoke("user.search", {})).resolves.toEqual({ hi: 2 });
    expect(mockAttestForHttpRetry).toHaveBeenCalledWith("AliceWallet", "unattested");
    expect(sent).toEqual(["Bearer unattested", "Bearer attested"]);
  });

  it("is sent again ONCE: a second refusal is the answer", async () => {
    const sent = scriptedFetch([
      { status: 403, body: REFUSED },
      { status: 403, body: REFUSED },
    ]);
    mockAttestForHttpRetry.mockResolvedValue(true);

    const err: AuthRpcError = await authRpcInvoke("user.search", {}).catch(e => e);
    // MUTATION: retried while refused — a loop of proofs and requests.
    expect(err.code).toBe("ATTESTATION_REQUIRED");
    expect(sent).toHaveLength(2);
    expect(mockAttestForHttpRetry).toHaveBeenCalledTimes(1);
  });

  it("is not sent again when no attestation was made, and says the gateway's code", async () => {
    const sent = scriptedFetch([{ status: 403, body: REFUSED }]);
    mockAttestForHttpRetry.mockResolvedValue(false);

    const err: AuthRpcError = await authRpcInvoke("user.search", {}).catch(e => e);
    expect(err.code).toBe("ATTESTATION_REQUIRED");
    expect(sent).toHaveLength(1);
  });

  it("a call sent with no credential never attests: a public function is not judged", async () => {
    scriptedFetch([{ status: 403, body: REFUSED }]);

    const err: AuthRpcError = await authRpcInvoke(
      "directory.find",
      {},
      { withoutSession: true },
    ).catch(e => e);
    expect(err.code).toBe("ATTESTATION_REQUIRED");
    // MUTATION: attested for a call that carries no session — this phone's session proven
    // for a request that must not name it.
    expect(mockAttestForHttpRetry).not.toHaveBeenCalled();
  });
});

/**
 * A 401 is renewed once and the call sent again; the retry answers for itself.
 * Its refusal used to be swallowed and the FIRST 401 thrown in its place, so a
 * second ATTESTATION_REQUIRED (or any refusal the retry got) read as an expired
 * session.
 */
describe("the retry after a 401 renewal answers for itself", () => {
  const UNAUTHORIZED = { error: "token expired", code: "AUTH_EXPIRED" };

  function scriptedFetch(answers: { status: number; body: unknown }[]) {
    let sent = 0;
    (global as unknown as { fetch: unknown }).fetch = async () => {
      sent++;
      const next = answers.shift();
      if (!next) throw new Error("unscripted request");
      return { status: next.status, json: async () => next.body } as unknown as Response;
    };
    return () => sent;
  }

  it("surfaces the retry's own refusal, not the 401 before it", async () => {
    const sent = scriptedFetch([
      { status: 401, body: UNAUTHORIZED },
      { status: 403, body: { error: "attestation required", code: "ATTESTATION_REQUIRED" } },
    ]);

    const err: AuthRpcError = await authRpcInvoke("user.search", {}).catch(e => e);
    // MUTATION: the retry inside the renewal's try — its refusal swallowed, AUTH_EXPIRED thrown.
    expect(err.code).toBe("ATTESTATION_REQUIRED");
    expect(mockRequestRefresh).toHaveBeenCalledTimes(1);
    expect(sent()).toBe(2);
  });

  it("answers the retry's result when it succeeds", async () => {
    scriptedFetch([
      { status: 401, body: UNAUTHORIZED },
      { status: 200, body: { ok: true, result: { hi: 3 } } },
    ]);
    await expect(authRpcInvoke("user.search", {})).resolves.toEqual({ hi: 3 });
  });

  it("a renewal that failed leaves the 401 the answer, naming the renewal's failure", async () => {
    const sent = scriptedFetch([{ status: 401, body: UNAUTHORIZED }]);
    mockRequestRefresh.mockRejectedValueOnce(new Error("refresh token revoked"));

    const err: AuthRpcError = await authRpcInvoke("user.search", {}).catch(e => e);
    expect(err.code).toBe("AUTH_EXPIRED");
    // MUTATION: the renewal's failure swallowed — nothing says why no retry was sent.
    expect(err.details?.refresh_failed).toBe("refresh token revoked");
    expect(sent()).toBe(1);
  });
});
