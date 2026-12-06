import type { RpcClient } from "@/infrastructure/sync/types";

/**
 * Every row of one device's key mailbox in one conversation, page by page. Archive keys only: a private group's sender keys
 * travel as deposits and have no mailbox to page.
 *
 * `archivekey.fetch-shares` answers at most a page
 * of rows, in the order the mailbox was written, and `next_cursor` — the
 * position after the last one — while more may follow; `null` at the end. A
 * mailbox read whole in one answer could be made too large to arrive (a member
 * addressing envelope after envelope to this device), and then this device
 * never got the group's keys. The rows are gathered in order, because they are
 * messages of ordered pairwise streams and are opened in that order.
 *
 * A cursor that does not move is a server fault, said, never walked forever.
 */
export async function fetchKeyMailbox<Row>(
  rpc: Pick<RpcClient, "invoke">,
  op: "archivekey.fetch-shares",
  request: { conversation_id: string; device_id: string },
  field: "shares",
): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (;;) {
    const page = (await rpc.invoke(op, after === undefined ? request : { ...request, after })) as
      Record<string, unknown> | undefined;
    const pageRows = page?.[field];
    if (!Array.isArray(pageRows)) {
      throw new Error(`${op}: an answer without its ${field}`);
    }
    rows.push(...(pageRows as Row[]));
    const next = page?.next_cursor;
    if (next === null || next === undefined) return rows;
    if (typeof next !== "string" || next === after) {
      throw new Error(`${op}: a next_cursor that does not move (${String(next)})`);
    }
    after = next;
  }
}
