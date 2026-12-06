/**
 * `useConversationSearch`: the debounce, and the scan stopped by a
 * new query, by closing the search and by leaving the screen.
 *
 * The REAL hook (react-dom/client with a stub container, as
 * bubble-sender-follows-profile.test.ts) over REAL SQLite and the real
 * `MessageRepository`, the infra handed over through the real singleton
 * `useInfra()` reads. Rows are stored as plain text and "opened" as they are:
 * the decrypt is chat-search-scan.test.ts's subject, not this one's. Only the
 * debounce's timer is faked; SQLite's own async boundary stays real.
 */
import * as React from "react";
import { profilePlaceholder } from "@/shared/formatters/userDisplay";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { MessageRepository } from "@/data/repositories/MessageRepository";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/features/chats/hooks/useGroupRooms", () => ({
  clearGroupRoomsCache: () => undefined,
}));
jest.mock("@/shared/attachmentCache", () => ({}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import {
  SEARCH_DEBOUNCE_MS,
  useConversationSearch,
  type ConversationSearchState,
} from "@/features/chats/hooks/useConversationSearch";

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

const CONV = "conv-1";
const ROWS = 600;

interface Props {
  query: string;
  active: boolean;
  chatHeldRanges: Array<{ from: number; to: number }> | null;
}

let f: LocalDbFixture;
let root: { render(el: React.ReactElement): void; unmount(): void };
let state: ConversationSearchState;
let reads: Array<{ before: unknown }>;
/** When set, every page read waits for it: a scan held in flight. */
let gate: Promise<void> | null;

function Probe(props: Props): null {
  state = useConversationSearch({
    conversationId: CONV,
    query: props.query,
    active: props.active,
    viewerUserId: "me",
    chatHeldRanges: props.chatHeldRanges,
  });
  return null;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 200; i++) await new Promise(r => setImmediate(r));
  });
}

async function render(props: Props): Promise<void> {
  await act(async () => root.render(React.createElement(Probe, props)));
}

async function debounce(): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS);
  });
  await settle();
}

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  f = await makeLocalDb();
  const stmt = f.raw.prepare(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (let n = 0; n < ROWS; n++) {
    const text = n % 100 === 0 ? `Ο Γιάννης ${n}` : `filler ${n}`;
    stmt.run(`m${String(n).padStart(4, "0")}`, CONV, n % 2 ? "bob" : "me", text, `t${1000 + n}`);
  }
  f.raw
    .prepare(
      `INSERT INTO users (user_id, username, display_name, created_at, updated_at)
       VALUES (?, ?, ?, 'now', 'now')`,
    )
    .run("bob", "bob_handle", "Bob");
  reads = [];
  gate = null;
  const repo = new MessageRepository(f.db as never);
  setLocalFirstInfra({
    messageRepo: {
      listSearchPage: async (c: string, before: unknown, limit: number) => {
        reads.push({ before });
        if (gate) await gate;
        return repo.listSearchPage(c, before as never, limit);
      },
    },
    conversationRepo: { findById: async () => ({ conversation_type: "DIRECT" }) },
    userRepo: {
      findById: async (id: string) =>
        f.raw.prepare(`SELECT username, display_name FROM users WHERE user_id = ?`).get(id) ?? null,
    },
    encryption: { decryptMessage: async (content: string) => content },
  } as never);
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  setLocalFirstInfra(null);
  await f.close();
  jest.useRealTimers();
});

const hitIds = () =>
  state.phase === "searching" || state.phase === "complete" ? state.hits.map(h => h.messageId) : [];

// What the open chat holds: one range from the start, or one that
// starts above it.
const ALL_HELD = [{ from: 0, to: 900 }];
const OLDER_NOT_HELD = [{ from: 40, to: 900 }];

