/**
 * The requests are ONE compact row and a badge on the plus button,
 * not sections on top of the Chats and Friends lists. The row is on
 * Chats only and closable, and the row and the badge count only the received
 * requests the user has not SEEN, by the request's identity (`requests_seen`,
 * migration 0167), never by a time.
 *
 * Three halves, all here:
 *
 *   1. THE WORDS AND THE RULES, pure: `requestsEntry.ts` (the row's title and
 *      detail, the ONE answer to "how many are unseen / does the row show", the
 *      plus menu's entry) and `badge.ts` (the plus button's badge is the sum of
 *      its current entries' counts, nothing for zero, "99+" past the room).
 *   2. LIVE, EXECUTED. The REAL `useMessageRequests` (react-dom/client over a
 *      stub container, as in premium-tier-refresh.test.ts) over a fake local
 *      database for the request reads and a REAL SQLite `requests_seen` for the
 *      seen set. A request arriving, a request answered, a request cancelled:
 *      each is `conversations_changed` and nothing else, and the row's words and
 *      the badge follow it with no reopen; marking the requests seen (the page
 *      opened, the row closed) clears the badge and hides the row until a request
 *      arrives whose key the set does not hold. The hook is the one
 *      `MessageRequestsContext` provides to every screen, so these are the numbers
 *      they draw. (The table, the repository and the use case alone are in
 *      requests-seen.test.ts.)
 *   3. HELD AS SOURCE (the screens cannot be rendered in this suite): no raw
 *      request section and no old banner is left on Chats or Friends, Chats
 *      draws the one closable row and Friends none, the tab layout offers
 *      "Requests" on both with the unseen count as its badge, the requests screen
 *      records the seen set and carries accept / decline / block and cancel, the
 *      old sent-requests route is gone, the push route is untouched, and none of
 *      the new UI uses white text.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);

import {
  requestCountsOf,
  requestsAction,
  requestsEntryOf,
  requestsRowDetail,
  requestsRowTitle,
  requestsSeenIsCurrent,
} from "@/features/chats/requestsEntry";
import { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import {
  directRequestKey,
  invitationMarkOf,
  inviteRequestKey,
  joinRequestKey,
} from "@/shared/requestKeys";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { actionsBadgeText, badgeText } from "@/ui/UniversalActionButton/badge";
import { INCOMING_JOIN_REQUESTS_SQL } from "@/data/sql/incomingJoinRequests";
import { OWN_JOIN_REQUESTS_SQL } from "@/data/sql/ownJoinRequests";
import { PARTICIPANTS_CHANGED } from "@/data/repositories/ParticipantRoomRepositories";
import { useMessageRequests } from "@/presentation/hooks/useMessageRequests";
import { projectRecord } from "@/infrastructure/records/recordProjections";
import { ACCOUNT_RECORDS_LISTED } from "@/infrastructure/records/AccountRecordSync";
import { resolvePushTapRoute } from "@/shared/pushTapRoute";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

// --- 1. pure ----------------------------------------------------------------

describe("the compact row", () => {
  it("carries the total in its title and received / sent in its detail", () => {
    // The count is the detail line's alone.
    expect(requestsRowTitle({ received: 3, sent: 2 })).toBe("Requests");
    expect(requestsRowDetail({ received: 3, sent: 2 })).toBe("3 received · 2 sent");
  });

  it("leaves an empty half out of the detail, never writes it as 0", () => {
    expect(requestsRowDetail({ received: 4, sent: 0 })).toBe("4 received");
    expect(requestsRowDetail({ received: 0, sent: 1 })).toBe("1 sent");
    expect(requestsRowTitle({ received: 0, sent: 1 })).toBe("Requests");
  });

  it("reads the counts from the context's two fields", () => {
    expect(requestCountsOf({ totalPendingCount: 7, pendingSentCount: 1 })).toEqual({
      received: 7,
      sent: 1,
    });
  });
});

describe("what is unseen, and when the row shows", () => {
  // `dismissed` defaults to the seen set: the cases below are about a user who
  // looked and closed; the two facts apart have their own block further down.
  const entry = (received: string[], seen: string[], inFolder = false, dismissed = seen) =>
    requestsEntryOf({
      receivedKeys: received,
      seenKeys: new Set(seen),
      dismissedKeys: new Set(dismissed),
      inFolder,
      recordsListed: true,
    });

  it("seen clears the badge and leaves the row; only the X hides the row", () => {
    // The page opened: every request seen, the row not closed.
    expect(entry(["direct:a", "invite:b"], ["direct:a", "invite:b"], false, [])).toEqual({
      unseen: 0,
      showsRow: true,
    });
    // The X: the row hidden, the badge still counts what was not looked at.
    expect(entry(["direct:a", "invite:b"], [], false, ["direct:a", "invite:b"])).toEqual({
      unseen: 2,
      showsRow: false,
    });
    // A request outside the dismissed set brings the row back.
    expect(entry(["direct:a", "direct:z"], [], false, ["direct:a"]).showsRow).toBe(true);
  });

  it("counts the received requests whose key the seen set does not hold", () => {
    expect(entry(["direct:a", "invite:b", "join:c:u"], [])).toEqual({ unseen: 3, showsRow: true });
    expect(entry(["direct:a", "invite:b", "join:c:u"], ["invite:b"])).toEqual({
      unseen: 2,
      showsRow: true,
    });
  });

  it("is nothing and no row once every received request is seen", () => {
    expect(entry(["direct:a", "invite:b"], ["direct:a", "invite:b"])).toEqual({
      unseen: 0,
      showsRow: false,
    });
  });

  it("a request that arrives after the mark is unseen, and brings the row back", () => {
    const seen = ["direct:a"];
    expect(entry(["direct:a"], seen).showsRow).toBe(false);
    expect(entry(["direct:a", "direct:z"], seen)).toEqual({ unseen: 1, showsRow: true });
  });

  it("an answered request's stale key counts for nothing: it is not in the received list", () => {
    expect(entry(["direct:a"], ["direct:a", "direct:gone"])).toEqual({
      unseen: 0,
      showsRow: false,
    });
  });

  it("nothing received means no row, whatever the user sent (sent requests never draw it)", () => {
    expect(entry([], [])).toEqual({ unseen: 0, showsRow: false });
    expect(entry([], ["direct:gone"])).toEqual({ unseen: 0, showsRow: false });
  });

  it("is drawn in All only, never in a folder", () => {
    expect(entry(["direct:a"], [], true)).toEqual({ unseen: 1, showsRow: false });
  });

  it("says when the recorded set is exactly the received list", () => {
    const seen = (...k: string[]) => new Set(k);
    expect(requestsSeenIsCurrent(["a", "b"], seen("b", "a"))).toBe(true);
    expect(requestsSeenIsCurrent([], seen())).toBe(true);
    expect(requestsSeenIsCurrent(["a", "b"], seen("a"))).toBe(false); // one unseen
    expect(requestsSeenIsCurrent(["a"], seen("a", "gone"))).toBe(false); // a stale key to drop
    expect(requestsSeenIsCurrent(["a"], seen("b"))).toBe(false);
  });

  it("names each kind of received request by its own id, and one join per requester", () => {
    expect(directRequestKey("c1")).toBe("direct:c1");
    expect(inviteRequestKey("c1", { kind: "log", rev: 4 })).toBe("invite:c1:r4");
    // A join request is named by its ask (the row's seq), the person only
    // when no seq is held. MUTATION: the seq left out — two asks by one person share a key.
    expect(joinRequestKey("c1", "u1", { kind: "row", seq: 7 })).toBe("join:c1:s7");
    expect(joinRequestKey("c1", "u1", { kind: "row", seq: 7 })).not.toBe(
      joinRequestKey("c1", "u1", { kind: "row", seq: 9 }),
    );
    expect(joinRequestKey("c1", "u1", { kind: "unknown" })).toBe("join:c1:u1");
    expect(joinRequestKey("c1", "u1", { kind: "unknown" })).not.toBe(
      joinRequestKey("c1", "u2", { kind: "unknown" }),
    );
    expect(directRequestKey("c1")).not.toBe(inviteRequestKey("c1", { kind: "log", rev: 4 }));
  });

  it("an invitation is named by the group AND which invitation", () => {
    // A private group: the rev of the log entry that invited (group_log_peers.invite_rev).
    // MUTATION: the mark left out of `inviteRequestKey` — the two invitations share a key.
    const first = inviteRequestKey("g", { kind: "log", rev: 3 });
    const second = inviteRequestKey("g", { kind: "log", rev: 9 });
    expect(first).toBe("invite:g:r3");
    expect(second).not.toBe(first);
    // A PUBLIC group (`archive`): its own discriminator, my row's server_seq, which the server's
    // participant-add stamps afresh on every (re-)invitation.
    // MUTATION: `invitationMarkOf` reading invite_rev for an archive group — public is "unknown".
    expect(invitationMarkOf({ crypto_model: "archive", invite_rev: null, row_seq: 41 })).toEqual({
      kind: "row",
      seq: 41,
    });
    expect(inviteRequestKey("g", { kind: "row", seq: 41 })).toBe("invite:g:s41");
    expect(inviteRequestKey("g", { kind: "row", seq: 3 })).not.toBe(first);
    expect(invitationMarkOf({ crypto_model: "sender-keys", invite_rev: 3, row_seq: 41 })).toEqual({
      kind: "log",
      rev: 3,
    });
    // An absent mark is said apart, never as a number.
    expect(
      inviteRequestKey(
        "g",
        invitationMarkOf({ crypto_model: "sender-keys", invite_rev: null, row_seq: 7 }),
      ),
    ).toBe("invite:g:unknown");
    // The key of the old shape is not under any invitation's prefix: it matches nothing.
    expect(first.startsWith("invite:g:")).toBe(true);
    expect("invite:g".startsWith("invite:g:")).toBe(false);
  });
});

describe("the plus button's badge", () => {
  const noop = () => undefined;
  const search = { id: "search", label: "Search", icon: "magnifyingglass" as const, onPress: noop };

  it("is nothing for zero (not a '0') and the number otherwise", () => {
    expect(badgeText(0)).toBeNull();
    expect(badgeText(undefined)).toBeNull();
    expect(badgeText(3)).toBe("3");
  });

  it("caps at 99+", () => {
    expect(badgeText(99)).toBe("99");
    expect(badgeText(100)).toBe("99+");
  });

  it("is the sum of the CURRENT entries' counts, so a menu without Requests has none", () => {
    expect(actionsBadgeText([search, requestsAction(4, noop)])).toBe("4");
    expect(actionsBadgeText([search, requestsAction(0, noop)])).toBeNull();
    expect(actionsBadgeText([search])).toBeNull();
  });

  it("the menu entry is 'Requests', carries the count and opens through its handler", () => {
    const open = jest.fn();
    const entry = requestsAction(2, open);
    expect(entry).toMatchObject({ id: "requests", label: "Requests", badge: 2 });
    entry.onPress();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

// --- 2. live ----------------------------------------------------------------

interface Fake {
  direct: string[];
  group: string[];
  sent: string[];
  join: string[];
  /** The account's own open join requests to public groups (Sent). */
  ownJoin?: string[];
  /**
   * Which invitation each group row is, as GROUP_INVITATIONS_SQL reads it. A group
   * not named here is a private group's invitation at rev 1.
   */
  marks?: Record<
    string,
    { crypto_model: string; invite_rev: number | null; row_seq: number | null }
  >;
}

