/**
 * The real `useNotices` hook, rendered with its effects.
 *
 * Harness as in presence-lock-provider.test.ts: react-dom/client over a stub
 * container (the probe renders only null). The subscription is the one mocked
 * input; the seen repository and the emitter are fakes behind the real infra
 * singleton. Covers loading, the resolved gate, a userId switch, the refresh on
 * `notices_changed`, and a failing read (logged, never an unhandled rejection).
 */
import * as React from "react";
import { setLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { useNotices } from "@/presentation/hooks/useNotices";
import { bannerNoticesOf, subscriptionEndingKey } from "@/features/notices/notices";

jest.mock("@/infrastructure/CompositionRoot", () =>
  jest.requireActual("@/infrastructure/infraSingleton"),
);
jest.mock("@/infrastructure/logger", () => ({ logger: { error: jest.fn() } }));
import { logger } from "@/infrastructure/logger";
const mockLogger = logger as unknown as { error: jest.Mock };

const EXPIRES = "2026-11-08T00:00:00.000Z";
const mockSub: { current: Record<string, unknown> } = { current: {} };
jest.mock("@/features/subscription/hooks/useSubscription", () => ({
  useSubscription: () => mockSub.current,
}));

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

type Result = ReturnType<typeof useNotices>;
let result: Result;
let root: { render(el: React.ReactElement): void; unmount(): void };
const listFresh = jest.fn();
const listDismissedFresh = jest.fn();
const listDeletedFresh = jest.fn();
const listSystemFresh = jest.fn();
const recordsListedFresh = jest.fn();
const recordRead = jest.fn();
const recordPut = jest.fn();
let handlers: Array<() => void>;
let topics: Array<{ topic: string; h: () => void }>;

function Probe({ userId }: { userId: string }): null {
  result = useNotices(userId);
  return null;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
const mount = async (userId: string) => {
  await act(async () => root.render(React.createElement(Probe, { userId })));
  await settle();
};

function endingSoon(tierKnown = true) {
  mockSub.current = {
    subscription: {
      subscription_id: "sub-1",
      source: "PAYMENT",
      // Long past its first day: the first-day quiet does not apply.
      starts_at: "2026-01-01T00:00:00.000Z",
      expires_at: EXPIRES,
    },
    state: "ACTIVE",
    daysUntilExpiry: 5,
    tier: "PREMIUM",
    tierKnown,
  };
}
const KEY = subscriptionEndingKey("sub-1", EXPIRES);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  handlers = [];
  topics = [];
  recordsListedFresh.mockReset().mockResolvedValue(true);
  recordRead.mockReset().mockResolvedValue(null);
  recordPut.mockReset().mockResolvedValue(undefined);
  listFresh.mockReset().mockResolvedValue([]);
  listDismissedFresh.mockReset().mockResolvedValue([]);
  listDeletedFresh.mockReset().mockResolvedValue([]);
  listSystemFresh.mockReset().mockResolvedValue([]);
  mockLogger.error.mockReset();
  setLocalFirstInfra({
    // The one read the hook asks, answered from the five parts' fakes.
    noticesSeenRepo: {
      readFresh: async (u: string) => ({
        seen: await listFresh(u),
        dismissed: await listDismissedFresh(u),
        deleted: await listDeletedFresh(u),
        system: await listSystemFresh(u),
        listed: await recordsListedFresh(),
      }),
    },
    db: { runInTransaction: (fn: (tx: unknown) => Promise<unknown>) => fn({}) },
    accountRecords: { read: recordRead, put: recordPut },
    emitter: {
      on: (topic: string, h: () => void) => {
        handlers.push(h);
        topics.push({ topic, h });
        return () => {
          handlers = handlers.filter(x => x !== h);
          topics = topics.filter(x => x.h !== h);
        };
      },
    },
  } as never);
  endingSoon();
  root = createRoot(fakeContainer());
});
afterEach(async () => {
  await act(async () => root.unmount());
  setLocalFirstInfra(null);
});

