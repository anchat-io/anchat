/**
 * `useConversationAttachments`, the read
 * hook of a profile's Media / Files tabs. Its states are four facts, never one:
 *
 *   - `none`: no infra (or no conversation): the screen draws empty and does nothing;
 *   - `loading`: the first read is on its way, never "nothing shared";
 *   - `locked`: the history of the infra's own account is locked (`infra.historyOpen`).
 *     The rows' file keys are under H, so the list is never offered as
 *     empty; read again at the unlock and the lock (`HISTORY_UNLOCKED_TOPIC`,
 *     `HISTORY_LOCKED_TOPIC`, both forwarded by the composition root);
 *   - `loaded`: the rows (an empty list here IS "nothing shared").
 *
 * A change naming a message patches that message's rows alone; the full read is the
 * safety net (the rule: "Incremental list updates").
 *
 * Rendered with its effects on react-dom/client and a stub container, as
 * blocked-users-read-error.test.ts does.
 */

// A vault registry that says OPEN for whatever root is asked: a hook that read the
// lock from it (or from the signed-in root) instead of its own infra would be fooled.
jest.mock("@/data/crypto/v2/historyVault", () => ({
  ...jest.requireActual("@/data/crypto/v2/historyVault"),
  findHistoryVault: () => ({ isOpen: () => true, onLocked: () => () => undefined }),
  historyVaultOf: () => ({ isOpen: () => true, onLocked: () => () => undefined }),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { PlainMediaError } from "@/shared/plainMedia";
import { HISTORY_LOCKED_TOPIC, HISTORY_UNLOCKED_TOPIC } from "@/presentation/hooks/historyLocked";
import {
  readConversationAttachments,
  spliceMessageRows,
  useConversationAttachments,
  type AttachmentReadDeps,
  type ConversationAttachmentsResult,
} from "@/presentation/hooks/useConversationAttachments";
import type {
  ConversationAttachment,
  ConversationAttachmentCursor,
  ConversationAttachmentPage,
} from "@/data/repositories/AttachmentRepository";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const { renderToString } = jest.requireActual("react-dom/server") as {
  renderToString(element: React.ReactElement): string;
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

const settle = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

/** A row at position `seq` of message `m<seq>`. */
function row(id: string, seq = 0, messageId = `m${seq}`): ConversationAttachment {
  return {
    attachment_id: id,
    message_id: messageId,
    created_seq: seq,
    sent_at: "t",
  } as ConversationAttachment;
}
const cursor = (r: ConversationAttachment): ConversationAttachmentCursor => ({
  createdSeq: r.created_seq,
  sentAt: r.sent_at,
  attachmentId: r.attachment_id,
});
const page = (rows: ConversationAttachment[], more = false): ConversationAttachmentPage => ({
  rows,
  next: more && rows.length ? cursor(rows[rows.length - 1]) : more ? cursor(row("x", 99)) : null,
});

describe("one read", () => {
  const deps = (
    open: boolean,
    list: AttachmentReadDeps["listByConversation"],
  ): AttachmentReadDeps => ({ historyOpen: () => open, listByConversation: list });

  it("locked: named before anything is read, never an empty list", async () => {
    const list = jest.fn(async () => page([]));
    // MUTATION: read while locked — an empty or unopenable list is offered as "nothing shared".
    expect(
      await readConversationAttachments(deps(false, list), "c1", ["IMAGE"], { limit: 5 }),
    ).toEqual({ status: "locked" });
    expect(list).not.toHaveBeenCalled();
  });

  it("open: the page, an empty one included (that IS nothing shared)", async () => {
    expect(
      await readConversationAttachments(
        deps(true, async () => page([])),
        "c1",
        ["FILE"],
        {
          limit: 5,
        },
      ),
    ).toEqual({ status: "loaded", page: { rows: [], next: null } });
  });

  it("a read that meets the lock mid-way is locked; any other failure is thrown as it came", async () => {
    const lockedByVault = async () => {
      throw new HistoryLockedError("attachment key");
    };
    const lockedByMedia = async () => {
      throw new PlainMediaError("media.locked", "the device is locked");
    };
    expect(
      await readConversationAttachments(deps(true, lockedByVault), "c1", ["IMAGE"], { limit: 5 }),
    ).toEqual({ status: "locked" });
    expect(
      await readConversationAttachments(deps(true, lockedByMedia), "c1", ["IMAGE"], { limit: 5 }),
    ).toEqual({ status: "locked" });
    await expect(
      readConversationAttachments(
        deps(true, async () => {
          throw new Error("disk I/O error");
        }),
        "c1",
        ["IMAGE"],
        { limit: 5 },
      ),
    ).rejects.toThrow("disk I/O error");
  });
});

describe("splicing one message's rows", () => {
  const window = [row("a5", 5), row("a3", 3), row("a2", 2)];

  it("replaces the message's rows in order, drops them when gone", () => {
    expect(spliceMessageRows(window, false, "m3", [row("b3", 3), row("a3", 3)])).toEqual([
      row("a5", 5),
      row("b3", 3),
      row("a3", 3),
      row("a2", 2),
    ]);
    expect(spliceMessageRows(window, false, "m3", [])).toEqual([row("a5", 5), row("a2", 2)]);
    // A new message newest of all lands on top.
    expect(spliceMessageRows(window, true, "m9", [row("a9", 9)])[0]).toEqual(row("a9", 9));
  });

  it("never splices a row below the window while older pages are held", () => {
    // MUTATION: no window bound — m1's row shows under a2 with a2..a1's page unread.
    expect(spliceMessageRows(window, true, "m1", [row("a1", 1)])).toEqual(window);
    expect(spliceMessageRows(window, false, "m1", [row("a1", 1)])).toEqual([
      ...window,
      row("a1", 1),
    ]);
  });
});

describe("the hook", () => {
  let root: { render(el: React.ReactElement): void; unmount(): void };
  let result: ConversationAttachmentsResult;
  const listeners = new Map<string, Set<(payload?: unknown) => void>>();
  const emit = (topic: string, payload?: unknown) => {
    for (const cb of [...(listeners.get(topic) ?? [])]) cb(payload);
  };
  const vault = { open: false };
  let pages: (ConversationAttachmentPage | Error)[] = [];
  let messageRows: ConversationAttachment[] = [];
  const reads: { before: unknown; limit: number }[] = [];
  const patches: string[] = [];

  function Probe({ conversationId }: { conversationId: string | null }): null {
    result = useConversationAttachments(conversationId, ["IMAGE", "VIDEO"], 2);
    return null;
  }
  const mount = async (conversationId: string | null = "c1") => {
    await act(async () => root.render(React.createElement(Probe, { conversationId })));
    await settle();
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    listeners.clear();
    reads.length = 0;
    patches.length = 0;
    vault.open = false;
    pages = [];
    messageRows = [];
    setLocalFirstInfra({
      historyOpen: () => vault.open,
      attachmentRepo: {
        listByConversation: async (
          _c: string,
          _k: unknown,
          o: { before?: unknown; limit: number },
        ) => {
          reads.push({ before: o.before ?? null, limit: o.limit });
          const next = pages.length > 1 ? pages.shift()! : (pages[0] ?? page([]));
          if (next instanceof Error) throw next;
          return next;
        },
        listByMessageInConversation: async (_c: string, messageId: string) => {
          patches.push(messageId);
          return messageRows;
        },
      },
      emitter: {
        on: (topic: string, cb: (payload?: unknown) => void) => {
          if (!listeners.has(topic)) listeners.set(topic, new Set());
          listeners.get(topic)!.add(cb);
          return () => listeners.get(topic)?.delete(cb);
        },
        emit: () => undefined,
      },
    } as never);
    root = createRoot(fakeContainer());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    setLocalFirstInfra(null);
  });

  it("no infra: none in the render itself, and nothing read", () => {
    setLocalFirstInfra(null);
    let seen: ConversationAttachmentsResult | null = null;
    function Once(): null {
      seen = useConversationAttachments("c1", ["IMAGE"]);
      return null;
    }
    expect(() => renderToString(React.createElement(Once))).not.toThrow();
    expect(seen!.state).toEqual({ status: "none" });
    expect(reads).toEqual([]);
  });

  it("loading until the first read answers — never an empty `loaded`", () => {
    let seen: ConversationAttachmentsResult | null = null;
    function Once(): null {
      seen = useConversationAttachments("c1", ["IMAGE"]);
      return null;
    }
    renderToString(React.createElement(Once));
    expect(seen!.state).toEqual({ status: "loading" });
  });

  it("the lock is the infra's own account's, not any vault the registry holds", async () => {
    // The registry (mocked above) says open for every root; the infra says locked.
    // MUTATION: the lock read from findHistoryVault / the signed-in root — loaded here.
    pages = [page([row("a2", 2)])];
    await mount();
    expect(result.state).toEqual({ status: "locked" });
    expect(reads).toEqual([]);
    const src = readFileSync(
      join(__dirname, "..", "..", "src", "presentation/hooks/useConversationAttachments.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/findHistoryVault|historyVaultOf|authStore|getLocalFirstInfra/);
  });

  it("locked, then the unlock reads again; the lock topic says locked again", async () => {
    pages = [page([row("a2", 2), row("a1", 1)])];
    await mount();
    expect(result.state).toEqual({ status: "locked" });

    vault.open = true;
    // MUTATION: no HISTORY_UNLOCKED_TOPIC listener — the tab stays locked until it is left.
    await act(async () => emit(HISTORY_UNLOCKED_TOPIC));
    await settle();
    expect(result.state).toEqual({
      status: "loaded",
      items: [row("a2", 2), row("a1", 1)],
      hasMore: false,
    });

    vault.open = false;
    // MUTATION: no HISTORY_LOCKED_TOPIC listener — the stale list stays offered.
    await act(async () => emit(HISTORY_LOCKED_TOPIC));
    await settle();
    expect(result.state).toEqual({ status: "locked" });
  });

  it("an empty conversation is loaded with no items, distinct from locked and loading", async () => {
    vault.open = true;
    await mount();
    expect(result.state).toEqual({ status: "loaded", items: [], hasMore: false });
  });

  it("a released run at the top: a page cut short by its bound reads on by itself", async () => {
    vault.open = true;
    // The first page found nothing shown within its bound, but more is held below.
    pages = [page([], true), page([row("a2", 2), row("a1", 1)])];
    await mount();
    // MUTATION: no reading on — the tab stays `loaded`, [], with hasMore, for good.
    expect(result.state).toEqual({
      status: "loaded",
      items: [row("a2", 2), row("a1", 1)],
      hasMore: false,
    });
    expect(reads[1]).toEqual({ before: expect.objectContaining({ attachmentId: "x" }), limit: 2 });
  });

  it("a change naming a message patches that message alone; a bare one reads all", async () => {
    vault.open = true;
    pages = [page([row("a5", 5), row("a3", 3)])];
    await mount();
    expect(reads).toHaveLength(1);

    messageRows = [row("b5", 5), row("a5", 5)];
    await act(async () => emit("messages_changed:c1", { messageId: "m5" }));
    await settle();
    // MUTATION: every change reads the whole window (and re-checks every released file).
    expect(reads).toHaveLength(1);
    expect(patches).toEqual(["m5"]);
    expect(result.state).toEqual({
      status: "loaded",
      items: [row("b5", 5), row("a5", 5), row("a3", 3)],
      hasMore: false,
    });

    // An erase (or any emit with no message) is the safety net's full read.
    pages = [page([])];
    await act(async () => emit("messages_changed:c1", { conversationId: "c1" }));
    await settle();
    expect(reads).toHaveLength(2);
    expect(result.state).toEqual({ status: "loaded", items: [], hasMore: false });

    await act(async () => emit("storage_changed"));
    await settle();
    expect(reads).toHaveLength(3);
  });

  it("paging, and a change reads the loaded pages again in one read", async () => {
    vault.open = true;
    pages = [page([row("a4", 4), row("a3", 3)], true), page([row("a2", 2), row("a1", 1)])];
    await mount();
    expect(result.state).toMatchObject({ status: "loaded", hasMore: true });
    await act(async () => result.loadMore());
    await settle();
    expect(result.state).toEqual({
      status: "loaded",
      items: [row("a4", 4), row("a3", 3), row("a2", 2), row("a1", 1)],
      hasMore: false,
    });
    expect(reads[1]).toEqual({ before: expect.objectContaining({ attachmentId: "a3" }), limit: 2 });

    pages = [page([row("a4", 4), row("a3", 3), row("a2", 2)])];
    await act(async () => emit(HISTORY_UNLOCKED_TOPIC));
    await settle();
    // MUTATION: re-read only the first page — the second page vanishes from the tab.
    expect(reads[2]).toEqual({ before: null, limit: 4 });
  });

  it("after a failure, loadMore reads again what was shown, not one page", async () => {
    vault.open = true;
    pages = [page([row("a4", 4), row("a3", 3)], true), page([row("a2", 2), row("a1", 1)], true)];
    await mount();
    await act(async () => result.loadMore());
    await settle();
    expect(result.state).toMatchObject({ status: "loaded", hasMore: true });

    pages = [new Error("disk I/O error"), page([row("a4", 4), row("a3", 3), row("a2", 2)])];
    await act(async () => emit("storage_changed"));
    await settle();
    expect(result.state).toMatchObject({ status: "failed" });

    await act(async () => result.loadMore());
    await settle();
    // MUTATION: the retry appends one page from a stale cursor — a list of two rows
    // where four were shown, with the page count moved on.
    expect(reads[reads.length - 1]).toEqual({ before: null, limit: 4 });
    expect(result.state).toMatchObject({
      status: "loaded",
      items: [row("a4", 4), row("a3", 3), row("a2", 2)],
    });
  });

  it("unmount removes every listener", async () => {
    vault.open = true;
    await mount();
    for (const topic of [
      HISTORY_UNLOCKED_TOPIC,
      HISTORY_LOCKED_TOPIC,
      "messages_changed:c1",
      "storage_changed",
    ]) {
      expect([topic, listeners.get(topic)?.size]).toEqual([topic, 1]);
    }
    await mount(null);
    expect(result.state).toEqual({ status: "none" });
    for (const set of listeners.values()) expect(set.size).toBe(0);
  });
});
