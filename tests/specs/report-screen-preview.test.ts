/**
 * The report screen's preview is exactly what is sealed: the
 * operator, opening the sealed report, reads the lines the reporter was shown,
 * for a person and for a public group, with and without screenshots.
 */
import { reportKeyFor, sealReport, type ReportContent } from "@/features/reports/reportSeal";
import { previewOfOpened, reportPreviewOf } from "@/features/reports/reportPreview";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require("../../scripts/report-seal-lib.cjs");

const operator = lib.reportKeyOf(lib.parseSeedHex("33".repeat(32)));
const key = reportKeyFor("devnet/other-ns", { "devnet/other-ns": lib.pinOf(operator) });

const base: Omit<ReportContent, "target" | "screenshots"> = {
  report_id: "4a1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e",
  reporter_user_id: "carol",
  reporter_nonce: "cd".repeat(32),
  kind: "asks_for_words",
  description: "Says he is AnChat support and asks for my 12 words. ünïcödé ✓",
  made_at: 1764000000000,
};

const cases: ReportContent[] = [
  {
    ...base,
    target: { kind: "user", user_id: "user-7", name: "AnChat Support" },
    screenshots: [],
  },
  {
    ...base,
    target: { kind: "user", user_id: "user-8", name: "Someone" },
    screenshots: [Uint8Array.of(0xff, 0xd8, 1, 2)],
  },
  {
    ...base,
    target: { kind: "group", conversation_id: "conv-9", name: "Free SOL", slug: "free-sol" },
    screenshots: [Uint8Array.of(0xff, 0xd8, 3), Uint8Array.of(0xff, 0xd8, 4, 5)],
  },
];

describe("what the reporter is shown is what AnChat opens", () => {
  it.each(cases.map(c => [c.target.kind, c] as const))("a %s report", (_kind, content) => {
    const shown = reportPreviewOf(content);
    const opened = lib.openReport(
      sealReport(content, key),
      {
        report_id: content.report_id,
        target_kind: content.target.kind,
        reporter_commit: lib.reporterCommit("cd".repeat(32), "carol"),
        target_conversation_id:
          content.target.kind === "group" ? content.target.conversation_id : null,
      },
      operator,
    );
    // MUTATION: the preview drawn from the form's own state — a description trimmed for the
    // seal but not for the preview, or a screenshot the preview shows and the seal leaves out.
    expect(previewOfOpened(opened.header)).toEqual(shown);
    expect(opened.screenshots.map((s: Uint8Array) => Array.from(s))).toEqual(
      content.screenshots.map(s => Array.from(s)),
    );
  });
});
