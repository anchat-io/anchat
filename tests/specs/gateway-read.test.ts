/**
 * How the deploy guard reads a gateway (scripts/gateway-read.cjs):
 * a 429 is waited out as the gateway says, a gateway that is starting is waited
 * for within a bound for the whole run, and everything else is an error at once.
 *
 * The fetch is a fake and so are the clock and the sleep (the sleep advances the
 * clock), so no spec waits in real time. The answers are the gateway's own:
 * the rate limiter's 429 (gateway rate_limiter.go, httputil rpc_error.go), the
 * readiness gate's 503 (gateway readiness.go readinessGate).
 */
import { FAKE_ADMIN_KEY, FAKE_RUNTIME_KEY } from "../helpers/fakeOramaKeys";

interface FakeResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}
type Init = {
  method: string;
  headers: Record<string, string>;
  body?: string | FormData;
  redirect?: string;
  signal?: AbortSignal;
};
type Fetch = (url: string, init: Init) => Promise<FakeResponse>;
interface Reader {
  read(url: string, token: string): Promise<unknown>;
  call(method: string, url: string, token: string, payload?: unknown): Promise<unknown>;
  session(gateway: string, credential: string, namespace: string): Promise<string>;
  upload(
    url: string,
    token: string,
    form: { fields: [string, string][]; file: { field: string; name: string; bytes: Buffer } },
  ): Promise<unknown>;
}
interface Lib {
  RATE_WAITS: number;
  BACKOFF_FIRST_MS: number;
  BACKOFF_CAP_MS: number;
  HINT_CAP_MS: number;
  RATE_BUDGET_MS: number;
  DEPLOY_RATE_BUDGET_MS: number;
  READY_POLL_MS: number;
  READY_BUDGET_MS: number;
  REQUEST_TIMEOUT_MS: number;
  UPLOAD_TIMEOUT_MS: number;
  gatewayReader(deps: {
    fetchImpl: Fetch;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    say: (line: string) => void;
    rateBudgetMs?: number;
  }): Reader;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/gateway-read.cjs");

const URL_FUNCTIONS = "https://devnet.orama.test/v1/functions?all=true";
const TOKEN = "session-token";

const respond = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): FakeResponse => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: name => headers[name.toLowerCase()] ?? null },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const ok = (body: unknown) => respond(200, body);
// httputil.WriteRPCError for a 429: the envelope, and the header beside it.
const limited = (retryAfter?: number, header?: string) =>
  respond(
    429,
    {
      ok: false,
      error: {
        code: "RATE_LIMITED",
        message: "too many requests",
        retryable: true,
        ...(retryAfter === undefined ? {} : { retry_after: retryAfter }),
      },
    },
    header === undefined ? {} : { "retry-after": header },
  );
// readinessGate: publicReadiness plus `error: "gateway is <state>"`.
const gate = (state: string, reason = "schema") =>
  respond(503, {
    status: state,
    reason,
    since: "2026-11-03T09:00:00Z",
    error: `gateway is ${state}`,
  });

/** A world that is never called: for a reader refused at construction. */
const WORLD_STUB = {
  fetchImpl: async () => {
    throw new Error("not called");
  },
  sleep: async () => {},
  now: () => 0,
  say: () => {},
};

/** A reader over `answers` in order, on a virtual clock the sleep moves. */
function harness(answers: (FakeResponse | Error)[], rateBudgetMs?: number) {
  let clock = 1_000_000;
  const slept: number[] = [];
  const said: string[] = [];
  const calls: ({ url: string } & Init)[] = [];
  const queue = [...answers];
  const reader = lib.gatewayReader({
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      const next = queue.shift();
      if (next === undefined) throw new Error("the fake gateway has no answer left");
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async ms => {
      slept.push(ms);
      clock += ms;
    },
    now: () => clock,
    say: line => said.push(line),
    ...(rateBudgetMs === undefined ? {} : { rateBudgetMs }),
  });
  return { reader, slept, said, calls, left: () => queue.length };
}

