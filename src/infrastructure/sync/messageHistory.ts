/**
 * Ask the server for a positional page of a conversation's messages and write
 * it locally (`messages.history`). The ONE client of that op: the
 * chat's gap fills and jumps, and the reconcile of a dropped tail.
 *
 * Every page states the interval of positions it covers, and the writer
 * records that interval as held in the transaction that writes the rows
 * (`applyMessageHistoryPage`), so what the chat renders next is one contiguous
 * range — never the page's rows drawn against neighbours nobody said they are
 * next to.
 */

import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { historyDeviceId } from "@/data/crypto/v2/deviceInstallId";
import type { HistoryPageSettle, MessageHistoryPage } from "./backfillSnapshot";

type Infra = ReturnType<typeof getLocalFirstInfra>;

/** What a page is asked for. */
export type HistoryAsk =
  /** The newest messages. */
  | { kind: "newest" }
  /** The messages placed below `seq` — a gap's upper edge, scrolling back. */
  | { kind: "before"; seq: number }
  /**
   * The messages placed above `seq` — on the way back to the newest, or a
   * public group's bodies a feed notice left owed, which asks for
   * the server's whole page (`limit`).
   */
  | { kind: "after"; seq: number; limit?: number }
  /** A window centred on one message, for a jump to one this device lacks. */
  | { kind: "around"; messageId: string };

/** Messages per page: the server serves up to 100. */
export const HISTORY_PAGE_SIZE = 50;

/** The most the server serves in one page (`messages-history`). */
export const HISTORY_PAGE_MAX = 100;

interface HistoryRequest {
  conversation_id: string;
  device_id: string;
  limit: number;
  before_seq?: number;
  after_seq?: number;
  around_message_id?: string;
}

function requestOf(conversationId: string, deviceId: string, ask: HistoryAsk): HistoryRequest {
  const base = { conversation_id: conversationId, device_id: deviceId, limit: HISTORY_PAGE_SIZE };
  switch (ask.kind) {
    case "newest":
      return base;
    case "before":
      return { ...base, before_seq: ask.seq };
    case "after":
      return { ...base, after_seq: ask.seq, limit: ask.limit ?? HISTORY_PAGE_SIZE };
    case "around":
      return { ...base, around_message_id: ask.messageId };
  }
}

/**
 * Fetch one page and write it. Resolves with how many messages it carried;
 * throws what the server answered (an `RpcError` — `NOT_FOUND` for a message
 * it does not have, `DEVICE_REVOKED` for a removed device) or what the write
 * refused.
 *
 * `settle` runs in the page's own transaction, after its rows, with the
 * interval the page covered (null for none) — how the owed fetch of a public
 * group's bodies is settled with the write that settled it. It
 * does not run when the conversation is erased from this device.
 */
export async function fetchHistoryPage(
  infra: Infra,
  conversationId: string,
  ask: HistoryAsk,
  settle?: HistoryPageSettle,
): Promise<number> {
  const deviceId = await historyDeviceId(infra.devicePrekeySecretRepo);
  const page = await infra.rpc.invoke<HistoryRequest, MessageHistoryPage>(
    "messages.history",
    requestOf(conversationId, deviceId, ask),
  );
  // Loaded when used, as before: the snapshot module pulls in storage the
  // chat's own module graph does not otherwise need.
  const { applyMessageHistoryPage } = await import("./backfillSnapshot");
  return applyMessageHistoryPage(infra, conversationId, page, settle);
}
