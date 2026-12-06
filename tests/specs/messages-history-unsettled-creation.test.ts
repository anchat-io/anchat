/**
 * A conversation this account created and the server has not heard of asks the
 * server for no history.
 *
 * The bug (device): a group created offline drew its skeleton, then
 * "Loading older messages..." for as long as the phone stayed offline.
 * `useMessages` asked `messages.history`, which offline fails, and the under-full
 * probe latched on its own failure. For a conversation whose creation is still in
 * the outbox (PENDING, INFLIGHT, parked) the server holds nothing: there is no
 * question to ask, and `hasMore` is false at once.
 *
 * The REAL hook (react-dom/client with a stub container, as
 * presence-lock-provider.test.ts) over the REAL OutboxRepository on SQLite; the
 * rest of the infra is a fake that records the history requests.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RpcError } from "@/infrastructure/sync/types";

const mockInfra: { current: any } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockInfra.current) throw new Error("no infra");
    return mockInfra.current;
  },
}));
jest.mock("@/features/chats/hooks/useGroupRooms", () => ({
  clearGroupRoomsCache: () => undefined,
}));
jest.mock("@/shared/attachmentCache", () => ({}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { useMessages } from "@/presentation/hooks/useMessages";
import { MessageRangeRepository } from "@/data/repositories/messageRanges";
import { MessageRepository } from "@/data/repositories/MessageRepository";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let root: { render(el: React.ReactElement): void; unmount(): void };
let history: jest.Mock;
let view: ReturnType<typeof useMessages>;

function Probe(props: { conversationId: string }): null {
  view = useMessages({ conversationId: props.conversationId, userId: "me" });
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
  });
}

async function queueCreate(conversationId: string): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op: "conversation.create-group",
      idempotency_key: `create:${conversationId}`,
      payload: { conversation_id: conversationId },
      conversation_id: conversationId,
    }),
  );
  return outbox_id;
}

/**
 * The server has confirmed the account a member (migration 0171): the
 * history read asks only then, and these cases are about what it asks about.
 */
function confirmMe(conversationId: string): void {
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq, accepted_seq)
       VALUES (?, ?, 'me', 'MEMBER', 't', 'ACCEPTED', 3, 3)`,
    )
    .run(`${conversationId}:me`, conversationId);
}

async function open(conversationId: string): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Probe, { conversationId }));
  });
  await settle();
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
  history = jest.fn(async (op: string) => {
    if (op !== "messages.history") throw new Error(`unexpected rpc ${op}`);
    return { messages: [], from_seq: 0, to_seq: 0 };
  });
  mockInfra.current = {
    db: f.db,
    outboxRepo: outbox,
    conversationRepo: {
      findById: async () => ({ conversation_type: "GROUP", seq_domain: "server" }),
    },
    messageRepo: new MessageRepository(f.db as never),
    messageRangeRepo: new MessageRangeRepository(f.db as never),
    emitter: { on: () => () => undefined, emit: () => undefined },
    rpc: { invoke: history },
    devicePrekeySecretRepo: {},
  };
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  mockInfra.current = null;
  await f.close();
});

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("no history is asked of a conversation the server has not heard of", () => {
  it("an unsettled creation sends no messages.history and ends the footer at once", async () => {
    await queueCreate("c1");
    await open("c1");
    expect(history).not.toHaveBeenCalled();
    expect(view.hasMore).toBe(false);
    expect(view.loading).toBe(false);
  });

  it("scrolling to the top (loadMore) of it asks nothing either", async () => {
    await queueCreate("c1");
    await open("c1");
    await act(async () => {
      await view.loadMore();
    });
    expect(history).not.toHaveBeenCalled();
    expect(view.hasMore).toBe(false);
  });

  it("a creation parked until the next boot is the same: nothing to ask", async () => {
    const id = await queueCreate("c1");
    await outbox.markParked(id, "ran out of attempts");
    await open("c1");
    expect(history).not.toHaveBeenCalled();
    expect(view.hasMore).toBe(false);
  });

  it("a conversation whose creation settled still asks, and the answer ends the footer", async () => {
    const id = await queueCreate("c1");
    await outbox.markSynced(id);
    confirmMe("c1");
    await open("c1");
    expect(history).toHaveBeenCalledTimes(1);
    expect(history.mock.calls[0][0]).toBe("messages.history");
    expect(view.hasMore).toBe(false);
  });

  it("a conversation with no creation row (one joined or made elsewhere) still asks", async () => {
    confirmMe("c1");
    await open("c1");
    expect(history).toHaveBeenCalledTimes(1);
  });

  it("the gate is the creation, not a failed request: an offline failure still leaves the footer for a conversation that exists", async () => {
    history.mockRejectedValue(new RpcError({ code: "NOT_CONNECTED", message: "no connection" }));
    confirmMe("c1");
    await open("c1");
    expect(history).toHaveBeenCalled();
    expect(view.hasMore).toBe(true);
  });
});

// The screen cannot be rendered in this suite, so the wiring that cannot be
// driven here is pinned on its source: the empty state may be said once the
// creation is known to be unsettled, and the answer is re-read on the outbox's
// own emit (no timer).
describe("the chat screen says the empty state without waiting for a pull", () => {
  const screen = readFileSync(
    join(__dirname, "..", "..", "src", "features", "chats", "screens", "ChatScreen.tsx"),
    "utf8",
  );

  it("an unsettled creation stands in for a completed pull", () => {
    expect(screen).toContain(
      'const emptyIsKnown = topicSynced || creationUnsettled || seqDomain === "author";',
    );
    expect(screen).toContain("&& emptyIsKnown &&");
  });

  it("it is read from the outbox on mount and again on outbox_changed", () => {
    const start = screen.indexOf("const [creationUnsettled, setCreationUnsettled]");
    const block = screen.slice(start, screen.indexOf("const emptyIsKnown", start));
    expect(block).toContain("topicInfra.outboxRepo");
    expect(block).toContain(".creationUnsettled(effectiveConversationId)");
    expect(block).toContain('topicInfra.emitter.on("outbox_changed", read)');
    expect(block).not.toMatch(/setTimeout|setInterval/);
  });
});