describe("useNotices", () => {
  it("lists the derived notice and counts it unread once both reads have landed", async () => {
    await mount("me");
    expect(listFresh).toHaveBeenCalledWith("me");
    expect(result.resolved).toBe(true);
    expect(result.notices.map(n => n.key)).toEqual([KEY]);
    expect(result.unread).toBe(1);
  });

  it("a seen notice stays listed and is not counted", async () => {
    listFresh.mockResolvedValue([KEY]);
    await mount("me");
    expect(result.notices).toHaveLength(1);
    expect(result.unread).toBe(0);
  });

  it("is not resolved, and shows no badge, while the subscription is unknown", async () => {
    endingSoon(false);
    await mount("me");
    expect(result.resolved).toBe(false);
    expect(result.unread).toBe(0);
  });

  it("is not resolved before the seen set has been read", async () => {
    listFresh.mockReturnValue(new Promise(() => {}));
    await mount("me");
    expect(result.resolved).toBe(false);
    expect(result.unread).toBe(0);
  });

  it("a userId switch drops the first user's seen set until the second is read", async () => {
    listFresh.mockResolvedValueOnce([KEY]);
    await mount("me");
    expect(result.unread).toBe(0);
    // The second user's read is still in flight: nothing of the first may show.
    listFresh.mockReturnValueOnce(new Promise(() => {}));
    await mount("other");
    expect(listFresh).toHaveBeenLastCalledWith("other");
    expect(result.seenKeys.size).toBe(0);
    expect(result.resolved).toBe(false);
    listFresh.mockResolvedValueOnce([]);
    await mount("third");
    expect(result.unread).toBe(1);
  });

  it("re-reads the seen set on notices_changed", async () => {
    await mount("me");
    expect(result.unread).toBe(1);
    listFresh.mockResolvedValue([KEY]);
    await act(async () => handlers.forEach(h => h()));
    await settle();
    expect(result.unread).toBe(0);
  });

  it("a failing read is logged by name, kept as error, leaves the badge off, and rejects nothing", async () => {
    const unhandled = jest.fn();
    process.on("unhandledRejection", unhandled);
    listFresh.mockRejectedValue(new Error("db gone"));
    await mount("me");
    process.off("unhandledRejection", unhandled);
    expect(mockLogger.error).toHaveBeenCalledWith(
      "[Notices] notices.seen_read_failed",
      expect.objectContaining({ err: expect.any(Error) }),
    );
    expect(result.error?.message).toBe("db gone");
    expect(result.resolved).toBe(false);
    expect(result.unread).toBe(0);
    expect(unhandled).not.toHaveBeenCalled();
  });

  // AnChat's own notices are listed beside the derived one, counted
  // unread by their own key, and re-read on notices_changed.
  const systemRow = (over: Record<string, unknown> = {}) => ({
    user_id: "me",
    notice_id: "n-1",
    title: "Maintenance",
    body: "Tonight.",
    action: null,
    published_at: Date.now() - 1000,
    expires_at: Date.now() + 60_000,
    withdrawn_at: null,
    ...over,
  });

  it("lists AnChat's notices to the account after the derived one, each unread by its own key", async () => {
    listSystemFresh.mockResolvedValue([systemRow()]);
    await mount("me");
    expect(listSystemFresh).toHaveBeenCalledWith("me");
    expect(result.notices.map(n => n.key)).toEqual([KEY, "system:n-1"]);
    expect(result.unread).toBe(2);
  });

  it("a withdrawal that lands drops the notice at the next notices_changed", async () => {
    listSystemFresh.mockResolvedValue([systemRow()]);
    await mount("me");
    expect(result.notices).toHaveLength(2);
    listSystemFresh.mockResolvedValue([systemRow({ withdrawn_at: Date.now() })]);
    await act(async () => handlers.forEach(h => h()));
    await settle();
    // MUTATION: the system rows read once, at mount — a withdrawal never shows.
    expect(result.notices.map(n => n.key)).toEqual([KEY]);
  });

  it("is not resolved before the account's notices have been read", async () => {
    listSystemFresh.mockReturnValue(new Promise(() => {}));
    await mount("me");
    // MUTATION: resolved before the read — the page records a seen set without them.
    expect(result.resolved).toBe(false);
  });

  // "Delete all". The hook leaves the deleted keys out of
  // the one answer the list, the Chats banner and the badge are read from.
  it("a deleted notice leaves the list, the banner set and the unread count; a new key shows", async () => {
    listSystemFresh.mockResolvedValue([systemRow()]);
    listDeletedFresh.mockResolvedValue([KEY, "system:n-1"]);
    await mount("me");
    expect(listDeletedFresh).toHaveBeenCalledWith("me");
    // MUTATION: the filter dropped from the memo — both notices come back.
    expect(result.notices).toEqual([]);
    expect(result.unread).toBe(0);
    expect(
      bannerNoticesOf({
        notices: result.notices,
        dismissedKeys: new Set(),
        seenKeys: new Set(),
        inFolder: false,
      }),
    ).toEqual([]);
    // A new system notice (a new id, so a new key) is not hidden.
    listSystemFresh.mockResolvedValue([systemRow(), systemRow({ notice_id: "n-2" })]);
    await act(async () => handlers.forEach(h => h()));
    await settle();
    expect(result.notices.map(n => n.key)).toEqual(["system:n-2"]);
    expect(result.unread).toBe(1);
  });

  it("lists nothing before the deleted set has been read", async () => {
    listDeletedFresh.mockReturnValue(new Promise(() => {}));
    await mount("me");
    // MUTATION: listing before the read — a deleted notice flashes back.
    expect(result.notices).toEqual([]);
    expect(result.resolved).toBe(false);
  });

  // "seen" is the account's record. Before this device holds the
  // account's records, an empty seen set is not "nothing seen".
  it("is not resolved, and shows no badge, until the account's records are listed; then reads again", async () => {
    recordsListedFresh.mockResolvedValue(false);
    listSystemFresh.mockResolvedValue([systemRow()]);
    await mount("me");
    // MUTATION (resolved without the listing): the linked XR's badge counts 2 seen notices.
    expect(result.resolved).toBe(false);
    expect(result.unread).toBe(0);
    // Nothing is listed either — an empty deleted set before the listing is not
    // "nothing deleted". MUTATION (the deleted keys used before the listing): a notice deleted
    // on another device flashes on a linked one.
    expect(result.notices).toEqual([]);
    recordsListedFresh.mockResolvedValue(true);
    listFresh.mockResolvedValue([KEY, "system:n-1"]);
    // MUTATION (not subscribed to the listing): resolved stays false for good.
    await act(async () =>
      topics.filter(t => t.topic === "account_records_listed").forEach(t => t.h()),
    );
    await settle();
    expect(result.resolved).toBe(true);
    expect(result.unread).toBe(0);
    expect(result.notices.map(n => n.key)).toEqual([KEY, "system:n-1"]);
    expect(recordPut).not.toHaveBeenCalled();
  });

  // A close and a delete are the account's `notices-closed` record.
  it("the banner close puts the banner-kind notices in the record's dismissed list", async () => {
    listSystemFresh.mockResolvedValue([systemRow()]);
    await mount("me");
    await act(async () => void (await result.dismissBanners()));
    expect(recordPut).toHaveBeenCalledTimes(1);
    const [kind, key, body] = recordPut.mock.calls[0];
    expect([kind, key]).toEqual(["notices-closed", "self"]);
    // The derived notice is a paid subscription's: listed, not a banner, so not closed.
    const b = body as { deleted: unknown[]; dismissed: Array<{ key: string; until: number }> };
    expect(b.deleted).toEqual([]);
    expect(b.dismissed.map(e => e.key)).toEqual(["system:n-1"]);
  });

  it("Delete all puts every listed notice in the record's deleted list, in one put", async () => {
    listSystemFresh.mockResolvedValue([systemRow(), systemRow({ notice_id: "n-2" })]);
    recordRead.mockResolvedValue({
      deleted: [],
      dismissed: [{ key: "system:x", until: Date.now() + 60_000 }],
    });
    await mount("me");
    await act(async () => void (await result.deleteAllListed()));
    expect(recordPut).toHaveBeenCalledTimes(1);
    const [kind, , body] = recordPut.mock.calls[0];
    expect(kind).toBe("notices-closed");
    const b = body as { deleted: Array<{ key: string }>; dismissed: Array<{ key: string }> };
    // The derived notice ended on EXPIRES, more than a day ago on the wall clock: not kept.
    expect(b.deleted.map(e => e.key)).toEqual(["system:n-1", "system:n-2"]);
    // MUTATION (the put replaces the body): another device's banner close is lost.
    expect(b.dismissed.map(e => e.key)).toEqual(["system:x"]);
  });

  it("marking the listed notices seen puts them in the account's record, the held marks kept", async () => {
    listSystemFresh.mockResolvedValue([
      systemRow(),
      systemRow({ notice_id: "n-gone", withdrawn_at: Date.now() }),
    ]);
    recordRead.mockResolvedValue({
      seen: [{ key: "system:n-gone", until: Date.now() + 60_000 }],
    });
    await mount("me");
    await act(async () => result.markShownSeen());
    expect(recordPut).toHaveBeenCalledTimes(1);
    const [kind, key, body] = recordPut.mock.calls[0];
    expect([kind, key]).toEqual(["notices-seen", "self"]);
    // The fixture's derived notice ends on EXPIRES, past on the wall clock: its mark is not kept.
    // MUTATION (withdrawn marks dropped again): "system:n-gone" leaves this copy, and the union
    // brings it back from a sibling's — a filter that never converges. Its bound drops it.
    expect((body as { seen: Array<{ key: string }> }).seen.map(e => e.key)).toEqual([
      "system:n-1",
      "system:n-gone",
    ]);
  });

  it("the hook writes nothing by itself: no carry of this phone's own marks into the record", async () => {
    // A listed device that holds no record and has notices_seen rows of its own.
    recordsListedFresh.mockResolvedValue(true);
    listFresh.mockResolvedValue(["system:n-1"]);
    listSystemFresh.mockResolvedValue([systemRow()]);
    await mount("me");
    await act(async () => handlers.forEach(h => h()));
    await settle();
    // MUTATION (the carry effect back): a put from a render effect.
    expect(recordPut).not.toHaveBeenCalled();
    expect(recordRead).not.toHaveBeenCalled();
  });
});
