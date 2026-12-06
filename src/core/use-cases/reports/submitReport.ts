/**
 * Make a report: about a USER or a PUBLIC GROUP, never a
 * message.
 *
 * Sealed here, on the phone, before anything is written: the kind, the
 * description, the screenshots (metadata already stripped) and the target,
 * to the namespace's pinned report key (reportSeal.ts). No key pinned is
 * `REPORT_KEY_NOT_PINNED` and nothing is written; a report that does not fit is
 * `ScreenshotsTooLargeError` ("Screenshots too large") and nothing is written.
 * Then the sealed file is written to `outgoing/`, and ONE transaction queues the
 * report (`report.create`, reportJob.ts) — and, with "Also block", the block in
 * the same transaction (`alsoBlock`, the caller's own block use case's writes).
 * A file whose transaction failed is deleted.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  reportKeyFor,
  sealReport,
  DESCRIPTION_MAX,
  DESCRIPTION_MIN,
  SCREENSHOTS_MAX,
  type ReportTarget,
} from "@/features/reports/reportSeal";
import { REPORT_KINDS, type ReportKind } from "@/features/reports/reportKinds";
import { REPORT_CREATE_OP, reportFileIdOf, type ReportJobPayload } from "./reportJob";

export interface SubmitReportInput {
  reportId: string;
  reporterUserId: string;
  /** The network-qualified namespace (`ENV.NAMESPACE_ID`, `<network>/<namespace>`) its pins are read by. */
  namespace: string;
  kind: ReportKind;
  description: string;
  target: ReportTarget;
  screenshots: readonly Uint8Array[];
}

export interface SubmitReportDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  outbox: Pick<OutboxRepository, "enqueue">;
  /** Write the sealed report to the account's `outgoing/` file of this id. */
  writeSealed(accountId: string, fileId: string, sealed: Uint8Array): Promise<void>;
  /** Delete it (the transaction failed). */
  discardSealed(accountId: string, fileId: string): Promise<void>;
  now(): number;
  /** 32 random bytes as 64 lower-case hex: the reporter commitment's nonce. */
  newNonce(): string;
  /** "Also block": the block's own writes, in the report's transaction. */
  alsoBlock?: (tx: Tx) => Promise<void>;
}

export class ReportInputError extends Error {
  constructor(readonly reason: "kind" | "description" | "screenshots") {
    super(`report: ${reason}`);
    this.name = "ReportInputError";
  }
}

/** The description as it is sealed: trimmed; 10-1000 characters. */
export function reportDescriptionOf(text: string): string {
  const d = text.trim();
  const n = [...d].length;
  if (n < DESCRIPTION_MIN || n > DESCRIPTION_MAX) throw new ReportInputError("description");
  return d;
}

export async function submitReport(
  input: SubmitReportInput,
  deps: SubmitReportDeps,
): Promise<void> {
  if (!(REPORT_KINDS as readonly string[]).includes(input.kind)) throw new ReportInputError("kind");
  if (input.screenshots.length > SCREENSHOTS_MAX) throw new ReportInputError("screenshots");
  const description = reportDescriptionOf(input.description);
  const key = reportKeyFor(input.namespace);
  const reporterNonce = deps.newNonce();
  const sealed = sealReport(
    {
      report_id: input.reportId,
      reporter_user_id: input.reporterUserId,
      reporter_nonce: reporterNonce,
      kind: input.kind,
      description,
      made_at: deps.now(),
      target: input.target,
      screenshots: input.screenshots,
    },
    key,
  );
  const fileId = reportFileIdOf(input.reportId);
  await deps.writeSealed(input.reporterUserId, fileId, sealed);
  const payload: ReportJobPayload = {
    report_id: input.reportId,
    target_kind: input.target.kind,
    reporter_nonce: reporterNonce,
    ...(input.target.kind === "group" ? { conversation_id: input.target.conversation_id } : {}),
  };
  try {
    await deps.db.runInTransaction(async tx => {
      await deps.outbox.enqueue(tx, {
        op: REPORT_CREATE_OP,
        idempotency_key: input.reportId,
        payload: payload as unknown as Record<string, unknown>,
      });
      if (deps.alsoBlock) await deps.alsoBlock(tx);
    });
  } catch (err) {
    await deps.discardSealed(input.reporterUserId, fileId);
    throw err;
  }
}
