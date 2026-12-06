/**
 * The operator's scripts: `pnpm suspend` and `pnpm reports` build
 * only what their functions take, and the reply to a reporter is the function's
 * own fixed words.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const suspend = require("../../scripts/suspend-lib.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reports = require("../../scripts/reports-lib.cjs");

const ID = "3d2e1f0a-4b5c-4d6e-8f70-819203a4b5c6";
const REPORT = "2c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e";

describe("pnpm suspend", () => {
  it("suspends by username or id, with a reason, days, a report and a note", () => {
    expect(
      suspend.suspendRequest({
        id: ID,
        username: "@Spammer_1",
        reason: "spam",
        days: "7",
        report: REPORT,
        note: "three reports",
      }),
    ).toEqual({
      action: "suspend",
      action_id: ID,
      username: "Spammer_1",
      reason: "spam",
      days: 7,
      report_id: REPORT,
      note: "three reports",
    });
    expect(suspend.suspendRequest({ id: ID, userId: "user-7", reason: "scam", note: "n" })).toEqual(
      {
        action: "suspend",
        action_id: ID,
        user_id: "user-7",
        reason: "scam",
        note: "n",
      },
    );
  });

  it("refuses what the function would", () => {
    expect(() =>
      suspend.suspendRequest({ id: ID, userId: "u", reason: "rude", note: "n" }),
    ).toThrow(/--reason/);
    expect(() =>
      suspend.suspendRequest({ id: ID, userId: "u", reason: "spam", note: " " }),
    ).toThrow(/--note/);
    expect(() =>
      suspend.suspendRequest({ id: ID, userId: "u", username: "x", reason: "spam", note: "n" }),
    ).toThrow(/one of them/);
    expect(() =>
      suspend.suspendRequest({ id: ID, userId: "u", reason: "spam", days: "0", note: "n" }),
    ).toThrow(/--days/);
    expect(() => suspend.liftRequest({ id: "nope", userId: "u", note: "n" })).toThrow(/--id/);
    expect(suspend.argumentProblems(["suspend", "--force"])).toContain("unknown flag --force");
  });

  it("the reasons are the server's kinds", () => {
    const go = readFileSync(join(__dirname, "../../serverless/oramahost/suspension.go"), "utf8");
    const kinds = /var ReportKinds = \[\]string\{([^}]*)\}/.exec(go)?.[1] ?? "";
    expect(suspend.REASONS).toEqual([...kinds.matchAll(/"([a-z_]+)"/g)].map(m => m[1]));
  });
});

describe("pnpm reports", () => {
  it("closes with the reply to the reporter, the function's own words", () => {
    const go = readFileSync(
      join(__dirname, "../../serverless/abuse-report-admin/function.go"),
      "utf8",
    );
    // MUTATION: the script's preview drifts from what the function sends.
    for (const text of Object.values(reports.REPLIES) as string[])
      expect(go).toContain(`"${text}"`);
    expect(
      reports.closeRequest({
        reportId: REPORT,
        outcome: "dismissed",
        note: "no evidence",
        notify: true,
        reply: "Thanks.",
        reporter: { userId: "carol", nonce: "ab".repeat(32) },
      }),
    ).toEqual({
      action: "close",
      report_id: REPORT,
      outcome: "dismissed",
      note: "no evidence",
      notify: true,
      reply_note: "Thanks.",
      reporter_user_id: "carol",
      reporter_nonce: "ab".repeat(32),
    });
    // MUTATION: a reply to an account typed by hand — no opened report proves it.
    expect(() =>
      reports.closeRequest({ reportId: REPORT, outcome: "dismissed", note: "n", notify: true }),
    ).toThrow(/opened report's reporter/);
    expect(reports.replyPreview("actioned", "")).toBe(
      "We reviewed your report and took action. Thank you.",
    );
    expect(() =>
      reports.closeRequest({ reportId: REPORT, outcome: "dismissed", note: "n", reply: "x" }),
    ).toThrow(/--notify/);
    expect(() =>
      reports.closeRequest({
        reportId: REPORT,
        outcome: "dismissed",
        note: "n",
        notify: true,
        reply: "x".repeat(301),
        reporter: { userId: "carol", nonce: "ab".repeat(32) },
      }),
    ).toThrow(/300/);
    expect(() => reports.closeRequest({ reportId: REPORT, outcome: "kept", note: "n" })).toThrow(
      /--outcome/,
    );
  });

  it("names reviewers by username", () => {
    expect(reports.reviewerRequest("add", "@mod_1")).toEqual({
      action: "reviewer-add",
      username: "mod_1",
    });
    expect(reports.reviewerRequest("remove", "mod_1")).toEqual({
      action: "reviewer-remove",
      username: "mod_1",
    });
    expect(() => reports.reviewerRequest("make", "mod_1")).toThrow();
  });
});
