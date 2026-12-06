/**
 * reports-ui-lib — the judgement behind the local review page
 * (scripts/reports-ui.mjs, `pnpm reports ui`). Pure, held by
 * tests/specs/reports-ui.test.ts.
 *
 * The page runs on this machine only, holds decrypted reports in this process
 * only, and acts through the same admin functions as the scripts. What keeps
 * anything else out:
 *   - it listens on 127.0.0.1 alone, on a port the system draws;
 *   - every request carries a random one-time token (32 bytes) the run printed:
 *     the page's own load in the URL, every call in a header; compared in
 *     constant time;
 *   - the Host must be the loopback address with this port (a DNS-rebinding
 *     page names its own host), and an Origin, when sent, must be exactly the
 *     page's own; no CORS header is ever sent.
 * The requests it sends are built HERE from what the page posts, by the same
 * builders the scripts use (suspend-lib, reports-lib, group-takedown-lib,
 * system-notice-lib): nothing the page sends reaches a function unchecked.
 */
const { randomBytes, timingSafeEqual } = require("node:crypto");
const suspendLib = require("./suspend-lib.cjs");
const reportsLib = require("./reports-lib.cjs");
const takedownLib = require("./group-takedown-lib.cjs");
const noticeLib = require("./system-notice-lib.cjs");

/** The page stops after this long without a request. */
const IDLE_MS = 60 * 60 * 1000;
/** The header every call carries its token in. */
const TOKEN_HEADER = "x-review-token";
/** The largest body a call may post (a notice's text and a note fit many times). */
const BODY_MAX = 16 * 1024;

function newToken() {
  return randomBytes(32).toString("hex");
}

/** The token sent is the run's, compared in constant time; anything else is not. */
function tokenMatches(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || expected.length !== 64)
    return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The Host header names this page on the loopback, and nothing else (DNS rebinding). */
function hostAllowed(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

/** An Origin, when one is sent, is the page's own. */
function originAllowed(origin, port) {
  if (origin === undefined) return true;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** Whether a request may be served at all, and why not. */
function requestProblem({ host, origin, token, expected, port }) {
  if (!hostAllowed(host, port)) return "host";
  if (!originAllowed(origin, port)) return "origin";
  if (!tokenMatches(token, expected)) return "token";
  return null;
}

const ROUTES = {
  "GET /": "page",
  "GET /api/reports": "reports",
  "GET /api/report": "report",
  "POST /api/action": "action",
  "GET /api/notices": "notices",
  "POST /api/notices/count": "notice-count",
  "POST /api/notices/publish": "notice-publish",
  "POST /api/notices/withdraw": "notice-withdraw",
};

function routeOf(method, pathname) {
  return ROUTES[`${method} ${pathname}`] ?? null;
}

/** A kind's preset reason: the report kinds and the suspension reasons are one list. */
function presetReason(kind) {
  return suspendLib.REASONS.includes(kind) ? kind : "other";
}

/**
 * An action the page posts, as the admin call it is:
 *   dismiss / actioned  {report_id, note, notify?, reply?}        → abuse-report-admin close
 *   suspend             {user_id, reason, days?, report_id?, note} → account-suspend-admin suspend
 *   lift                {user_id, note}                            → account-suspend-admin lift
 *   takedown            {conversation_id, reason?}                 → group-takedown-admin takedown
 * `newId` draws the action's id (crypto.randomUUID); `openedReport` is the
 * report this process opened (its header), from which a reply's reporter is read.
 */
function actionCall(body, newId, openedReport) {
  if (typeof body !== "object" || body === null) throw new Error("an action is an object");
  switch (body.kind) {
    case "dismiss":
    case "actioned":
      return {
        fn: "close",
        request: reportsLib.closeRequest({
          reportId: body.report_id,
          outcome: body.kind === "dismiss" ? "dismissed" : "actioned",
          note: body.note,
          notify: body.notify === true,
          reply: body.reply,
          // The reporter comes from the report this process opened, never from the page.
          reporter: openedReport
            ? { userId: openedReport.reporter_user_id, nonce: openedReport.reporter_nonce }
            : undefined,
        }),
      };
    case "suspend":
      return {
        fn: "suspend",
        request: suspendLib.suspendRequest({
          id: newId(),
          userId: body.user_id,
          reason: body.reason,
          days:
            body.days === undefined || body.days === "" || body.days === null
              ? undefined
              : String(body.days),
          report: body.report_id || undefined,
          note: body.note,
        }),
      };
    case "lift":
      return {
        fn: "suspend",
        request: suspendLib.liftRequest({ id: newId(), userId: body.user_id, note: body.note }),
      };
    case "takedown":
      return {
        fn: "takedown",
        request: takedownLib.takedownRequest({
          id: newId(),
          conversationId: body.conversation_id,
          reason: body.reason,
        }),
      };
    default:
      throw new Error("the action is dismiss, actioned, suspend, lift or takedown");
  }
}

/**
 * A notice the page publishes, by system-notice-lib's own builder. `everyone`
 * needs the page's explicit confirmation (`confirm: "everyone"`), typed apart
 * from the choice of the audience.
 */
function noticePublishRequest(body, id, nowMs) {
  if (typeof body !== "object" || body === null) throw new Error("a notice is an object");
  if (body.to === "everyone" && body.confirm !== "everyone") {
    throw new Error("a notice to everyone is confirmed by typing everyone");
  }
  return noticeLib.publishRequest({
    id,
    to: body.to,
    title: body.title,
    body: body.body,
    open: body.open || undefined,
    days: body.days === undefined || body.days === "" ? undefined : String(body.days),
    nowMs,
  });
}

module.exports = {
  IDLE_MS,
  TOKEN_HEADER,
  BODY_MAX,
  newToken,
  tokenMatches,
  hostAllowed,
  originAllowed,
  requestProblem,
  routeOf,
  presetReason,
  actionCall,
  noticePublishRequest,
};