describe("a read that is answered", () => {
  it("sends the session as the bearer and returns the parsed answer", async () => {
    const h = harness([ok({ functions: [], count: 0 })]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).resolves.toEqual({ functions: [], count: 0 });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({
      url: URL_FUNCTIONS,
      method: "GET",
      headers: { Authorization: `Bearer ${TOKEN}` },
      // A redirect would carry the bearer to another host; a request has a deadline.
      redirect: "error",
    });
    expect(h.calls[0].signal).toBeInstanceOf(AbortSignal);
    expect(h.slept).toEqual([]);
  });

  it("an answer that is not JSON is an error, never an empty answer", async () => {
    const h = harness([ok("<html>")]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(/answer is not JSON/);
  });
});

describe("a 429", () => {
  it("is waited out by its Retry-After header, then the read is made again", async () => {
    // MUTATION: the header ignored — the 2.5 s it asks for becomes the 2 s of
    // the backoff, and the gateway is asked again before it said it would answer.
    const h = harness([limited(undefined, "2.5"), ok({ done: true })]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).resolves.toEqual({ done: true });
    expect(h.slept).toEqual([2500]);
    expect(h.said).toEqual([
      "[gateway] rate limited on GET devnet.orama.test/v1/functions?all=true: waiting 2.5 s (wait 1/5)",
    ]);
  });

  it("prefers the header to the envelope's retry_after, and reads the envelope without one", async () => {
    const both = harness([limited(9, "3"), ok({})]);
    await both.reader.read(URL_FUNCTIONS, TOKEN);
    expect(both.slept).toEqual([3000]);
    // MUTATION: the envelope's retry_after ignored — a 429 with only the body hint backs off blind.
    const body = harness([limited(7), ok({})]);
    await body.reader.read(URL_FUNCTIONS, TOKEN);
    expect(body.slept).toEqual([7000]);
  });

  it("with no hint waits 2 s, 4 s, 8 s … and no longer than 30 s", async () => {
    const h = harness([limited(), limited(), limited(), limited(), limited(), ok({})]);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    expect(h.slept).toEqual([2000, 4000, 8000, 16000, 30000]);
    expect(lib.BACKOFF_FIRST_MS).toBe(2000);
    expect(lib.BACKOFF_CAP_MS).toBe(30000);
  });

  it("a header that is not a number is no hint", async () => {
    const h = harness([limited(undefined, "Wed, 21 Oct 2026 07:28:00 GMT"), ok({})]);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    expect(h.slept).toEqual([2000]);
  });

  it("fails past five waits, naming the route", async () => {
    // MUTATION: the bound removed — a gateway that never answers holds the run for ever.
    const h = harness(Array.from({ length: 6 }, () => limited(1)));
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "GET devnet.orama.test/v1/functions?all=true: still rate limited (HTTP 429) after 5 waits",
    );
    expect(h.slept).toEqual([1000, 1000, 1000, 1000, 1000]);
    expect(h.left()).toBe(0);
    expect(lib.RATE_WAITS).toBe(5);
  });

  it("counts its waits per request, not per run", async () => {
    const h = harness([limited(1), limited(1), ok({}), limited(1), ok({})]);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    expect(h.slept).toEqual([1000, 1000, 1000]);
  });

  it("does not sleep an hour on a hint that long: it fails naming it", async () => {
    const h = harness([limited(3600)]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      /asks for 3600 s — more than 120 s/,
    );
    expect(h.slept).toEqual([]);
  });
});