/** Every SQLite a test opened; closed after it. */
const opened: TestDb[] = [];

/**
 * The local database as the hook sees it: the four request reads are a fake, the
 * seen set (`requests_seen`) is REAL SQLite behind the real repository and the real
 * `markRequestsSeen` transaction, with its emit relayed to the hook's emitter only
 * after the commit, as LocalDb does.
 */
function fakeInfra(initial: Fake) {
  const data: Fake = structuredClone(initial);
  const held = new Map<string, unknown>();
  const puts: Array<{ kind: string; key: string; body: unknown }> = [];
  const sqlite: TestDb = makeTestDb();
  opened.push(sqlite);
  // A device whose account's records were listed whole; the cases before a listing
  // delete this row.
  sqlite.raw.prepare(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, 1)`).run();
  const listeners = new Map<string, Set<(p?: unknown) => void>>();
  const rows = (ids: string[], extra: Record<string, unknown>) =>
    ids.map(id => ({ conversation_id: id, created_at: "2026-11-01T00:00:00.000Z", ...extra }));
  // Every read the seen repository asks of the write connection, in order.
  const freshReads: string[] = [];
  const counted = {
    getAllFresh: <T>(sql: string, args?: readonly unknown[]) => {
      freshReads.push(sql);
      return sqlite.getAllFresh<T>(sql, args);
    },
  };
  return {
    sqlite,
    freshReads,
    infra: {
      requestsSeenRepo: new RequestsSeenRepository(counted),
      // The account's records as the row's close reaches them: the held body, and
      // a put that lays the REAL projection in the close's transaction.
      accountRecords: {
        read: async (kind: string, key: string) => held.get(`${kind}/${key}`) ?? null,
        put: async (kind: string, key: string, body: unknown, tx: unknown) => {
          held.set(`${kind}/${key}`, body);
          puts.push({ kind, key, body });
          // The projection lays an invitation's or a join request's key only while its request
          // stands (a pending participant row): the rows the fake's reads answer, written here.
          sqlite.raw.exec(`DELETE FROM conversation_participants; DELETE FROM conversations;`);
          const pending = [...data.group.map(g => [g, "me"]), ...data.join.map(g => [g, "u"])];
          for (const [g, user] of pending) {
            sqlite.raw
              .prepare(
                `INSERT OR IGNORE INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
                 VALUES (?, 'GROUP', 'owner', 't', 't')`,
              )
              .run(g);
            sqlite.raw
              .prepare(
                `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
                 VALUES (?, ?, ?, 'PENDING', 't')`,
              )
              .run(`${g}-${user}`, g, user);
          }
          await projectRecord(
            { recordId: "r", kind: kind as never, key, version: 0, setAt: 1, body: body as never },
            "me",
            {} as never,
            tx as never,
            "local",
          );
        },
      },
      // No scan of a friend QR is pending here: every sent request is an ordinary one.
      relations: { doors: { scannedRequests: async () => new Set<string>() } },
      db: {
        runInTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
          const queued: string[] = [];
          const result = await sqlite.runInTransaction(tx =>
            fn({ ...tx, emit: (topic: string) => void queued.push(topic) }),
          );
          for (const topic of queued) {
            for (const cb of [...(listeners.get(topic) ?? [])]) cb();
          }
          return result;
        },
        getAll: async (sql: string) => {
          if (sql === OWN_JOIN_REQUESTS_SQL) {
            return rows(data.ownJoin ?? [], { name: "g", avatar_url: null, requested_at: "t" });
          }
          if (sql === INCOMING_JOIN_REQUESTS_SQL) {
            return rows(data.join, { name: "g", requester_user_id: "u", requested_at: "t" });
          }
          if (sql.includes("AS sender_id")) return rows(data.direct, { sender_id: "s" });
          if (sql.includes("AS inviter_username")) {
            return rows(data.group, { requested_at: "t", name: "g" }).map(r => ({
              ...r,
              ...(data.marks?.[r.conversation_id] ?? {
                crypto_model: "sender-keys",
                invite_rev: 1,
                row_seq: null,
              }),
            }));
          }
          if (sql.includes("AS recipient_id")) return rows(data.sent, { recipient_id: "r" });
          throw new Error(`unexpected query: ${sql}`);
        },
      },
      emitter: {
        on: (topic: string, cb: (p?: unknown) => void) => {
          const set = listeners.get(topic) ?? new Set();
          set.add(cb);
          listeners.set(topic, set);
          return () => set.delete(cb);
        },
        emit: (topic: string, payload?: unknown) => {
          for (const cb of [...(listeners.get(topic) ?? [])]) cb(payload);
        },
      },
    },
    data,
    puts,
    /** What the sync apply handlers do: commit, then emit once. */
    commitAndEmit: (next: Partial<Fake>) => {
      Object.assign(data, structuredClone(next));
      for (const cb of [...(listeners.get("conversations_changed") ?? [])]) cb();
    },
    listenerCount: () => listeners.get("conversations_changed")?.size ?? 0,
  };
}

/** What the two entry points draw for the hook's current state. */
interface Drawn {
  rowShown: boolean;
  title: string;
  detail: string;
  badge: string | null;
}

/** What the hook gave the probe last, to call its actions. */
interface Held {
  markReceivedSeen: () => Promise<void>;
  dismissReceivedRow: () => Promise<void>;
}

/** A container with just what React reads of one (no DOM in this suite). */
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

async function mount(initial: Fake) {
  return mountOn(fakeInfra(initial));
}

async function mountOn(db: ReturnType<typeof fakeInfra>) {
  setLocalFirstInfra(db.infra as never);
  let drawn: Drawn | null = null;
  let held: Held | null = null;
  const noop = () => undefined;
  function Probe() {
    const state = useMessageRequests({ userId: "me", enableRealtime: true });
    const counts = requestCountsOf(state);
    // The same call the Chats row and the tab layout's plus button make.
    const entry = requestsEntryOf({
      receivedKeys: state.receivedKeys,
      seenKeys: state.seenKeys,
      dismissedKeys: state.dismissedKeys,
      inFolder: false,
      recordsListed: state.recordsListed,
    });
    held = {
      markReceivedSeen: state.markReceivedSeen,
      dismissReceivedRow: state.dismissReceivedRow,
    };
    drawn = {
      rowShown: entry.showsRow,
      title: requestsRowTitle(counts),
      detail: requestsRowDetail(counts),
      badge: actionsBadgeText([requestsAction(entry.unseen, noop)]),
    };
    return null;
  }
  const root = createRoot(fakeContainer());
  await act(async () => {
    root.render(React.createElement(Probe));
  });
  // The hook's first fetch is a chain of awaits; let it settle.
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  /** The page opened: what `markReceivedSeen` does, then the emit settles. */
  const openPage = async () => {
    await act(async () => {
      await (held as Held).markReceivedSeen();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };
  /** The X on the row: what `dismissReceivedRow` does, then the emit settles. */
  const closeRow = async () => {
    await act(async () => {
      await (held as Held).dismissReceivedRow();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };
  /** The user looked at the requests AND closed the row. */
  const markSeen = async () => {
    await openPage();
    await closeRow();
  };
  return { db, root, drawn: () => drawn as Drawn, markSeen, openPage, closeRow };
}

describe("the counts are live", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    setLocalFirstInfra(null);
  });
  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
    setLocalFirstInfra(null);
    delete (globalThis as { window?: unknown }).window;
  });

  it("starts from what is on the device", async () => {
    const m = await mount({ direct: ["d1", "d2"], group: ["g1"], sent: ["s1"], join: [] });
    expect(m.drawn()).toEqual({
      rowShown: true,
      title: "Requests",
      detail: "3 received · 1 sent",
      badge: "3",
    });
    await act(async () => m.root.unmount());
  });

  it("one load reads the seen set, the closed set and the listing in one statement", async () => {
    const m = await mount({ direct: ["d1"], group: [], sent: [], join: [] });
    const atMount = m.db.freshReads.length;
    await act(async () => {
      m.db.commitAndEmit({ direct: ["d1", "d2"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    const afterEmit = m.db.freshReads.length;
    const drawn = m.drawn();
    await act(async () => m.root.unmount());
    // MUTATION (the three facts read one after another): 3, then 6.
    expect([atMount, afterEmit]).toEqual([1, 2]);
    expect(drawn).toMatchObject({ badge: "2" });
  });

  it("a request arriving moves the row and the badge on the emit, with no reopen", async () => {
    const m = await mount({ direct: [], group: [], sent: [], join: [] });
    expect(m.drawn().rowShown).toBe(false);
    expect(m.drawn().badge).toBeNull();

    await act(async () => {
      m.db.commitAndEmit({ direct: ["d1"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({ rowShown: true, title: "Requests", badge: "1" });

    // A join request for a group the user owns is a received request too.
    await act(async () => {
      m.db.commitAndEmit({ direct: ["d1"], join: ["j1"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({ detail: "2 received", badge: "2" });
    await act(async () => m.root.unmount());
  });

  it("answering and cancelling move them down, and the row goes when nothing is left", async () => {
    const m = await mount({ direct: ["d1", "d2"], group: [], sent: ["s1"], join: [] });
    expect(m.drawn()).toMatchObject({ title: "Requests", badge: "2" });

    await act(async () => {
      m.db.commitAndEmit({ direct: ["d2"] }); // d1 accepted / declined / blocked
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({ detail: "1 received · 1 sent", badge: "1" });

    await act(async () => {
      m.db.commitAndEmit({ sent: [] }); // the sent one cancelled
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({ detail: "1 received", badge: "1" });

    await act(async () => {
      m.db.commitAndEmit({ direct: [] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toEqual({ rowShown: false, title: "Requests", detail: "", badge: null });
    await act(async () => m.root.unmount());
  });

  it("a join request the account made counts in sent, never in the badge, and leaves when answered", async () => {
    const m = await mount({ direct: ["d1"], group: [], sent: ["s1"], join: [], ownJoin: ["p1"] });
    // MUTATION: the own join requests counted as received — the badge says 2.
    expect(m.drawn()).toMatchObject({ detail: "1 received · 2 sent", badge: "1" });

    // An answer from the server touches only the participant row: it says
    // participants_changed for that group, and the list is read again.
    let reads = 0;
    const getAll = m.db.infra.db.getAll;
    m.db.infra.db.getAll = async (sql: string) => {
      if (sql === OWN_JOIN_REQUESTS_SQL) reads += 1;
      return getAll(sql);
    };
    await act(async () => {
      // Another group's member row moving reads nothing again.
      m.db.infra.emitter.emit(PARTICIPANTS_CHANGED, { conversationId: "other" });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(reads).toBe(0);
    await act(async () => {
      m.db.data.ownJoin = [];
      // MUTATION: the participants_changed listener dropped — the answered request stays.
      m.db.infra.emitter.emit(PARTICIPANTS_CHANGED, { conversationId: "p1" });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(reads).toBe(1);
    expect(m.drawn()).toMatchObject({ detail: "1 received · 1 sent", badge: "1" });
    await act(async () => m.root.unmount());
  });

  it("opening the page clears the badge and keeps the row; the X hides it", async () => {
    const m = await mount({ direct: ["d1"], group: [], sent: [], join: [] });
    await m.openPage();
    // MUTATION: the page writing the dismissed set — the row would vanish on open.
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: null });
    await m.closeRow();
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });
    expect(
      m.db.sqlite.raw
        .prepare(`SELECT request_key FROM requests_dismissed WHERE user_id = 'me'`)
        .all(),
    ).toEqual([{ request_key: "direct:d1" }]);
    // The close is the account's `requests-closed` record, the table its projection.
    // MUTATION (the old local replace): no put, the account's other devices keep the row.
    expect(m.db.puts).toEqual([
      { kind: "requests-closed", key: "self", body: { closed: ["direct:d1"] } },
    ]);
    // A close that changes nothing puts nothing.
    await m.closeRow();
    expect(m.db.puts).toHaveLength(1);
    await act(async () => m.root.unmount());
  });

  it("the X alone hides the row and leaves the badge counting", async () => {
    const m = await mount({ direct: ["d1", "d2"], group: [], sent: [], join: [] });
    await m.closeRow();
    // MUTATION: the X writing the seen set — the badge would clear unseen requests.
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: "2" });
    await act(async () => m.root.unmount());
  });

  it("looking and closing clears the badge and hides the row, the numbers stay", async () => {
    const m = await mount({ direct: ["d1"], group: ["g1"], sent: ["s1"], join: ["j1"] });
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "3" });

    await m.markSeen();

    expect(m.drawn()).toEqual({
      rowShown: false,
      // The requests themselves are untouched: the page and the row's numbers
      // still count every one until they are answered.
      title: "Requests",
      detail: "3 received · 1 sent",
      badge: null,
    });
    // The record is the keys of the received requests, by identity.
    expect(
      m.db.sqlite.raw
        .prepare(`SELECT request_key FROM requests_seen WHERE user_id = 'me' ORDER BY 1`)
        .all(),
    ).toEqual([
      { request_key: "direct:d1" },
      { request_key: "invite:g1:r1" },
      { request_key: "join:j1:u" },
    ]);
    await act(async () => m.root.unmount());
  });

  it("a request that arrives after the mark brings the row and the badge back, only it counts", async () => {
    const m = await mount({ direct: ["d1"], group: [], sent: [], join: [] });
    await m.markSeen();
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });

    await act(async () => {
      m.db.commitAndEmit({ direct: ["d1", "d2"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({
      rowShown: true,
      detail: "2 received",
      badge: "1", // d2 only: d1 was seen
    });
    await act(async () => m.root.unmount());
  });

  it("a sent request alone never brings the row back after a mark", async () => {
    const m = await mount({ direct: ["d1"], group: [], sent: [], join: [] });
    await m.markSeen();

    await act(async () => {
      m.db.commitAndEmit({ sent: ["s1"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({
      rowShown: false,
      badge: null,
      detail: "1 received · 1 sent",
    });
    await act(async () => m.root.unmount());
  });

  it("an answered request leaves the set at the next mark, so a new invitation to it is unseen", async () => {
    const m = await mount({ direct: [], group: ["g1"], sent: [], join: [] });
    await m.markSeen();
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });

    // g1 declined: gone from the list. The set is replaced at the next mark.
    await act(async () => {
      m.db.commitAndEmit({ group: [] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await m.markSeen();
    expect(m.db.sqlite.raw.prepare(`SELECT COUNT(*) AS n FROM requests_seen`).get()).toEqual({
      n: 0,
    });

    // The same group invites again (same key): a new request.
    await act(async () => {
      m.db.commitAndEmit({ group: ["g1"] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "1" });
    await act(async () => m.root.unmount());
  });

  it("a second invitation to the same group is unseen and brings the row back", async () => {
    // Seen on a phone: invited, looked at and closed; the invitation ended (answered,
    // cancelled) with NO mark between, then the group invited again at a later log entry.
    const m = await mount({ direct: [], group: ["g1"], sent: [], join: [] });
    await m.markSeen();
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });

    await act(async () => {
      m.db.commitAndEmit({
        group: ["g1"],
        marks: { g1: { crypto_model: "sender-keys", invite_rev: 9, row_seq: null } },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // MUTATION: `inviteRequestKey` ignoring its mark — the key is seen and dismissed already, the
    // row stays hidden and the badge empty (the bug).
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "1" });
    await act(async () => m.root.unmount());
  });

  it("a public group's re-invitation is a new request by its row's seq", async () => {
    const pub = { crypto_model: "archive", invite_rev: null };
    const m = await mount({
      direct: [],
      group: ["p1"],
      sent: [],
      join: [],
      marks: { p1: { ...pub, row_seq: 40 } },
    });
    await m.markSeen();
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });
    await act(async () => {
      m.db.commitAndEmit({ group: ["p1"], marks: { p1: { ...pub, row_seq: 57 } } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // MUTATION: the public mark read from `invite_rev` (null for a public group) — both
    // invitations are "unknown", one key, and the second stays hidden.
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "1" });
    await act(async () => m.root.unmount());
  });

  it("a key of the old shape matches nothing, so the invitation shows (once)", async () => {
    const db = fakeInfra({ direct: [], group: ["g1"], sent: [], join: [] });
    // A set written by a build before the fix: the group alone.
    db.sqlite.raw.prepare(`INSERT INTO requests_seen VALUES ('me', 'invite:g1', 't')`).run();
    db.sqlite.raw.prepare(`INSERT INTO requests_dismissed VALUES ('me', 'invite:g1', 't')`).run();
    const m = await mountOn(db);
    // MUTATION: the key built without its mark ("invite:g1") — the old set hides it.
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "1" });
    await m.markSeen();
    expect(
      m.db.sqlite.raw.prepare(`SELECT request_key FROM requests_seen WHERE user_id = 'me'`).all(),
    ).toEqual([{ request_key: "invite:g1:r1" }]);
    await act(async () => m.root.unmount());
  });

  it("is not told 'resolved' before the first read, so nothing can be recorded as empty", async () => {
    const db = fakeInfra({ direct: ["d1"], group: [], sent: [], join: [] });
    setLocalFirstInfra(db.infra as never);
    const seen: boolean[] = [];
    function Probe() {
      seen.push(useMessageRequests({ userId: "me", enableRealtime: true }).resolved);
      return null;
    }
    const root = createRoot(fakeContainer());
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(seen[0]).toBe(false);
    expect(seen[seen.length - 1]).toBe(true);
    await act(async () => root.unmount());
  });

  it("listens on the one existing event and lets go of it on unmount", async () => {
    const m = await mount({ direct: [], group: [], sent: [], join: [] });
    expect(m.db.listenerCount()).toBe(1);
    await act(async () => m.root.unmount());
    expect(m.db.listenerCount()).toBe(0);
  });
});

// --- 3. source --------------------------------------------------------------

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
/** Comments out: a rule is held on the code, not on a sentence that explains it. */
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("no raw request section is left", () => {
  const SCREENS = [
    "features/chats/screens/ChatsScreen.tsx",
    "features/friends/screens/FriendsScreen.tsx",
  ];

  it("Chats draws the one closable row from the context's counts and the one unseen answer", () => {
    const src = code("features/chats/screens/ChatsScreen.tsx");
    expect(src).toContain("<RequestsRow");
    expect(src).toContain("requestCountsOf(");
    expect(src).toMatch(
      /requestsEntryOf\(\{\s*receivedKeys,\s*seenKeys,\s*dismissedKeys,\s*inFolder,\s*recordsListed: requestsRecordsListed,\s*\}\)\.showsRow/,
    );
    expect(src).toContain("useMessageRequestsContext()");
    // The X records the DISMISSED set, never the seen one.
    expect(src).toMatch(/onClose=\{\(\) => \{\s*dismissReceivedRow\(\)/);
    expect(src).not.toMatch(/markReceivedSeen/);
  });

  it("Friends has no row: the Requests page is the one place", () => {
    const src = code("features/friends/screens/FriendsScreen.tsx");
    expect(src).not.toMatch(/RequestsRow|requestsEntry|ListHeaderComponent/);
  });

  it("the row is closable: an X beside the tap target, never inside it", () => {
    // The card is the shared ClosableCard; the row hands it its onClose.
    expect(code("features/chats/components/RequestsRow/RequestsRow.tsx")).toContain(
      "onClose={onClose}",
    );
    const row = code("ui/ClosableCard/ClosableCard.tsx");
    expect(row).toContain("onPress={onClose}");
    expect(row).toContain('name="xmark"');
    // Two sibling Pressables in a View: closing cannot also open the page.
    expect(row).toMatch(
      /<View style=\{\[styles\.row[\s\S]*<\/Pressable>\s*<Pressable[\s\S]*onPress=\{onClose\}/,
    );
  });

  it("the row is as wide as the trial banner, and taller than before", () => {
    // By design: the same width and shape as ExpiryBanner.
    const styles = code("ui/ClosableCard/ClosableCard.styles.ts");
    const trial = code("features/subscription/components/ExpiryBanner.tsx");
    for (const rule of ["marginHorizontal: 12", "borderRadius: 12", "borderWidth: 1"]) {
      expect(trial).toContain(rule);
      expect(styles).toContain(rule);
    }
    expect(styles).toMatch(/minHeight: 64/);
  });

  it.each(SCREENS)("%s has neither of the old banners", rel => {
    const src = code(rel);
    expect(src).not.toMatch(/MessageRequestsBanner|SentRequestsBanner|showsRequestsBanner/);
  });

  it("the banners, the sent-requests screen and its route are deleted", () => {
    for (const gone of [
      "features/chats/components/MessageRequestsBanner",
      "features/chats/components/SentRequestsBanner",
      "features/chats/screens/SentRequestsScreen.tsx",
      "features/chats/screens/SentRequestsScreen.styles.ts",
      "app/sent-requests.tsx",
    ]) {
      expect(fs.existsSync(path.join(SRC, gone))).toBe(false);
    }
    const stray: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.tsx?$/.test(e.name) &&
          /sent-requests|SentRequestsScreen/.test(fs.readFileSync(p, "utf8"))
        ) {
          stray.push(path.relative(SRC, p));
        }
      }
    };
    walk(SRC);
    expect(stray).toEqual([]);
  });

  it("the row opens the requests screen", () => {
    expect(code("features/chats/components/RequestsRow/RequestsRow.tsx")).toContain(
      'router.push("/message-requests")',
    );
  });
});

describe("the plus menu", () => {
  const layout = code("app/(tabs)/_layout.tsx");

  it("offers Requests on Friends only, with the unseen count", () => {
    // Chats has the Requests row on its list instead.
    expect(
      layout.match(
        /requestsAction\(requestsWaiting, \(\) => router\.push\("\/message-requests"\)\)/g,
      ),
    ).toHaveLength(1);
    // The count is the shared context's, not a store or a poll of the layout's
    // own, and it is `requestsEntryOf`'s: the answer the Chats row reads.
    expect(layout).toContain(
      "const { receivedKeys, seenKeys, dismissedKeys, recordsListed } = useMessageRequestsContext();",
    );
    expect(layout).toMatch(/const \{ unseen: requestsWaiting \} = requestsEntryOf\(\{/);
  });

  it("the menu offers it on Friends, and no other screen: Chats has the row", () => {
    const chats = layout.slice(layout.indexOf("chats: ["), layout.indexOf("friends: ["));
    const friends = layout.slice(layout.indexOf("friends: ["), layout.indexOf("calls: ["));
    const rest = layout.slice(layout.indexOf("calls: ["));
    expect(chats).not.toContain("requestsAction(");
    expect(friends).toContain("requestsAction(");
    expect(rest).not.toContain("requestsAction(");
  });

  it("the button draws the badge from its actions, over the circle, without touching it", () => {
    const button = code("ui/UniversalActionButton/UniversalActionButton.tsx");
    expect(button).toContain("actionsBadgeText(currentActions)");
    expect(button).toContain('pointerEvents="none"');
  });
});

describe("every action is still reachable", () => {
  const screen = code("features/chats/screens/MessageRequestsScreen.tsx");

  it("opening the requests screen records the seen set, once the lists are read", () => {
    expect(screen).toContain("useMessageRequestsContext()");
    expect(screen).toMatch(
      /if \(!resolved \|\| requestsSeenIsCurrent\(receivedKeys, seenKeys\)\) return;\s*markReceivedSeen\(\)/,
    );
  });

  it("the requests screen carries accept, decline, block, approve, reject and cancel", () => {
    for (const fn of [
      "acceptDirectRequest",
      "declineDirectRequest",
      "blockDirectRequest",
      "acceptGroupRequest",
      "declineGroupRequest",
      "blockGroupRequest",
      "approveJoinRequest",
      "rejectJoinRequest",
      "cancelSentRequest",
    ]) {
      expect(screen).toContain(fn);
    }
    expect(screen).toContain("<SentRequestCard");
  });

  it("it counts the sent ones, so a screen holding only sent requests stays open", () => {
    expect(screen).toMatch(/incomingJoinRequests\.length \+\s*pendingSentRequests\.length/);
  });

  it("a request push still opens the requests screen, untouched", () => {
    for (const type of ["message_request", "group_invitation"]) {
      expect(resolvePushTapRoute({ type, conversationId: "c1" })).toBe("/message-requests");
    }
  });
});

describe("no white text on a coloured surface", () => {
  it.each([
    "features/chats/components/RequestsRow/RequestsRow.tsx",
    "ui/ClosableCard/ClosableCard.tsx",
    "ui/ClosableCard/ClosableCard.styles.ts",
    "ui/UniversalActionButton/UniversalActionButton.styles.ts",
    "ui/UniversalActionButton/ActionPopupMenu.styles.ts",
  ])("%s writes no white", rel => {
    expect(code(rel)).not.toMatch(/#fff\b|#ffffff|"white"|rgba\(255, 255, 255, 1\)/i);
  });

  it("the badges set their digits in the theme's background colour", () => {
    const button = code("ui/UniversalActionButton/UniversalActionButton.styles.ts");
    const popup = code("ui/UniversalActionButton/ActionPopupMenu.styles.ts");
    expect(button).toMatch(/badgeText:\s*{[^}]*color: theme\.colors\.background/);
    expect(popup).toMatch(/actionBadgeText:\s*{[^}]*color: theme\.colors\.background/);
  });
});

describe("nothing of the row is drawn before the account's records are listed", () => {
  it("requestsEntryOf draws no row and no badge before the listing", () => {
    const input = {
      receivedKeys: ["direct:a"],
      seenKeys: new Set<string>(),
      dismissedKeys: new Set<string>(),
      inFolder: false,
    };
    // MUTATION (the gate dropped): a linked device flashes a row the account already closed.
    expect(requestsEntryOf({ ...input, recordsListed: false })).toEqual({
      unseen: 0,
      showsRow: false,
    });
    expect(requestsEntryOf({ ...input, recordsListed: true })).toEqual({
      unseen: 1,
      showsRow: true,
    });
  });

  it("the live hook: no row and no badge until the listing commits, then the closed set holds", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    const db = fakeInfra({ direct: ["d1", "d2"], group: [], sent: [], join: [] });
    db.sqlite.raw.prepare(`DELETE FROM account_records_listed`).run();
    // The account closed the row over d1 on another device; this device has not listed yet.
    db.sqlite.raw.prepare(`INSERT INTO requests_dismissed VALUES ('me', 'direct:d1', 't')`).run();
    const m = await mountOn(db);
    // MUTATION (the hook's recordsListed always true): the row and a badge of 2 are drawn.
    expect(m.drawn()).toMatchObject({ rowShown: false, badge: null });
    // The listing commits; its emit reads again (the d2 request is outside the closed set).
    db.sqlite.raw.prepare(`INSERT INTO account_records_listed (id, listed_ms) VALUES (1, 2)`).run();
    await act(async () => {
      db.infra.emitter.emit(ACCOUNT_RECORDS_LISTED);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // MUTATION (not subscribed to the listing): the row stays undrawn for good.
    expect(m.drawn()).toMatchObject({ rowShown: true, badge: "2" });
    await act(async () => m.root.unmount());
    // Cleared inside act: a root an earlier case left mounted may still hear the infra change.
    await act(async () => setLocalFirstInfra(null));
    for (const opened_ of opened.splice(0)) opened_.close();
  });

  it("ChatsScreen and the tab layout hand the hook's recordsListed to requestsEntryOf", () => {
    const root = path.join(__dirname, "..", "..", "src");
    const chats = fs.readFileSync(
      path.join(root, "features/chats/screens/ChatsScreen.tsx"),
      "utf8",
    );
    const tabs = fs.readFileSync(path.join(root, "app/(tabs)/_layout.tsx"), "utf8");
    expect(chats).toMatch(/recordsListed: requestsRecordsListed,\s*\}\)\.showsRow/);
    expect(tabs).toMatch(/inFolder: false,\s*recordsListed,\s*\}\)/);
  });
});
