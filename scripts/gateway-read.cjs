/**
 * gateway-read — the one way a script calls a gateway's HTTP routes: the deploy
 * guard's reads and the deploy's uploads.
 *
 * Both used to run the Orama CLI several times per function, and every CLI
 * process traded the admin key for a session: the gateway allows a handful of
 * those a minute, so a full run spent its time waiting out "too many
 * authentication attempts". A run now trades the key once and calls the routes
 * with that session. What is left is how to meet a gateway that says "not now",
 * decided here, once, for every request:
 *
 *   - 429 is the gateway saying when to come back. The wait is its
 *     `Retry-After` header, else the envelope's `error.retry_after` (seconds),
 *     else 2 s, 4 s, 8 s … capped at 30 s. At most RATE_WAITS waits per
 *     request, each said on stderr; past them, or past a hint longer than
 *     HINT_CAP_MS, the read fails naming its route.
 *   - 503 `gateway is starting` (core/pkg/gateway readiness.go readinessGate)
 *     is a gateway that is up and not yet serving: retried every READY_POLL_MS,
 *     for READY_BUDGET_MS in total for the whole run. `blocked` is a schema the
 *     binary cannot serve with: retrying cannot fix it, so it fails at once. A 503
 *     of any other shape is an error at once.
 *   - everything else that is not a 2xx is an error at once, a 401 included:
 *     renewing a session is the caller's decision, taken before it lapses
 *     (deploy-run.cjs), never a reaction to a refusal.
 *   - the waits for 429 across ALL requests of a reader are bounded too, as the
 *     readiness wait is: a gateway that keeps saying "not now" does not hold a
 *     run for 5 waits times every route. The bound is the run's, by its kind
 *     (`rateBudgetMs`, an option of gatewayReader): RATE_BUDGET_MS unless the
 *     caller names another, DEPLOY_RATE_BUDGET_MS for a deploy.
 *   - no error carries the credential or the session: the Authorization header
 *     of a request is redacted from everything the gateway said back (an echoing
 *     body) and from the transport's own message.
 *   - a redirect is an error (it would carry the bearer to another host) and a
 *     request has a deadline.
 *
 * The clock, the sleep, fetch and the voice are injected so the rules are
 * tested without waiting (tests/specs/gateway-read.test.ts). One instance per
 * run (gateway-session.mjs), because the budgets are the run's.
 */

const { ADMIN_KEY } = require("./deploy-guard-lib.cjs");

/** Waits for a 429, per request. */
const RATE_WAITS = 5;
/** Without a hint a 429 waits this long first, then doubles. */
const BACKOFF_FIRST_MS = 2_000;
const BACKOFF_CAP_MS = 30_000;
/** A hint longer than this is not waited for (the gateway's own is 60 s). */
const HINT_CAP_MS = 120_000;
/** Every 429 wait of a reader together, for the whole run: the default, sized
 *  for the guard's run (one read of every row, one trigger read per listed
 *  function, the secrets, the keys: ~210 requests). */
const RATE_BUDGET_MS = 180_000;
/** The same bound for a full deploy (deploy-all-functions.mjs): ~210 functions
 *  × 3 requests each (the upload, its trigger read, the read back after a
 *  restore), so three times the requests of the guard's run, and three times
 *  its budget. Past it the run stops naming the route; the re-run sends only
 *  what is not yet deployed. */
const DEPLOY_RATE_BUDGET_MS = 3 * RATE_BUDGET_MS;
/** A gateway that is starting is asked again this often, for this long in all. */
const READY_POLL_MS = 5_000;
const READY_BUDGET_MS = 120_000;
/** One request, body included. */
const REQUEST_TIMEOUT_MS = 30_000;
/** One deploy: the gateway pins the WASM to IPFS before it answers, which takes
 *  longer than any read; the read deadline above is for reads. */
const UPLOAD_TIMEOUT_MS = 120_000;
const REDACTED = "[redacted]";