describe("a gateway that is starting", () => {
  it("is named, waited for every 5 s and read again when it is ready", async () => {
    const h = harness([gate("starting"), gate("starting", "post-schema"), ok({ up: true })]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).resolves.toEqual({ up: true });
    expect(h.slept).toEqual([5000, 5000]);
    // Said, with what the gateway reported, each time it is asked again.
    expect(h.said).toEqual([
      "[gateway] the gateway is starting — waiting (schema, since 2026-11-03T09:00:00Z; GET devnet.orama.test/v1/functions?all=true)",
      "[gateway] the gateway is starting — waiting (post-schema, since 2026-11-03T09:00:00Z; GET devnet.orama.test/v1/functions?all=true)",
    ]);
  });

  it("gives up after 120 s in all, saying the gateway did not become ready", async () => {
    // MUTATION: the bound removed — a gateway that never starts holds the run for ever.
    const h = harness(Array.from({ length: 40 }, () => gate("starting")));
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "the gateway did not become ready in 120 s",
    );
    expect(h.slept.reduce((a, b) => a + b, 0)).toBe(120_000);
    expect(lib.READY_BUDGET_MS).toBe(120_000);
    expect(lib.READY_POLL_MS).toBe(5000);
  });

  it("spends one budget for the whole run, not one per read", async () => {
    const h = harness([
      ...Array.from({ length: 20 }, () => gate("starting")),
      ok({}),
      ...Array.from({ length: 10 }, () => gate("starting")),
    ]);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    // 100 s are spent; this read has 20 s left of the run's 120, not a new 120.
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(/did not become ready/);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBe(120_000);
  });

  it("a gateway that is blocked is an error at once: waiting cannot fix a schema below the binary's", async () => {
    const h = harness([gate("blocked", "schema-version")]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      /the gateway is blocked \(schema-version\) — waiting cannot fix that/,
    );
    expect(h.slept).toEqual([]);
  });

  it("a 503 of any other shape is an error at once", async () => {
    // MUTATION: every 503 waited for — a gateway that is down reads as starting.
    for (const body of [
      "upstream connect error",
      { ok: false, error: { code: "SERVICE_UNAVAILABLE", message: "push not configured" } },
      { error: "the gateway is starting" },
    ]) {
      const h = harness([respond(503, body)]);
      await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(/HTTP 503/);
      expect(h.slept).toEqual([]);
    }
  });
});

describe("every other answer", () => {
  it("a 401 is an error at once, with the gateway's reason", async () => {
    const h = harness([
      respond(401, { ok: false, error: { code: "UNAUTHORIZED", message: "token expired" } }),
    ]);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "GET devnet.orama.test/v1/functions?all=true: HTTP 401: token expired",
    );
    expect(h.slept).toEqual([]);
    expect(h.left()).toBe(0);
  });

  it("a 404, a 500 and a failure to reach the gateway are errors at once", async () => {
    for (const answer of [
      respond(404, "not found"),
      respond(500, { error: "boom" }),
      new Error("ENOTFOUND"),
    ]) {
      const h = harness([answer]);
      await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow();
      expect(h.slept).toEqual([]);
    }
  });
});

const KEY = FAKE_ADMIN_KEY;
const GATEWAY = "https://devnet.orama.test";
const SESSION_BODY = {
  access_token: "jwt-of-the-session",
  token_type: "Bearer",
  namespace: "example-ns",
};

describe("a session", () => {
  it("is the admin key traded once, for the namespace asked", async () => {
    const h = harness([ok(SESSION_BODY)]);
    await expect(h.reader.session(GATEWAY, KEY, "example-ns")).resolves.toBe("jwt-of-the-session");
    expect(h.calls[0]).toMatchObject({
      url: `${GATEWAY}/v1/auth/token`,
      method: "POST",
      body: "{}",
      headers: { Authorization: `Bearer ${KEY}` },
    });
  });

  it("is refused when it is for another namespace, or names none", async () => {
    // MUTATION: the namespace unchecked — every read after it is about whichever
    // namespace the key belongs to.
    for (const body of [{ ...SESSION_BODY, namespace: "other-ns" }, { access_token: "t" }]) {
      const h = harness([ok(body)]);
      await expect(h.reader.session(GATEWAY, KEY, "example-ns")).rejects.toThrow(
        /the session is for (another namespace|no namespace), not example-ns/,
      );
    }
    const none = harness([ok({ namespace: "example-ns" })]);
    await expect(none.reader.session(GATEWAY, KEY, "example-ns")).rejects.toThrow(/names no token/);
  });

  it("goes to an https gateway only: the key is never sent over http", async () => {
    const h = harness([ok(SESSION_BODY)]);
    await expect(h.reader.session("http://devnet.orama.test", KEY, "example-ns")).rejects.toThrow(
      /is not https/,
    );
    expect(h.calls).toEqual([]);
  });

  it("waits out the sign-in limiter's 429: Retry-After 60 and the envelope's retry_after", async () => {
    // gateway rate_limiter.go: the credential-minting paths answer 429 with
    // Retry-After: 60 and RATE_LIMITED retry_after 60 (30 a minute, burst 10).
    const h = harness([limited(60, "60"), ok(SESSION_BODY)]);
    await expect(h.reader.session(GATEWAY, KEY, "example-ns")).resolves.toBe("jwt-of-the-session");
    expect(h.slept).toEqual([60_000]);
  });

  it("waits out a sign-in 429 that is not the envelope: a string error and the header only", async () => {
    // handlers/auth/errors.go: a new wallet over its per-network limit.
    const h = harness([
      respond(
        429,
        { error: "too many new wallets", code: "SIGN_IN_RATE_LIMITED", hint: "later" },
        { "retry-after": "91" },
      ),
      ok(SESSION_BODY),
    ]);
    await h.reader.session(GATEWAY, KEY, "example-ns");
    expect(h.slept).toEqual([91_000]);
  });
});

