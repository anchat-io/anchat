/**
 * A report in the outbox: op `report.create`, one row.
 *
 * The phone seals the report (reportSeal.ts) to a file of exactly 2 MiB in the
 * account's `outgoing/` directory, named by the report id, and queues ONE row.
 * When the outbox sends it, it first uploads that file as a STORED FILE (the
 * attachments' resumable upload: the session is kept in the row's payload before
 * the first part), then calls `report.create` naming the file id — the socket's
 * frame (256 KiB) could not carry 2 MiB. Once the server answers, the row is
 * stripped to its report id and the sealed file deleted: nothing of the report is
 * kept on the phone (`settledReportPayload`).
 *
 * Unordered (outboxOrder.ts UNORDERED): one report, no state.
 */
import type { StoredFileSession } from "@/data/attachments/storedFileUpload";

export const REPORT_CREATE_OP = "report.create";

/** The row's payload: what is sent, and the upload's own bookkeeping (never sent). */
export interface ReportJobPayload {
  report_id: string;
  target_kind: "user" | "group";
  /** A public group's id; absent for a report about a person (who is inside the seal). */
  conversation_id?: string;
  /** The nonce of the reporter's commitment (reportSeal.ts): sent, then stripped once answered. */
  reporter_nonce: string;
  /** The stored file's id, once the upload completed. */
  file_id?: string;
  /** The upload's session, kept before its first part (a retry resumes it). */
  upload?: StoredFileSession;
}

/** The sealed report's file id in `outgoing/` (outgoingFilePathFor). */
export function reportFileIdOf(reportId: string): string {
  return `report-${reportId}`;
}

export function reportJobOf(payload: string): ReportJobPayload {
  const p = JSON.parse(payload) as Partial<ReportJobPayload>;
  if (typeof p.report_id !== "string" || (p.target_kind !== "user" && p.target_kind !== "group")) {
    throw new Error("report.create: a payload without its report id or target kind");
  }
  if (typeof p.reporter_nonce !== "string" || !/^[0-9a-f]{64}$/.test(p.reporter_nonce)) {
    throw new Error("report.create: a payload without its reporter nonce");
  }
  if ((p.target_kind === "group") !== (typeof p.conversation_id === "string")) {
    throw new Error("report.create: a group report names its group, a user report none");
  }
  return p as ReportJobPayload;
}

/** What `report.create` is sent: the ids, never the session. */
export function reportWireOf(p: ReportJobPayload, fileId: string): Record<string, unknown> {
  return {
    report_id: p.report_id,
    target_kind: p.target_kind,
    ...(p.conversation_id ? { conversation_id: p.conversation_id } : {}),
    file_id: fileId,
    reporter_nonce: p.reporter_nonce,
  };
}

/** The row once the server answered: its report id, nothing more (the nonce goes with the rest). */
export function settledReportPayload(p: ReportJobPayload): Record<string, unknown> {
  return { report_id: p.report_id, target_kind: p.target_kind };
}
