/**
 * A conversation whose creation is PARKED is marked in the chat list, from the
 * outbox row, in one place.
 *
 * A message that ran out of attempts carries its own mark (`PARKED`). A group
 * with no message has nothing to carry one, and sat in the list like a chat that
 * is only waiting. The creation row is the fact (FAILED, `terminal = 0`):
 * `conversationsWithParkedCreation` is the one reader of it, the summaries carry
 * `creationParked`, and the preview says what a parked message says (MSG-015).
 *
 * The REAL repository and flusher over SQLite; the preview is a pure function.
 */
jest.mock("@/shared/hooks", () => ({ useAuthUser: () => ({ userId: "me" }) }));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError } from "@/infrastructure/sync/types";
import { chatListPreview } from "@/shared/hooks/useChatListItemData";
import { messageParkedNote } from "@/shared/errorMessages";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 2_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

async function enqueue(
  op: string,
  conversationId: string | undefined,
  repo: OutboxRepository = outbox,
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    repo.enqueue(tx, {
      op,
      idempotency_key: `${op}:${conversationId}:${Math.random()}`,
      payload: { conversation_id: conversationId, message_id: "m" },
      conversation_id: conversationId,
    }),
  );
  return outbox_id;
}

describe("conversationsWithParkedCreation: the one reader of the fact", () => {
  it("names a conversation whose creation ran out of attempts, and only that", async () => {
    const parkedGroup = await enqueue("conversation.create-group", "g-parked");
    const waiting = await enqueue("conversation.create-group", "g-waiting");
    const inflight = await enqueue("conversation.create-group", "g-inflight");
    const refused = await enqueue("conversation.create-group", "g-refused");
    const synced = await enqueue("conversation.create-group", "g-synced");
    const parkedMessage = await enqueue("message.create", "g-message");
    await outbox.markParked(parkedGroup, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    await outbox.claimForStart(inflight);
    await outbox.markFailed(refused, "TIER_GATE");
    await outbox.markSynced(synced);
    await outbox.markParked(parkedMessage, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    void waiting;
    // Another account's parked creation is not this account's to draw.
    const other = new OutboxRepository(f.db as never, "other");
    await outbox.markParked(await enqueue("conversation.create-group", "g-theirs", other), "x");

    // MUTATION: terminal = 0 dropped — a refusal (its rollback takes the
    // conversation away) reads as a pause; or the op list dropped — any parked
    // write in the conversation reads as a parked creation.
    expect((await outbox.conversationsWithParkedCreation()).sort()).toEqual(["g-parked"]);
  });

  it("the boot that revives the creation ends the mark", async () => {
    const create = await enqueue("conversation.create-group", "g1");
    await outbox.markParked(create, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    expect(await outbox.conversationsWithParkedCreation()).toEqual(["g1"]);

    await outbox.rehydrateInflightOnBoot();

    expect(await outbox.conversationsWithParkedCreation()).toEqual([]);
  });
});

function startFlusher(invoke: (op: string) => Promise<unknown>, maxAttempts = 1) {
  const { deps, emitted } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      rpc: {
        invoke: async (op: string) => invoke(op),
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
    } as never,
    { maxAttempts, kickDebounceMs: 1 },
  );
  return { started: flusher.start(), emitted };
}
const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "lost its answer",
    retryable: true,
    details: { answerLost: true },
  });
const conversationEvents = (emitted: { topic: string; payload?: unknown }[]) =>
  emitted.filter(e => e.topic === "conversations_changed").map(e => e.payload);

describe("the list is told when the mark appears and when it goes", () => {
  it("a creation that parks tells the list which conversation, once the row says so", async () => {
    await enqueue("conversation.create-group", "g1");
    const run = startFlusher(async () => {
      throw lostAnswer();
    });
    await run.started;
    await until(() => conversationEvents(run.emitted).length > 0);

    // MUTATION: the emit dropped from parkExhausted — a group with no message
    // has no other event to redraw it, and sits unmarked until the next one.
    expect(conversationEvents(run.emitted)).toEqual([{ conversationId: "g1" }]);
    expect(await outbox.conversationsWithParkedCreation()).toEqual(["g1"]);
  });

  it("a write that parks in a conversation does not claim its creation parked", async () => {
    await enqueue("message.create", "g1");
    const run = startFlusher(async () => {
      throw lostAnswer();
    });
    await run.started;
    await until(() => run.emitted.some(e => e.topic === "outbox_op_failed"));

    expect(conversationEvents(run.emitted)).toEqual([]);
    expect(await outbox.conversationsWithParkedCreation()).toEqual([]);
  });

  it("the boot that revives a parked creation tells the list to draw it again", async () => {
    const create = await enqueue("conversation.create-group", "g1");
    await outbox.markParked(create, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");

    const run = startFlusher(async () => ({}));
    await run.started;

    // MUTATION: the read before the revive dropped — the list that drew the
    // pause before the flusher started keeps it until some other event.
    expect(conversationEvents(run.emitted)).toContainEqual({ conversationId: "g1" });
    expect(await outbox.conversationsWithParkedCreation()).toEqual([]);
  });
});

describe("the preview of a conversation whose creation is parked", () => {
  const summary = (over: Partial<ConversationSummary>): ConversationSummary =>
    ({
      conversation: { conversation_id: "g1", conversation_type: "GROUP", name: "Trip" },
      lastMessage: null,
      unreadCount: 0,
      unreadReactionCount: 0,
      unreadMentionCount: 0,
      participants: [],
      typingUsers: [],
      creationParked: false,
      ...over,
    }) as unknown as ConversationSummary;

  it("says what a parked message says (MSG-015), with or without messages", () => {
    // MUTATION: the creationParked line dropped — a parked group reads
    // "No messages yet", like a chat that only waits.
    expect(chatListPreview(summary({ creationParked: true }), false, "me")).toBe(
      messageParkedNote(),
    );
    expect(chatListPreview(summary({ creationParked: true }), false, "me")).toContain("MSG-015");
    const withMessage = summary({
      creationParked: true,
      lastMessage: { sender_id: "me", content_type: "TEXT", sent_at: "t" } as never,
      lastMessageDecrypted: "hi",
    });
    expect(chatListPreview(withMessage, false, "me")).toBe(messageParkedNote());
  });

  it("a conversation that is not parked reads as before; a hidden preview stays hidden", () => {
    expect(chatListPreview(summary({}), false, "me")).toBe("No messages yet");
    expect(chatListPreview(summary({ creationParked: true }), true, "me")).toBe("");
  });
});