describe("what an error may carry", () => {
  it("never the credential or the session, even when the gateway echoes the request", async () => {
    // MUTATION: the body used as it came — an echoing gateway puts the key in the log.
    const echo = (v: string) =>
      respond(400, { ok: false, error: { code: "VALIDATION_FAILED", message: `bad bearer ${v}` } });
    const viaKey = harness([echo(KEY)]);
    const e1 = await viaKey.reader.session(GATEWAY, KEY, "example-ns").catch((e: Error) => e);
    expect((e1 as Error).message).toContain("bad bearer [redacted]");
    expect((e1 as Error).message).not.toContain(KEY);

    const viaToken = harness([respond(500, `upstream says Bearer ${TOKEN} was refused`)]);
    const e2 = await viaToken.reader.read(URL_FUNCTIONS, TOKEN).catch((e: Error) => e);
    expect((e2 as Error).message).toContain("[redacted]");
    expect((e2 as Error).message).not.toContain(TOKEN);
  });

  it("not a secret cut by the 200-character slice", async () => {
    const long = `${"x".repeat(190)}${TOKEN}`;
    const h = harness([respond(500, long)]);
    const err = await h.reader.read(URL_FUNCTIONS, TOKEN).catch((e: Error) => e);
    expect((err as Error).message).not.toContain(TOKEN.slice(0, 5));
  });

  it("not the transport's own message either, and it says where and why", async () => {
    const cause = Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" });
    const failure = new Error(`fetch failed for Bearer ${TOKEN}`, { cause });
    const h = harness([failure]);
    const err = (await h.reader.read(URL_FUNCTIONS, TOKEN).catch((e: Error) => e)) as Error;
    expect(err.message).toBe(
      "GET devnet.orama.test/v1/functions?all=true: fetch failed for Bearer [redacted] (ENOTFOUND)",
    );
    const bare = harness([new Error("socket hang up")]);
    await expect(bare.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "socket hang up (no code)",
    );
  });
});

describe("calls other than a GET", () => {
  it("sends a payload as JSON, and an empty answer is null", async () => {
    const h = harness([respond(200, "")]);
    await expect(h.reader.call("PUT", URL_FUNCTIONS, TOKEN, { a: 1 })).resolves.toBeNull();
    expect(h.calls[0]).toMatchObject({
      method: "PUT",
      body: '{"a":1}',
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    });
  });
});

