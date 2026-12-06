/**
 * The local review page's pure half (scripts/reports-ui-lib.cjs):
 * the one-time token, the loopback Host and Origin (DNS rebinding), the routes,
 * and every action the page posts mapped to the admin call the scripts make,
 * through their own builders.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ui = require("../../scripts/reports-ui-lib.cjs");

const PORT = 51234;
const REPORT = "2c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e";
const newId = () => "3d2e1f0a-4b5c-4d6e-8f70-819203a4b5c6";

describe("who may use the review page", () => {
  const token = ui.newToken();
  const ok = { host: `127.0.0.1:${PORT}`, origin: undefined, token, expected: token, port: PORT };

  it("a request with the run's token, on the loopback, is served", () => {
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(ui.newToken()).not.toBe(token);
    expect(ui.requestProblem(ok)).toBeNull();
    expect(ui.requestProblem({ ...ok, origin: `http://127.0.0.1:${PORT}` })).toBeNull();
  });

  it("refuses another token, another Host, another Origin", () => {
    // MUTATION: any token — any local process or page reads decrypted reports.
    expect(ui.requestProblem({ ...ok, token: "0".repeat(64) })).toBe("token");
    expect(ui.requestProblem({ ...ok, token: undefined })).toBe("token");
    // MUTATION: the Host not checked — a rebinding page on evil.example:PORT reaches it.
    expect(ui.requestProblem({ ...ok, host: `evil.example:${PORT}` })).toBe("host");
    expect(ui.requestProblem({ ...ok, host: `127.0.0.1:${PORT + 1}` })).toBe("host");
    expect(ui.requestProblem({ ...ok, origin: "https://evil.example" })).toBe("origin");
    expect(ui.requestProblem({ ...ok, origin: "null" })).toBe("origin");
  });

  it("listens on the loopback alone, sends no CORS header, stops when idle", () => {
    const src = readFileSync(join(__dirname, "../../scripts/reports-ui.mjs"), "utf8");
    expect(src).toContain('server.listen(0, "127.0.0.1"');
    expect(src).not.toMatch(/Access-Control-Allow/i);
    expect(src).not.toMatch(/writeFileSync|createWriteStream|fs\/promises/);
    expect(ui.IDLE_MS).toBe(60 * 60 * 1000);
  });

  it("knows its routes and no others", () => {
    expect(ui.routeOf("GET", "/")).toBe("page");
    expect(ui.routeOf("POST", "/api/action")).toBe("action");
    expect(ui.routeOf("GET", "/api/action")).toBeNull();
    expect(ui.routeOf("GET", "/etc/passwd")).toBeNull();
  });
});

describe("what the page asks becomes the scripts' own calls", () => {
  it("a close, with or without the reply", () => {
    expect(
      ui.actionCall(
        // The page sends no reporter: it is the report this process opened.
        {
          kind: "dismiss",
          report_id: REPORT,
          note: "n",
          notify: true,
          reply: "Thanks",
          reporter_user_id: "mallory",
        },
        newId,
        { reporter_user_id: "carol", reporter_nonce: "ab".repeat(32) },
      ),
    ).toEqual({
      fn: "close",
      request: {
        action: "close",
        report_id: REPORT,
        outcome: "dismissed",
        note: "n",
        notify: true,
        reply_note: "Thanks",
        reporter_user_id: "carol",
        reporter_nonce: "ab".repeat(32),
      },
    });
    // A reply to a report this process never opened is refused.
    expect(() =>
      ui.actionCall({ kind: "dismiss", report_id: REPORT, note: "n", notify: true }, newId),
    ).toThrow(/opened report/);
    expect(
      ui.actionCall({ kind: "actioned", report_id: REPORT, note: "n" }, newId).request.notify,
    ).toBe(false);
  });

  it("a suspension and its lift, by account id, with the report it acts on", () => {
    expect(
      ui.actionCall(
        {
          kind: "suspend",
          user_id: "user-7",
          reason: "scam",
          days: "",
          report_id: REPORT,
          note: "n",
        },
        newId,
      ),
    ).toEqual({
      fn: "suspend",
      request: {
        action: "suspend",
        action_id: newId(),
        user_id: "user-7",
        reason: "scam",
        report_id: REPORT,
        note: "n",
      },
    });
    expect(
      ui.actionCall({ kind: "lift", user_id: "user-7", note: "appeal" }, newId).request.action,
    ).toBe("lift");
    expect(ui.presetReason("asks_for_words")).toBe("asks_for_words");
  });

  it("a takedown of a public group", () => {
    expect(ui.actionCall({ kind: "takedown", conversation_id: "conv-9" }, newId)).toEqual({
      fn: "takedown",
      request: {
        action: "takedown",
        takedown_id: newId(),
        conversation_id: "conv-9",
        reason: "terms",
      },
    });
  });

  it("nothing else, and nothing unchecked", () => {
    expect(() => ui.actionCall({ kind: "delete-user", user_id: "u" }, newId)).toThrow();
    expect(() =>
      ui.actionCall({ kind: "suspend", user_id: "u", reason: "rude", note: "n" }, newId),
    ).toThrow(/--reason/);
  });

  it("a notice to everyone is confirmed apart from its audience; the notices' own checks hold", () => {
    const n = { to: "everyone", title: "Maintenance", body: "Tonight.", days: "3" };
    expect(() => ui.noticePublishRequest(n, newId(), 1)).toThrow(/typing everyone/);
    expect(ui.noticePublishRequest({ ...n, confirm: "everyone" }, newId(), 1).audience).toEqual({
      kind: "everyone",
    });
    expect(ui.noticePublishRequest({ ...n, to: "user:carol" }, newId(), 1).audience).toEqual({
      kind: "user",
      username: "carol",
    });
    expect(() => ui.noticePublishRequest({ ...n, to: "tier:GOLD" }, newId(), 1)).toThrow();
    expect(() =>
      ui.noticePublishRequest({ ...n, to: "trial", open: "https://x" }, newId(), 1),
    ).toThrow(/never a link/);
  });
});