/** `host/path?query` of a URL: where a read went, never a credential. */
function routeOf(url) {
  const u = new URL(url);
  return `${u.host}${u.pathname}${u.search}`;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The milliseconds a 429 asks for: `Retry-After` first, then the envelope's
 *  `error.retry_after`; null when it names none. Both are seconds, floats allowed. */
function hintMs(header, answer) {
  const fromHeader = header ? Number(header) : NaN;
  if (Number.isFinite(fromHeader) && fromHeader > 0) return Math.ceil(fromHeader * 1000);
  const fromBody = answer?.error?.retry_after;
  if (typeof fromBody === "number" && Number.isFinite(fromBody) && fromBody > 0) {
    return Math.ceil(fromBody * 1000);
  }
  return null;
}

/** `gateway is <state>` as the readiness gate words it, with what it reports. */
function gateOf(answer) {
  const m = typeof answer?.error === "string" ? /^gateway is (\S+)$/.exec(answer.error) : null;
  return m ? { state: m[1], reason: answer.reason, since: answer.since } : null;
}

/** What the gateway said went wrong (already redacted). */
function reasonOf(answer, text) {
  const why = answer?.error?.message ?? answer?.error ?? text;
  return (typeof why === "string" ? why : JSON.stringify(why)).slice(0, 200);
}

/** A function that replaces the credential the request carried (its bearer,
 *  and nothing else: a header such as Content-Type is no secret) by [redacted]. */
function redactor(headers) {
  const secret = String(headers.Authorization ?? "").replace(/^Bearer /, "");
  return text => (secret === "" ? text : text.split(secret).join(REDACTED));
}

async function waitForReady(run, route, gate) {
  run.readyDeadline ??= run.now() + READY_BUDGET_MS;
  if (run.now() >= run.readyDeadline) {
    throw new Error(
      `the gateway did not become ready in ${READY_BUDGET_MS / 1000} s (${route}: it is still ${gate.state})`,
    );
  }
  if (run.readySaidAt === null || run.now() - run.readySaidAt >= READY_POLL_MS) {
    run.readySaidAt = run.now();
    const since = gate.since ? `, since ${gate.since}` : "";
    run.say(
      `[gateway] the gateway is ${gate.state} — waiting (${gate.reason ?? "no reason given"}${since}; ${route})`,
    );
  }
  await run.sleep(READY_POLL_MS);
}

/** The wait a 429 is met with, or the error that ends the read. */
function rateWait(run, req, f) {
  if (req.waits >= RATE_WAITS) {
    throw new Error(`${f.route}: still rate limited (HTTP 429) after ${RATE_WAITS} waits`);
  }
  req.waits += 1;
  const hint = hintMs(f.retryAfter, f.answer);
  const wait = hint ?? Math.min(BACKOFF_FIRST_MS * 2 ** (req.waits - 1), BACKOFF_CAP_MS);
  if (wait > HINT_CAP_MS) {
    throw new Error(
      `${f.route}: rate limited (HTTP 429), the gateway asks for ${wait / 1000} s — more than ${HINT_CAP_MS / 1000} s`,
    );
  }
  if (run.rateSpentMs + wait > run.rateBudgetMs) {
    throw new Error(
      `${f.route}: rate limited (HTTP 429) beyond the ${run.rateBudgetMs / 1000} s this run spends waiting for it`,
    );
  }
  run.rateSpentMs += wait;
  run.say(
    `[gateway] rate limited on ${f.route}: waiting ${wait / 1000} s (wait ${req.waits}/${RATE_WAITS})`,
  );
  return wait;
}

/** Waits when the refusal is one to wait out; throws when it is not. */
async function meet(run, req, f) {
  if (f.status === 429) return run.sleep(rateWait(run, req, f));
  const gate = f.status === 503 ? gateOf(f.answer) : null;
  if (gate?.state === "starting") return waitForReady(run, f.route, gate);
  if (gate) {
    throw new Error(
      `${f.route}: the gateway is ${gate.state} (${gate.reason ?? "no reason given"}) — waiting cannot fix that`,
    );
  }
  throw new Error(`${f.route}: HTTP ${f.status}: ${reasonOf(f.answer, f.text)}`);
}

/** One request and its whole body; a transport failure says where and why. */
async function fetched(run, route, url, init, timeoutMs) {
  try {
    const res = await run.fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { res, text: await res.text() };
  } catch (err) {
    throw new Error(`${route}: ${err.message} (${err.cause?.code ?? "no code"})`);
  }
}

/** The text of a 2xx answer. A request met by a 429 or a 503 `starting` is sent
 *  again: the limiter and the readiness gate answer before any handler runs, so
 *  neither carried it out, and a deploy resent after one is not a second deploy. */
async function send(run, method, url, headers, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const route = `${method} ${routeOf(url)}`;
  const redact = redactor(headers);
  const req = { waits: 0 };
  try {
    for (;;) {
      const { res, text } = await fetched(run, route, url, { method, headers, body }, timeoutMs);
      if (res.ok) return text;
      const clean = redact(text);
      const retryAfter = res.headers.get("retry-after");
      await meet(run, req, {
        route,
        status: res.status,
        retryAfter,
        text: clean,
        answer: parseJson(clean),
      });
    }
  } catch (err) {
    throw new Error(redact(err.message));
  }
}

/** The parsed JSON answer. Text that is not JSON is an error; an empty 200 is
 *  null for a write (it may have nothing to say) and an error for a GET (a read
 *  that answers nothing has read nothing). */
async function answerOf(run, method, url, headers, body, timeoutMs) {
  requireHttps(url);
  const text = await send(run, method, url, headers, body, timeoutMs);
  if (text.trim() === "") {
    if (method === "GET") throw new Error(`${method} ${routeOf(url)}: the answer is empty`);
    return null;
  }
  const answer = parseJson(text);
  if (answer === null) throw new Error(`${method} ${routeOf(url)}: the answer is not JSON`);
  return answer;
}

/** An https URL, or the reason it is not: a key and a session go to no other. */
function requireHttps(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error("the gateway URL is not a URL");
  }
  if (u.protocol !== "https:") throw new Error(`the gateway ${u.host} is not https`);
}