describe("the run's budgets", () => {
  it("spends one 429 budget across all requests of a reader, then fails naming the route", async () => {
    // MUTATION: the budget removed — each request gets its own five waits.
    const h = harness([limited(60), limited(60), ok({}), limited(60), ok({}), limited(1)]);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBe(lib.RATE_BUDGET_MS);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      /GET devnet.orama.test\/v1\/functions\?all=true: rate limited \(HTTP 429\) beyond the 180 s/,
    );
  });

  it("spends the budget its run names: a deploy's, not the guard's", async () => {
    // MUTATION: the budget a global — a full deploy (~630 requests) stopped at
    // the guard's 180 s, or the guard held for the deploy's.
    expect(lib.DEPLOY_RATE_BUDGET_MS).toBe(3 * lib.RATE_BUDGET_MS);
    const minute = () => limited(60);
    const waits = lib.DEPLOY_RATE_BUDGET_MS / 60_000;
    const answers = Array.from({ length: waits }, (_, i) =>
      (i + 1) % 3 === 0 ? [minute(), ok({})] : [minute()],
    ).flat();
    const h = harness([...answers, ok({}), limited(1)], lib.DEPLOY_RATE_BUDGET_MS);
    for (let i = 0; i < waits / 3; i++) await h.reader.read(URL_FUNCTIONS, TOKEN);
    expect(h.slept.reduce((a, b) => a + b, 0)).toBe(lib.DEPLOY_RATE_BUDGET_MS);
    await h.reader.read(URL_FUNCTIONS, TOKEN);
    await expect(h.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(/beyond the 540 s/);
    expect(() => lib.gatewayReader({ ...WORLD_STUB, rateBudgetMs: 0 })).toThrow(/rateBudgetMs/);
  });

  it("answers at exactly 120 s of waiting, and gives up on the next sighting", async () => {
    // The 25th request is made at 120 s: a gateway ready then is read; one still
    // starting is not waited for any longer.
    const ready = harness([...Array.from({ length: 24 }, () => gate("starting")), ok({ up: 1 })]);
    await expect(ready.reader.read(URL_FUNCTIONS, TOKEN)).resolves.toEqual({ up: 1 });
    const late = harness(Array.from({ length: 25 }, () => gate("starting")));
    await expect(late.reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "the gateway did not become ready in 120 s",
    );
    expect(late.slept.reduce((a, b) => a + b, 0)).toBe(120_000);
  });
});

describe("what a read or a call is refused before it is sent", () => {
  it("any request to a gateway that is not https, not only the key exchange", async () => {
    // MUTATION: https checked in the session only — a read, with the session
    // as its bearer, goes out in the clear.
    const h = harness([ok({})]);
    await expect(h.reader.read("http://devnet.orama.test/v1/functions", TOKEN)).rejects.toThrow(
      /is not https/,
    );
    await expect(
      h.reader.call("PUT", "http://devnet.orama.test/v1/webrtc/config", TOKEN, {}),
    ).rejects.toThrow(/is not https/);
    expect(h.calls).toEqual([]);
  });

  it("an empty or another credential, by name, whoever called", async () => {
    // MUTATION: the credential unchecked — a wallet session, a runtime key or
    // nothing is sent to the exchange.
    const h = harness([ok(SESSION_BODY)]);
    await expect(h.reader.session(GATEWAY, "", "example-ns")).rejects.toThrow(
      "ORAMA_TOKEN is empty: the admin key is not set",
    );
    for (const other of [
      FAKE_RUNTIME_KEY,
      "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.sig",
      `${KEY} trailing`,
    ]) {
      await expect(h.reader.session(GATEWAY, other, "example-ns")).rejects.toThrow(
        "ORAMA_TOKEN is not an admin key (orama_sk_…)",
      );
    }
    expect(h.calls).toEqual([]);
  });
});

describe("what an error says of the answer", () => {
  it("redacts the bearer and nothing else: a header value in the body stays", async () => {
    const h = harness([respond(400, { error: { message: "wanted application/json" } })]);
    await expect(h.reader.call("POST", URL_FUNCTIONS, TOKEN, {})).rejects.toThrow(
      "wanted application/json",
    );
  });

  it("cuts a message that is not a string to 200 characters, as it cuts the rest", async () => {
    const big = { ok: false, error: { message: { detail: "y".repeat(500) } } };
    const err = (await harness([respond(400, big)])
      .reader.read(URL_FUNCTIONS, TOKEN)
      .catch((e: Error) => e)) as Error;
    expect(err.message).toBe(
      `GET devnet.orama.test/v1/functions?all=true: HTTP 400: ${JSON.stringify(big.error.message).slice(0, 200)}`,
    );
    const long = (await harness([respond(400, { error: { message: "z".repeat(500) } })])
      .reader.read(URL_FUNCTIONS, TOKEN)
      .catch((e: Error) => e)) as Error;
    expect(long.message.endsWith("z".repeat(200))).toBe(true);
    expect(long.message).not.toContain("z".repeat(201));
  });

  it("a GET that is answered 200 with nothing is an error; a write may answer nothing", async () => {
    await expect(harness([respond(200, "")]).reader.read(URL_FUNCTIONS, TOKEN)).rejects.toThrow(
      "the answer is empty",
    );
    await expect(
      harness([respond(200, "")]).reader.call("GET", URL_FUNCTIONS, TOKEN),
    ).rejects.toThrow("the answer is empty");
  });
});

