/**
 * What the report screen shows the reporter before it is sent: EXACTLY what is sealed, read from the one `ReportContent` the seal
 * is made from (`sealReport`), never from the form's own state. The screen draws
 * these lines and these images; tests/specs/report-screen-preview.test.ts holds
 * that the operator, opening the sealed report, reads the same.
 */
import { REPORT_KIND_LABELS } from "./reportKinds";
import type { ReportContent } from "./reportSeal";

export interface ReportPreview {
  kind: string;
  description: string;
  /** Whom or what the report is about, as the seal names it. */
  target: string;
  /** How many screenshots, and each one's byte length. */
  screenshots: number[];
}

export function targetLineOf(target: ReportContent["target"]): string {
  // The person by the name the reporter sees, never their internal account code: the code still travels in the sealed report for the operator, not on this line.
  if (target.kind === "user") return target.name;
  const name = target.name ?? "a public group";
  return target.slug ? `${name} (/g/${target.slug})` : name;
}

export function reportPreviewOf(c: ReportContent): ReportPreview {
  return {
    kind: REPORT_KIND_LABELS[c.kind],
    description: c.description,
    target: targetLineOf(c.target),
    screenshots: c.screenshots.map(s => s.length),
  };
}

/** The same lines, from what the operator's script opened (its header). */
export function previewOfOpened(header: {
  kind: keyof typeof REPORT_KIND_LABELS;
  description: string;
  target: ReportContent["target"];
  screenshots: number[];
}): ReportPreview {
  return {
    kind: REPORT_KIND_LABELS[header.kind],
    description: header.description,
    target: targetLineOf(header.target),
    screenshots: header.screenshots,
  };
}
