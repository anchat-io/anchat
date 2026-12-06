/**
 * The chat list's order is total.
 *
 * A Pixel just linked to an account showed one group with a message and five
 * conversations with "No messages yet"; while the sync ran, the five kept
 * trading places on a screen nobody touched. They tie on every key before the
 * last (no pin, no `last_message_at`, no activity), and the two producers of the
 * list broke the tie differently: the full read in SQLite's scan order, the
 * one-row patch by putting the patched row at the end of its tie group. Each
 * patch and each re-read during the sync moved them.
 *
 * The order now ends with the conversation's own key (created, then id), in the
 * summary query and in every comparator, from one module.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  byActivityThenRecency,
  byLastMessageDesc,
  CHAT_LIST_TIE_BREAK_SQL,
  compareSummaryRows,
  spliceSummaryRow,
  type OrderedChatRow,
} from "@/shared/chatListOrder";
import { whenChanged } from "@/features/chats/logWhenChanged";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

interface Row extends OrderedChatRow {
  conversation: { conversation_id: string; created_at: string; last_message_at?: string };
}

function row(id: string, created: string, last?: string, extra: Partial<Row> = {}): Row {
  return {
    conversation: { conversation_id: id, created_at: created, last_message_at: last },
    lastMessage: last ? { sent_at: last } : null,
    unreadCount: 0,
    unreadMentionCount: 0,
    unreadReactionCount: 0,
    ...extra,
  };
}

/** A list seen on a phone: one group with a message, five with none. */
const DEVICE_ROWS: Row[] = [
  row("hu", "2026-11-20T10:00:00.000Z", "2026-11-27T15:33:00.000Z"),
  row("pix100", "2026-11-21T09:00:00.000Z"),
  row("i13c", "2026-11-22T09:00:00.000Z"),
  row("seek", "2026-11-22T09:00:00.000Z"), // same creation time as i13c: the id decides
  row("private-2", "2026-11-23T09:00:00.000Z"),
  row("private", "2026-11-19T09:00:00.000Z"),
];

const ids = (rows: OrderedChatRow[]) => rows.map(r => r.conversation.conversation_id);

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(p => [x, ...p]),
  );
}

describe("the comparators are total", () => {
  it.each([
    ["compareSummaryRows", compareSummaryRows],
    ["byActivityThenRecency", byActivityThenRecency],
    ["byLastMessageDesc", byLastMessageDesc],
  ])("%s gives one order whatever order the rows arrive in", (_name, compare) => {
    const orders = new Set(permutations(DEVICE_ROWS).map(p => ids([...p].sort(compare)).join(",")));
    expect([...orders]).toEqual(["hu,private-2,i13c,seek,pix100,private"]);
  });

  it("no two different conversations compare equal", () => {
    for (const a of DEVICE_ROWS) {
      for (const b of DEVICE_ROWS) {
        if (a === b) continue;
        expect(compareSummaryRows(a, b)).not.toBe(0);
        expect(byActivityThenRecency(a, b)).not.toBe(0);
        expect(byLastMessageDesc(a, b)).not.toBe(0);
      }
    }
  });

  it("the keys before the final one still decide first", () => {
    const pinned = row("pinned", "2026-01-01T00:00:00.000Z", undefined, {
      isPinned: true,
      pinnedAt: "2026-11-01T00:00:00.000Z",
    });
    const unread = row("unread", "2026-01-01T00:00:00.000Z", undefined, { unreadCount: 2 });
    expect(ids([...DEVICE_ROWS, pinned].sort(compareSummaryRows))[0]).toBe("pinned");
    expect(ids([...DEVICE_ROWS, unread].sort(byActivityThenRecency))[0]).toBe("unread");
  });
});

describe("a one-row patch puts the row where a full read does", () => {
  it.each(DEVICE_ROWS.map(r => [r.conversation.conversation_id]))(
    "patching %s moves nothing",
    id => {
      const full = [...DEVICE_ROWS].sort(compareSummaryRows);
      const fresh = { ...full.find(r => r.conversation.conversation_id === id)! };
      const patched = spliceSummaryRow(full, id, fresh);
      expect(ids(patched)).toEqual(ids(full));
    },
  );

  it("a patch that returns nothing drops the row", () => {
    const full = [...DEVICE_ROWS].sort(compareSummaryRows);
    expect(ids(spliceSummaryRow(full, "seek", undefined))).not.toContain("seek");
  });
});

