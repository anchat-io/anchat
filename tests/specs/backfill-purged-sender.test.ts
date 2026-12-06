/**
 * The backfill does not OPEN a message from a sender who vanished.
 *
 * The upsert already refuses to store it, but the open ran first — and an open
 * is not free: it spends one of this device's one-time prekeys and steps a
 * ratchet, for a row that will never exist. The live apply skips the whole
 * handler for a purged sender; the backfill is the other writer and owes the
 * same (security review).
 *
 * A group message: a DM never rides the server plane (its events
 * are deposits, opened by the mailbox pipeline), so the history writer's open
 * is a group's.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { applyMessageHistoryPage } from "@/infrastructure/sync/backfillSnapshot";
import type { Tx } from "@/infrastructure/db";

const GROUP = JSON.stringify({ type: "group", v: 6 });

function infra(purged: Set<string>) {
  const opens: string[] = [];
  const tx = {
    get: async (sql: string, args: unknown[]) =>
      sql.includes("purged_users") && purged.has(args[0] as string) ? { user_id: args[0] } : null,
    getAll: async () => [],
    execute: async () => ({ rowsAffected: 0 }),
    emit: () => {},
  } as unknown as Tx;
  const deps = {
    db: { runInTransaction: async <T>(fn: (t: Tx) => Promise<T>) => fn(tx) },
    messageRepo: {
      findVersionById: async () => null,
      upsertFromSync: async () => {},
      landOpenedContent: async () => {},
    },
    messageOpenStateRepo: { record: async () => {}, clear: async () => {} },
    attachmentRepo: { upsertFromSync: async () => {} },
    receiptRepo: { upsertFromSync: async () => {} },
    groupCrypto: {
      open: async ({ senderUserId }: { senderUserId: string }) => {
        opens.push(senderUserId);
        return { ok: true as const, text: "hi", commit: async () => {} };
      },
    },
    directCrypto: {
      sealForSelf: async (t: string) => `anc3:${t}`,
      sealAttachmentKey: async (h: string) => h,
    },
    enqueueSenderKeyPull: () => {},
  } as never;
  return { deps, opens };
}

const message = (id: string, sender: string) => ({
  message_id: id,
  sender_id: sender,
  encrypted_content: GROUP,
  encryption_version: 4,
  sent_at: "2026-09-30T10:00:00.000Z",
  server_seq: 1,
  version_id: "a".repeat(32),
});

it("opens a live sender's message and leaves a vanished sender's closed", async () => {
  const { deps, opens } = infra(new Set(["gone"]));

  await applyMessageHistoryPage(deps, "c1", {
    messages: [message("m1", "gone"), message("m2", "here")],
    from_seq: 1,
    to_seq: 0,
  });

  expect(opens).toEqual(["here"]);
});
