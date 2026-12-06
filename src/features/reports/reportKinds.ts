/**
 * What a report is about, and the reasons a suspension is made for: one list, the server's `oh.ReportKinds`
 * (serverless/oramahost/suspension.go), held equal by
 * tests/specs/account-suspension.test.ts.
 */
export const REPORT_KINDS = [
  "spam",
  "impersonation",
  "asks_for_words",
  "scam",
  "harassment",
  "illegal",
  "other",
] as const;

export type ReportKind = (typeof REPORT_KINDS)[number];

/** The words the report screen and the banner show for each kind. */
export const REPORT_KIND_LABELS: Readonly<Record<ReportKind, string>> = {
  spam: "Spam",
  impersonation: "Pretends to be AnChat or someone else",
  asks_for_words: "Asks for recovery words or a wallet",
  scam: "Scam",
  harassment: "Harassment",
  illegal: "Illegal content",
  other: "Something else",
};

/** The appeal address: the website's, the notices' and the banner's. */
export const APPEAL_ADDRESS = "abuse@anchat.io";