describe("useConversationSearch", () => {
  it("searches nothing for an empty query or a closed search", async () => {
    await render({ query: "   ", active: true, chatHeldRanges: OLDER_NOT_HELD });
    await debounce();
    expect(state).toEqual({ phase: "idle" });
    await render({ query: "γιάννης", active: false, chatHeldRanges: OLDER_NOT_HELD });
    await debounce();
    expect(state).toEqual({ phase: "idle" });
    expect(reads).toHaveLength(0);
  });

  it("waits for typing to pause, then scans once for the last query and finishes", async () => {
    await render({ query: "γ", active: true, chatHeldRanges: ALL_HELD });
    await act(async () => {
      jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 50);
    });
    await render({ query: "γιαν", active: true, chatHeldRanges: ALL_HELD });
    expect(state).toMatchObject({ phase: "searching", hits: [], scanned: 0 });
    await debounce();
    expect(reads.length).toBe(Math.ceil((ROWS + 1) / 250));
    expect(state).toMatchObject({
      phase: "complete",
      scanned: ROWS,
      unsearchable: 0,
      olderHistory: "all-held",
    });
    expect(hitIds()).toEqual(["m0500", "m0400", "m0300", "m0200", "m0100", "m0000"]);
    if (state.phase !== "complete") throw new Error("unreachable");
    // No users row for the sender: the named placeholder, never a bare null.
    expect(state.senders).toEqual({ me: profilePlaceholder(null) });
  });

  it("names the senders it found", async () => {
    await render({ query: "filler 1", active: true, chatHeldRanges: ALL_HELD });
    await debounce();
    if (state.phase !== "complete") throw new Error(`not complete: ${state.phase}`);
    expect(state.senders.bob).toBe("Bob");
  });

  it("reads the older-history fact at render, not frozen at the scan's end", async () => {
    await render({ query: "γιαννης", active: true, chatHeldRanges: null });
    await debounce();
    expect(state).toMatchObject({ phase: "complete", olderHistory: "not-known" });
    await render({ query: "γιαννης", active: true, chatHeldRanges: OLDER_NOT_HELD });
    expect(state).toMatchObject({ phase: "complete", olderHistory: "older-not-held" });
    await render({ query: "γιαννης", active: true, chatHeldRanges: ALL_HELD });
    expect(state).toMatchObject({ phase: "complete", olderHistory: "all-held" });
  });

  it("stops the scan when the search is closed", async () => {
    let release!: () => void;
    gate = new Promise<void>(r => (release = r));
    await render({ query: "γιαννης", active: true, chatHeldRanges: OLDER_NOT_HELD });
    await debounce();
    expect(reads).toHaveLength(1);
    await render({ query: "γιαννης", active: false, chatHeldRanges: OLDER_NOT_HELD });
    expect(state).toEqual({ phase: "idle" });
    gate = null;
    release();
    await settle();
    expect(reads).toHaveLength(1);
    expect(state).toEqual({ phase: "idle" });
  });

  it("stops the scan when the screen goes away", async () => {
    let release!: () => void;
    gate = new Promise<void>(r => (release = r));
    await render({ query: "γιαννης", active: true, chatHeldRanges: OLDER_NOT_HELD });
    await debounce();
    await act(async () => root.unmount());
    root = createRoot(fakeContainer());
    gate = null;
    release();
    await settle();
    expect(reads).toHaveLength(1);
  });

  it("a new query replaces the scan in flight: its hits never mix with the old one's", async () => {
    let release!: () => void;
    gate = new Promise<void>(r => (release = r));
    await render({ query: "γιαννης", active: true, chatHeldRanges: ALL_HELD });
    await debounce();
    expect(reads).toHaveLength(1);
    gate = null;
    await render({ query: "filler 599", active: true, chatHeldRanges: ALL_HELD });
    release();
    await debounce();
    expect(state).toMatchObject({ phase: "complete" });
    expect(hitIds()).toEqual(["m0599"]);
    // The first scan read one page and stopped; the second read the whole history.
    expect(reads).toHaveLength(1 + Math.ceil((ROWS + 1) / 250));
  });
});