describe("a deploy upload", () => {
  const URL_DEPLOY = "https://devnet.orama.test/v1/functions";
  const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 42]);
  const FORM = {
    fields: [
      ["name", "call-sweep"],
      ["is_public", "false"],
      ["metadata", '{"invocable_by":["rpc-router"]}'],
    ] as [string, string][],
    file: { field: "wasm", name: "function.wasm", bytes: WASM },
  };
  /** The form a request carried, as [name, value] with the file as its name and bytes. */
  const entries = async (body: unknown) => {
    const parts: [string, FormDataEntryValue][] = [];
    (body as FormData).forEach((value, name) => parts.push([name, value]));
    const out: [string, string][] = [];
    for (const [name, value] of parts) {
      out.push([
        name,
        typeof value === "string"
          ? value
          : `${value.name}:${Buffer.from(await value.arrayBuffer()).toString("hex")}`,
      ]);
    }
    return out;
  };
  const SENT: [string, string][] = [
    ...FORM.fields,
    ["wasm", `function.wasm:${WASM.toString("hex")}`],
  ];

  it("posts the fields in order and the wasm as a file, with the bearer and no Content-Type of its own", async () => {
    // fetch writes the multipart Content-Type with its boundary; one set by hand
    // would carry no boundary and the gateway could not read the form.
    const h = harness([respond(201, { function: { name: "call-sweep" } })]);
    await expect(h.reader.upload(URL_DEPLOY, TOKEN, FORM)).resolves.toEqual({
      function: { name: "call-sweep" },
    });
    expect(h.calls[0]).toMatchObject({ method: "POST", redirect: "error" });
    expect(h.calls[0].headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    expect(await entries(h.calls[0].body)).toEqual(SENT);
  });

  it("has the deploy's deadline, longer than a read's", async () => {
    // MUTATION: the read deadline on a deploy — a deploy that pins a large WASM
    // to IPFS is aborted half-way and named a failure.
    expect(lib.UPLOAD_TIMEOUT_MS).toBe(120_000);
    const timeout = jest.spyOn(AbortSignal, "timeout");
    try {
      const h = harness([respond(201, {}), ok({})]);
      await h.reader.upload(URL_DEPLOY, TOKEN, FORM);
      await h.reader.read(URL_FUNCTIONS, TOKEN);
      expect(timeout.mock.calls.map(c => c[0])).toEqual([
        lib.UPLOAD_TIMEOUT_MS,
        lib.REQUEST_TIMEOUT_MS,
      ]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("is sent again, the same form, after a 429 and after a gateway that was starting", async () => {
    // Neither answer carried the deploy out, so resending it is not a second deploy.
    const h = harness([limited(1), gate("starting"), respond(201, {})]);
    await expect(h.reader.upload(URL_DEPLOY, TOKEN, FORM)).resolves.toEqual({});
    expect(h.slept).toEqual([1000, lib.READY_POLL_MS]);
    expect(h.calls).toHaveLength(3);
    for (const call of h.calls) expect(await entries(call.body)).toEqual(SENT);
    expect(h.said[0]).toMatch(
      /^\[gateway\] rate limited on POST devnet\.orama\.test\/v1\/functions/,
    );
  });

  it("is refused at once on any other answer, naming the route and never the session", async () => {
    const h = harness([respond(400, { error: `invocable_by names x (token ${TOKEN})` })]);
    const err = (await h.reader.upload(URL_DEPLOY, TOKEN, FORM).catch((e: Error) => e)) as Error;
    expect(err.message).toBe(
      "POST devnet.orama.test/v1/functions: HTTP 400: invocable_by names x (token [redacted])",
    );
    expect(h.calls).toHaveLength(1);
  });

  it("goes to an https gateway only", async () => {
    const h = harness([]);
    await expect(
      h.reader.upload("http://devnet.orama.test/v1/functions", TOKEN, FORM),
    ).rejects.toThrow("the gateway devnet.orama.test is not https");
    expect(h.calls).toHaveLength(0);
  });
});
