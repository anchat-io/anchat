/**
 * A member's first message, sent while a co-invitee of the same invitation has not accepted
 * yet, is owed to that co-invitee once it accepts (the bounded re-address): it was invited before
 * the message and accepted after it. The sender anchored on the very entry that invited them
 * both, which records no invite of anyone on that device; the co-invitee's floor is still known
 * to lie at or before that entry, and the message is owed on it.
 *
 * REAL, end to end on three phones (`privateGroupWorld.ts`): the group flows, the group log stack,
 * the real sender-key sealer and the real `grp.send` planner for the first send of the group
 * (no key yet), `group_message_keys`, and `readdressOwed` as the runtime runs it after an accept.
 */
import {
  acceptPrivateInvitation,
  createPrivateGroup,
} from "@/core/use-cases/groups/privateGroupFlows";
import {
  GRP_SEND_OP,
  grpContentPlanners,
  grpSendPayload,
} from "@/core/use-cases/groups/grpPlanners";
import { readdressOwed } from "@/core/use-cases/groups/readdressOwed";
import { GROUP_V2_ENCRYPTION_VERSION } from "@/data/crypto/v2/groupEnvelope";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { makeGroupMembershipSource } from "@/infrastructure/delivery/groupChainRead";
import { logger } from "@/infrastructure/logger";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { ACCOUNT, PrivateGroupWorld, type Phone } from "../helpers/privateGroupWorld";

const CONV = "c01e0c0d-5b00-4a00-8000-00000000c01e";
const VERSION = "a".repeat(32);
const selfSealed = (text: string) =>
  `self:${Buffer.from(JSON.stringify({ text })).toString("base64")}`;

let w: PrivateGroupWorld;

beforeEach(() => {
  w = new PrivateGroupWorld();
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await w.close();
  jest.restoreAllMocks();
});

/** The member's first message of the group, through the real `grp.send` planner and sealer. */
async function firstSend(p: Phone, messageId: string): Promise<number> {
  const sentAt = new Date(w.clock).toISOString();
  await p.db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, content_type,
       encryption_version, sent_at, version_id, client_status)
     VALUES (?, ?, ?, ?, 'TEXT', ?, ?, ?, 'PENDING')`,
    [messageId, CONV, p.account, selfSealed("first"), GROUP_V2_ENCRYPTION_VERSION, sentAt, VERSION],
  );
  const { outbox_id } = await p.db.runInTransaction(tx =>
    p.outbox.enqueue(tx, {
      op: GRP_SEND_OP,
      idempotency_key: `send:${messageId}`,
      conversation_id: CONV,
      payload: grpSendPayload({
        message_id: messageId,
        conversation_id: CONV,
        sender_id: p.account,
        version_id: VERSION,
        sent_at: sentAt,
        self_sealed: selfSealed("first"),
      }),
    }),
  );
  const row = (await p.outbox.findById(outbox_id)) as OutboxRow;
  const planner = new Map(
    grpContentPlanners({
      messageRepo: new MessageRepository(p.db as never),
      reactionRepo: new MessageReactionRepository(p.db as never),
      pinRepo: new MessagePinRepository(p.db as never),
      outbox: p.outbox as never,
      directCrypto: {
        openOwn: async (s: string) => JSON.parse(Buffer.from(s.slice(5), "base64").toString()),
      } as never,
      now: () => w.clock,
      groupSealer: p.sealer,
      membership: makeGroupMembershipSource({ store: p.store }),
      ownCardKey: async () => null,
    }),
  ).get(GRP_SEND_OP)!;
  await p.db.runInTransaction(tx => planner.plan(row, tx));
  const kept = await p.db.getFresh<{ log_rev: number | null }>(
    `SELECT log_rev FROM messages WHERE message_id = ?`,
    [messageId],
  );
  return kept!.log_rev!;
}

describe("a first message sent before a co-invitee accepted", () => {
  it("is re-addressed to the co-invitee once it accepts", async () => {
    await w.addPhone("A");
    await w.addPhone("B");
    await w.addPhone("C");
    await w.befriend("A", "B");
    await w.befriend("A", "C");
    // A creates the group with B and C invited together; B accepts, C not yet.
    await createPrivateGroup(w.phone("A").rt, {
      creatorUserId: ACCOUNT.A,
      name: "Trip",
      memberUserIds: [ACCOUNT.B, ACCOUNT.C],
      conversationId: CONV,
    });
    await w.settle();
    expect(await acceptPrivateInvitation(w.phone("B").rt, { conversationId: CONV })).toBe("queued");
    await w.settle();
    const b = w.phone("B");
    // B's first message of the group: the first key is minted at this send.
    const sealedAt = await firstSend(b, "m-first");
    const key = await b.db.getFresh<{ log_rev: number | null }>(
      `SELECT log_rev FROM group_message_keys WHERE message_id = 'm-first'`,
    );
    expect(key?.log_rev).toBe(sealedAt);
    // C accepts; B's device applies it, and the runtime's pass runs for who joined.
    expect(await acceptPrivateInvitation(w.phone("C").rt, { conversationId: CONV })).toBe("queued");
    await w.settle();
    const queued = await b.db.runInTransaction(tx =>
      readdressOwed(
        { selfUserId: b.account, store: b.store, outbox: b.outbox as never, now: () => w.clock },
        CONV,
        [ACCOUNT.C],
        tx,
      ),
    );
    // MUTATION: the co-invitee's floor unknown on a device that anchored on their shared invite
    //   — the first message is owed to nobody and C never reads it.
    expect(queued).toBe(1);
  });
});
