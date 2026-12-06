/**
 * A key mailbox is fetched page by page: the server
 * answers at most a page and the cursor after it, so a mailbox someone filled
 * can no longer be made too large to arrive. Every row, in order; a cursor
 * that does not move is a fault, never walked forever.
 */
import { fetchKeyMailbox } from "@/core/use-cases/groups/fetchKeyMailbox";

const request = { conversation_id: "g-1", device_id: "dev-1" };

function server(pages: Array<{ shares: unknown[]; next_cursor?: string | null }>) {
  const asked: Array<Record<string, unknown>> = [];
  const rpc = {
    invoke: jest.fn(async (_op: string, payload: Record<string, unknown>) => {
      asked.push(payload);
      return pages[asked.length - 1];
    }),
  };
  return { rpc: rpc as never, asked };
}

it("walks every page, in order, each after the cursor the one before named", async () => {
  const { rpc, asked } = server([
    { shares: [1, 2], next_cursor: "5.2" },
    { shares: [3, 4], next_cursor: "6.4" },
    { shares: [5], next_cursor: null },
  ]);

  const rows = await fetchKeyMailbox<number>(rpc, "archivekey.fetch-shares", request, "shares");

  // MUTATION: one fetch and done — the rows behind the first page never arrive.
  expect(rows).toEqual([1, 2, 3, 4, 5]);
  expect(asked).toEqual([request, { ...request, after: "5.2" }, { ...request, after: "6.4" }]);
});

it("ends at an answer that names no cursor", async () => {
  const { rpc, asked } = server([{ shares: [1] }]);
  await expect(
    fetchKeyMailbox<number>(rpc, "archivekey.fetch-shares", request, "shares"),
  ).resolves.toEqual([1]);
  expect(asked).toHaveLength(1);
});

it("refuses a cursor that does not move, and an answer without its rows", async () => {
  const stuck = server([
    { shares: [1], next_cursor: "5.1" },
    { shares: [1], next_cursor: "5.1" },
  ]);
  await expect(
    fetchKeyMailbox(stuck.rpc, "archivekey.fetch-shares", request, "shares"),
  ).rejects.toThrow(/does not move/);
  const empty = server([{} as never]);
  await expect(
    fetchKeyMailbox(empty.rpc, "archivekey.fetch-shares", request, "shares"),
  ).rejects.toThrow(/without its shares/);
});
