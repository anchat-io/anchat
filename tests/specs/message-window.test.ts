/**
 * The chat renders ONE held range, and a jump replaces the window.
 *
 * Device, 27-29/08: a reaction notification for an 8-August message scrolled to
 * it, then the bubble — drawn directly against yesterday's messages — vanished.
 * The window was "the newest N" over a sparse row set: the target's island and
 * the newest rows, drawn as one list with nothing marking the ~91 messages
 * missing between them; when the gap filled, the newest N no longer reached the
 * target and it left the list under the reader.
 *
 * The REAL `useMessages` (react-dom/client, stub container) over real SQLite
 * with the real `MessageRepository`, `MessageRangeRepository` and sync-state
 * repository, the rows written through the real writer (`upsertFromSync`) and
 * the ranges through the real claims. Only the server is scripted.
 */
import * as React from "react";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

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

import { useMessages, clearMessageCaches } from "@/presentation/hooks/useMessages";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { MessageRangeRepository, claimMessageRange } from "@/data/repositories/messageRanges";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";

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

const CONV = "c1";
const ME = "me";

let f: LocalDbFixture;
let repo: MessageRepository;
let root: { render(el: React.ReactElement): void; unmount(): void };
let view: ReturnType<typeof useMessages>;
let history: jest.Mock;
let server: (payload: Record<string, unknown>) => Record<string, unknown>;

function Probe(props: { conversationId: string }): null {
  view = useMessages({ conversationId: props.conversationId, userId: ME });
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
  });
}

const row = (seq: number, sender = "bob") => ({
  message_id: `m${seq}`,
  conversation_id: CONV,
  sender_id: sender,
  encrypted_content: `text of m${seq}`,
  content_type: "TEXT",
  encryption_version: 3,
  sent_at: `2026-11-02T10:${String(seq % 60).padStart(2, "0")}:00.000Z`,
  server_seq: seq,
  created_seq: seq,
  server_timestamp: seq,
  version_id: null,
});

/** Rows at these positions, written by the real writer, and the range they prove. */
async function hold(from: number, to: number, opts: { cursor?: number } = {}): Promise<void> {
  await act(async () => {
    await f.db.runInTransaction(async tx => {
      await claimMessageRange(tx, CONV, from, to);
      for (let s = Math.max(from, 1); s <= to; s++) await repo.upsertFromSync(row(s), tx);
      if (opts.cursor !== undefined) {
        await new SyncStateRepository(f.db as never).setLastSeq(
          `conversation/${CONV}`,
          opts.cursor,
          tx,
        );
      }
    });
  });
  await settle();
}

const ids = () => view.messages.map(m => m.message_id);
const seqs = (from: number, to: number) => {
  const out: string[] = [];
  for (let s = to; s >= from; s--) out.push(`m${s}`);
  return out;
};