describe("the summary query and the comparator agree", () => {
  function sqliteOrder(insertOrder: Row[], orderBy: string): string[] {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE conversations (
      conversation_id TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_message_at TEXT)`);
    db.exec(`CREATE TABLE conversation_pins (conversation_id TEXT, pin_id TEXT, pinned_at TEXT)`);
    const insert = db.prepare(
      "INSERT INTO conversations (conversation_id, created_at, last_message_at) VALUES (?, ?, ?)",
    );
    for (const r of insertOrder) {
      insert.run(
        r.conversation.conversation_id,
        r.conversation.created_at,
        r.conversation.last_message_at ?? null,
      );
    }
    const rows = db
      .prepare(
        `SELECT c.conversation_id AS id FROM conversations c
         LEFT JOIN conversation_pins cpin ON cpin.conversation_id = c.conversation_id
         ORDER BY ${orderBy}`,
      )
      .all() as { id: string }[];
    db.close();
    return rows.map(r => r.id);
  }

  const QUERY_KEYS =
    "CASE WHEN cpin.pin_id IS NOT NULL THEN 0 ELSE 1 END, cpin.pinned_at DESC, c.last_message_at DESC";

  it("without the final key, tied rows come back in insertion order (the instability)", () => {
    const a = sqliteOrder(DEVICE_ROWS, QUERY_KEYS);
    const b = sqliteOrder([...DEVICE_ROWS].reverse(), QUERY_KEYS);
    expect(a[0]).toBe("hu");
    expect(a).not.toEqual(b);
  });

  it("with it, every insertion order reads the same, and as the comparator sorts", () => {
    const expected = ids([...DEVICE_ROWS].sort(compareSummaryRows));
    const orderBy = `${QUERY_KEYS}, ${CHAT_LIST_TIE_BREAK_SQL}`;
    for (const p of permutations(DEVICE_ROWS)) {
      expect(sqliteOrder(p, orderBy)).toEqual(expected);
    }
  });

  it("useSummaries' query ends its ORDER BY with the final key", () => {
    const hook = read("presentation/hooks/useSummaries.ts");
    expect(hook).toMatch(
      /cpin\.pinned_at DESC,\s*c\.last_message_at DESC,\s*\$\{CHAT_LIST_TIE_BREAK_SQL\}\s*LIMIT \?/,
    );
    expect(hook).toMatch(/spliceSummaryRow\(summariesRef\.current/);
    expect(hook).not.toMatch(/function (compareSummaries|spliceSummary)\b/);
  });

  it("the chat list sorts with the shared comparators alone", () => {
    const flow = read("features/chats/hooks/useChatListFlow.ts");
    const screen = read("features/chats/screens/ChatsScreen.tsx");
    // The list takes its comparator from the mailbox's catch-up (`chatListOrder`): recency
    // alone while it stands, `byActivityThenRecency` otherwise.
    expect(flow).toMatch(/import \{ chatListOrder \} from "@\/shared\/chatListOrder"/);
    expect(flow).toContain("const order = chatListOrder(useMailboxCatchingUp());");
    expect(screen).toMatch(/import \{ byLastMessageDesc \} from "@\/shared\/chatListOrder"/);
    for (const src of [flow, screen]) {
      expect(src).not.toMatch(/function (byActivityThenRecency|byLastMessageDesc|byRecency)\b/);
      for (const m of src.matchAll(/\.sort\(([^)]*)\)/g)) {
        expect(["order", "byLastMessageDesc"]).toContain(m[1]);
      }
    }
  });
});

describe("[Chats] A-2 centres is written when what it reports changed", () => {
  it("the same values are written once; a change, and a change back, are written", () => {
    const gate = whenChanged<{ rows: number; first: number | null }>();
    expect(gate({ rows: 6, first: 120 })).toEqual({ rows: 6, first: 120 });
    expect(gate({ rows: 6, first: 120 })).toBeNull();
    expect(gate({ rows: 6, first: 120 })).toBeNull();
    expect(gate({ rows: 6, first: 132 })).toEqual({ rows: 6, first: 132 });
    expect(gate({ rows: 6, first: 120 })).toEqual({ rows: 6, first: 120 });
    expect(gate({ rows: 6, first: null })).toEqual({ rows: 6, first: null });
    expect(gate({ rows: 6, first: null })).toBeNull();
  });

  it("each gate has its own memory", () => {
    const a = whenChanged<{ v: number }>();
    const b = whenChanged<{ v: number }>();
    expect(a({ v: 1 })).not.toBeNull();
    expect(b({ v: 1 })).not.toBeNull();
  });

  it("the screen writes the centres line only through the gate", () => {
    const screen = read("features/chats/screens/ChatsScreen.tsx");
    const logs = [...screen.matchAll(/logger\.info\("\[Chats\] A-2 centres", ([^)]*)\)/g)];
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toBe("centresLine");
    expect(screen).toMatch(/if \(centresLine\) logger\.info\("\[Chats\] A-2 centres"/);
    expect(screen).toMatch(/const centresLine = centresChanged\(\{/);
    expect(screen).toMatch(/const centresChanged = useMemo\(\(\) => whenChanged\(\), \[\]\)/);
  });
});