/** The admin key traded for a session at `gateway`, once; the session must be
 *  for `namespace` (the answer names it) or it is not used. */
async function sessionOf(run, gateway, credential, namespace) {
  if (credential === "") throw new Error("ORAMA_TOKEN is empty: the admin key is not set");
  if (!ADMIN_KEY.test(credential)) throw new Error("ORAMA_TOKEN is not an admin key (orama_sk_…)");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${credential}` };
  const answer = await answerOf(run, "POST", `${gateway}/v1/auth/token`, headers, "{}");
  if (typeof answer?.access_token !== "string" || answer.access_token === "") {
    throw new Error("the admin key was not exchanged for a session: the answer names no token");
  }
  if (answer.namespace !== namespace) {
    throw new Error(
      `the session is for ${answer.namespace === undefined ? "no namespace" : "another namespace"}, not ${namespace}`,
    );
  }
  return answer.access_token;
}

/** The world a reader acts in, unless the caller hands in its own (the specs). */
const WORLD = {
  fetchImpl: (...args) => globalThis.fetch(...args),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
  say: line => console.error(line),
};

/** A multipart form of `fields` ([name, value] pairs, in order) and one file
 *  part, as the Orama CLI writes a deploy (helpers.go uploadWASMFunction). fetch
 *  serializes a FormData afresh per request: a resend sends the same form. */
function formOf({ fields, file }) {
  const form = new FormData();
  for (const [name, value] of fields) form.append(name, value);
  form.append(file.field, new Blob([file.bytes]), file.name);
  return form;
}

/**
 * A reader of gateway routes, each the parsed JSON answer: `read(url, token)` a
 * GET, `call(method, url, token, payload)` any other, `upload(url, token,
 * { fields, file })` a multipart POST with the deploy's deadline (fetch sets its
 * Content-Type and boundary); `session(gateway, credential, namespace)`.
 * `rateBudgetMs` is the run's bound on its 429 waits (RATE_BUDGET_MS when
 * unnamed); the rest of `deps` replaces the world (the specs).
 */
function gatewayReader({ rateBudgetMs = RATE_BUDGET_MS, ...deps } = {}) {
  if (!Number.isInteger(rateBudgetMs) || rateBudgetMs <= 0) {
    throw new Error(`rateBudgetMs must be a positive number of milliseconds, got: ${rateBudgetMs}`);
  }
  // The reader's run-wide state beside its injected world.
  const run = {
    ...WORLD,
    ...deps,
    rateBudgetMs,
    readyDeadline: null,
    readySaidAt: null,
    rateSpentMs: 0,
  };
  const bearer = token => ({ Authorization: `Bearer ${token}` });
  const json = { "Content-Type": "application/json" };
  const call = (method, url, token, payload) =>
    payload === undefined
      ? answerOf(run, method, url, bearer(token))
      : answerOf(run, method, url, { ...bearer(token), ...json }, JSON.stringify(payload));
  const upload = (url, token, form) =>
    answerOf(run, "POST", url, bearer(token), formOf(form), UPLOAD_TIMEOUT_MS);
  return {
    read: (url, token) => call("GET", url, token),
    call,
    upload,
    session: (gateway, credential, namespace) => sessionOf(run, gateway, credential, namespace),
  };
}

module.exports = {
  RATE_WAITS,
  BACKOFF_FIRST_MS,
  BACKOFF_CAP_MS,
  HINT_CAP_MS,
  RATE_BUDGET_MS,
  DEPLOY_RATE_BUDGET_MS,
  READY_POLL_MS,
  READY_BUDGET_MS,
  REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  requireHttps,
  gatewayReader,
};