async function open(): Promise<void> {
  await act(async () => {
    root.render(React.createElement(Probe, { conversationId: CONV }));
  });
  await settle();
}

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  f = await makeLocalDb();
  repo = new MessageRepository(f.db as never);
  server = () => {
    throw new Error("no history scripted");
  };
  history = jest.fn(async (op: string, payload: Record<string, unknown>) => {
    if (op !== "messages.history") throw new Error(`unexpected rpc ${op}`);
    return server(payload);
  });
  mockInfra.current = {
    db: f.db,
    emitter: f.emitter,
    messageRepo: repo,
    messageRangeRepo: new MessageRangeRepository(f.db as never),
    conversationRepo: {
      findById: async () => ({ conversation_type: "GROUP", seq_domain: "server" }),
    },
    outboxRepo: { creationUnsettled: async () => false },
    encryption: { decryptMessage: async (content: string) => content },
    rpc: { invoke: history },
    devicePrekeySecretRepo: {},
    enqueueSenderKeyPull: () => undefined,
    messageOpenStateRepo: { record: async () => undefined, clear: async () => undefined },
    attachmentRepo: { upsertFromSync: async () => undefined },
    receiptRepo: { upsertFromSync: async () => undefined },
    deliveryAcks: { note: async () => undefined },
    directCrypto: {},
  };
  // A confirmed member: the history gate opens.
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq, accepted_seq)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't0', 1, 1)`,
    )
    .run(`${CONV}:${ME}`, CONV, ME);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  mockInfra.current = null;
  clearMessageCaches();
  await f.close();
});

describe("the list renders one range", () => {
  it("an old island and the newest range are never drawn as one list", async () => {
    await hold(1, 10); // a jump's neighbourhood, from an earlier session
    await hold(50, 60, { cursor: 60 }); // what the sync holds
    await open();
    // MUTATION: the window read without its range's lower bound (every row ≥ 0)
    // — the 8-August bubble against yesterday's, the bug as reported.
    expect(ids()).toEqual(seqs(50, 60));
    expect(view.isLive).toBe(true);
    // Below it is a gap, not the start: more is coming, from the server.
    expect(view.hasMore).toBe(true);
  });

  it("this device's unsent messages are in the newest range, and only there", async () => {
    await hold(1, 10);
    await hold(50, 60, { cursor: 60 });
    await act(async () => {
      await f.db.runInTransaction(tx =>
        repo.insertLocal(
          {
            message_id: "own",
            conversation_id: CONV,
            sender_id: ME,
            encrypted_content: "mine",
            content_type: "TEXT",
            encryption_version: 3,
            sent_at: "2026-11-02T11:00:00.000Z",
            version_id: null,
          },
          tx,
        ),
      );
    });
    await open();
    expect(ids()[0]).toBe("own");

    await act(async () => {
      await view.showAroundMessage("m5");
    });
    await settle();
    // MUTATION: the unplaced rows read in every window — an unsent message of
    // today drawn under an old one.
    expect(ids()).not.toContain("own");

    await act(async () => {
      await view.returnToLatest();
    });
    await settle();
    expect(ids()[0]).toBe("own");
  });
});

describe("a jump replaces the window", () => {
  it("to a held target: the range that holds it, around it", async () => {
    await hold(1, 10);
    await hold(50, 60, { cursor: 60 });
    await open();
    const epoch = view.viewEpoch;
    let outcome = "";
    await act(async () => {
      outcome = await view.showAroundMessage("m5");
    });
    await settle();
    expect(outcome).toBe("shown");
    // MUTATION: the newest-N growth (lo lowered, hi left at the live edge) —
    // both islands, one list.
    expect(ids()).toEqual(seqs(1, 10));
    expect(view.isLive).toBe(false);
    // A replaced window is a new list.
    expect(view.viewEpoch).toBe(epoch + 1);
    // Above it, a gap to the newest range: fetched, not assumed.
    expect(view.newerEdge).toBe("gap");
    // Held: nothing is fetched to show it (what the under-full window asks for
    // below itself is scrolling back, not the jump).
    expect(history.mock.calls.filter(([, p]) => p.around_message_id !== undefined)).toEqual([]);
  });

  it("to a target this device does not hold: its context fetched, written, then that range", async () => {
    await hold(50, 60, { cursor: 60 });
    await open();
    server = p => {
      expect(p.around_message_id).toBe("m31");
      return { messages: [33, 32, 31, 30, 29].map(s => row(s)), from_seq: 28, to_seq: 36 };
    };
    let outcome = "";
    await act(async () => {
      outcome = await view.showAroundMessage("m31");
    });
    await settle();
    expect(outcome).toBe("shown");
    expect(ids()).toEqual(seqs(29, 33));
    expect(await new MessageRangeRepository(f.db as never).timeline(CONV)).toMatchObject({
      ranges: [
        { from: 28, to: 36 },
        { from: 50, to: 60 },
      ],
    });
  });

  it("to a message the server does not have: missing — and offline is not missing", async () => {
    await hold(50, 60, { cursor: 60 });
    await open();
    const { RpcError } = jest.requireActual("@/infrastructure/sync/types");
    server = () => {
      throw new RpcError({ code: "NOT_FOUND", message: "message not found in this conversation" });
    };
    let outcome = "";
    await act(async () => {
      outcome = await view.showAroundMessage("gone");
    });
    expect(outcome).toBe("missing");
    server = () => {
      throw new RpcError({ code: "TIMEOUT", message: "timed out" });
    };
    await act(async () => {
      outcome = await view.showAroundMessage("far");
    });
    // MUTATION: one answer for both — "That message is no longer available"
    // said for a message that exists, offline.
    expect(outcome).toBe("failed");
    expect(ids()).toEqual(seqs(50, 60));
  });

  it("filling the gap above the target keeps it, and every row under it, in place", async () => {
    await hold(1, 10);
    await hold(50, 80, { cursor: 80 });
    await open();
    await act(async () => {
      await view.showAroundMessage("m5");
    });
    await settle();
    const underTarget = ids().slice(ids().indexOf("m5"));
    server = p => {
      expect(p.after_seq).toBe(10);
      // The gap's whole content: 11..40, nothing placed 41..49.
      return {
        messages: seqs(11, 40).map(id => row(Number(id.slice(1)))),
        from_seq: 11,
        to_seq: 49,
      };
    };
    await act(async () => {
      await view.loadNewer();
    });
    await settle();
    // MUTATION: the fill re-sizing the window from the newest message (the
    // range is one now, 71 rows) — the target pushed out from under the reader.
    expect(ids().slice(ids().indexOf("m5"))).toEqual(underTarget);
    // One page above the old edge: 11..40, then 50..69 — contiguous, one range.
    expect(ids()).toContain("m11");
    expect(ids()[0]).toBe("m69");
    expect(view.isLive).toBe(false);
    expect(view.newerEdge).toBe("local");
  });

  it("a jump target is never evicted when other ranges fill", async () => {
    await hold(1, 10);
    await hold(50, 60, { cursor: 60 });
    await open();
    await act(async () => {
      await view.showAroundMessage("m5");
    });
    await settle();
    // The live sync goes on while the reader is in the past: a page proves
    // 61..80 and lands twenty messages; the gap under the newest range fills.
    await hold(61, 80, { cursor: 80 });
    await hold(30, 49);
    // MUTATION: the window as "the newest N" — 40 newer rows push m5 out.
    expect(ids()).toContain("m5");
    // And it is still the target's range only: nothing of the live edge.
    expect(ids()).not.toContain("m61");
  });
});

describe("opening at the first unread message", () => {
  it("opens the range that holds it, when the window does not reach it", async () => {
    await hold(1, 120, { cursor: 120 });
    await open();
    expect(ids()).not.toContain("m31"); // the live window is the newest page
    let outcome = "";
    await act(async () => {
      outcome = await view.showFromSeq(30); // read up to 30
    });
    await settle();
    expect(outcome).toBe("shown");
    expect(ids()).toContain("m31");
    expect(ids()).toContain("m30"); // a little read context under the divider
    expect(view.isLive).toBe(false);
  });

  it("does nothing when only this account's own messages follow the cursor", async () => {
    await hold(1, 10, { cursor: 10 });
    await act(async () => {
      await f.db.runInTransaction(tx => repo.upsertFromSync(row(11, ME), tx));
    });
    await open();
    const epoch = view.viewEpoch;
    let outcome = "";
    await act(async () => {
      outcome = await view.showFromSeq(10);
    });
    expect(outcome).toBe("missing");
    expect(view.viewEpoch).toBe(epoch);
  });
});
