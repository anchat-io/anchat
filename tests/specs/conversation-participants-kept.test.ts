/**
 * A conversation's reload keeps the participants that did not change.
 *
 * Every message row takes `participants` from `useConversation`. Each load (a
 * read receipt, a presence or profile change, a meta change) built a new list
 * of new participant objects, so every memoised row drew again with nothing
 * changed. A load now keeps each participant whose every field is equal, the
 * list when every member is the same object in the same place, and the roles
 * map when it holds the same roles — and a change to any field still shows.
 *
 * The REAL `useConversation` (react-dom/client over a stub container, as
 * chat-message-jump-scroll.test.ts does), over a fake database that answers its
 * one read with the rows given here, reloaded through its own
 * `participants_changed` subscription.
 */
import * as React from "react";

type Row = Record<string, unknown>;
let rows: Row[] = [];
const listeners = new Map<string, Set<() => void>>();
const mockInfra = {
  db: { getAll: async () => rows.map(row => ({ ...row })) },
  emitter: {
    on(event: string, fn: () => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => set.delete(fn);
    },
  },
};
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => mockInfra,
  tryGetLocalFirstInfra: () => mockInfra,
  subscribeInfraChange: () => () => undefined,
}));

import {
  useConversation,
  clearConversationHeaderCache,
} from "@/presentation/hooks/useConversation";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;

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

const CONVERSATION = {
  conversation_id: "g1",
  conversation_type: "GROUP",
  conversation_status: null,
  name: "Group",
  description: null,
  avatar_url: null,
  created_by: "me",
  max_participants: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  last_message_at: null,
  encryption_version: 2,
  settings: null,
  is_public: 0,
  slug: null,
  public_avatar_cid: null,
  public_description: null,
  join_allowed_tiers: null,
  screenshot_block_enabled: 0,
  member_list_hidden: 0,
  background_id: null,
};

function member(id: string, role: string): Row {
  return {
    ...CONVERSATION,
    user_id: id,
    username: `${id}-name`,
    display_name: `${id} display`,
    bio: "bio",
    profile_picture_url: "pic",
    avatar_encryption_key: "key",
    user_created_at: "2026-11-01T00:00:00Z",
    user_updated_at: "2026-11-02T00:00:00Z",
    last_seen: "2026-12-20T10:00:00Z",
    is_active: 1,
    status: "OFFLINE",
    ghost_trail_enabled: 0,
    profile_state: null,
    profile_version: 3,
    profile_tier: 1,
    handle_verified_for: null,
    ghost_trail_exempt: 0,
    user_screenshot_block_enabled: 0,
    acceptance_status: "ACCEPTED",
    role,
    invited_by: null,
    requested_by: null,
    participant_user_id: id,
  };
}

// Each column a participant is built from, a value that differs from member(),
// and the field and value the participant then shows.
const CHANGES: [string, unknown, string, unknown][] = [
  ["username", "renamed", "username", "renamed"],
  ["display_name", "Renamed", "display_name", "Renamed"],
  ["bio", "other bio", "bio", "other bio"],
  ["profile_picture_url", "other pic", "profile_picture_url", "other pic"],
  ["avatar_encryption_key", "other key", "avatar_encryption_key", "other key"],
  ["user_created_at", "2026-11-05T00:00:00Z", "created_at", "2026-11-05T00:00:00Z"],
  ["user_updated_at", "2026-11-06T00:00:00Z", "updated_at", "2026-11-06T00:00:00Z"],
  ["last_seen", "2026-12-20T11:00:00Z", "last_seen", "2026-12-20T11:00:00Z"],
  ["is_active", 0, "is_active", false],
  ["status", "ONLINE", "status", "ONLINE"],
  ["ghost_trail_enabled", 1, "ghost_trail_enabled", true],
  ["profile_state", "withheld", "profile_state", "withheld"],
  ["profile_version", 4, "profile_version", 4],
  ["profile_tier", 2, "profile_tier", 2],
  ["handle_verified_for", "handle", "handle_verified_for", "handle"],
  ["ghost_trail_exempt", 1, "ghost_trail_exempt", true],
  ["user_screenshot_block_enabled", 1, "screenshot_block_enabled", 1],
];

type Hook = ReturnType<typeof useConversation>;
let hook: Hook;
let root: { render(el: React.ReactElement): void; unmount(): void };

function Probe(): null {
  hook = useConversation({ conversationId: "g1", userId: "me" });
  return null;
}

async function reload(): Promise<void> {
  await act(async () => {
    for (const fn of listeners.get("participants_changed:g1") ?? []) fn();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  clearConversationHeaderCache();
  listeners.clear();
  rows = [member("me", "OWNER"), member("u2", "MEMBER"), member("u3", "ADMIN")];
  root = createRoot(fakeContainer());
  await act(async () => {
    root.render(React.createElement(Probe));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(hook.participants.map(p => p.user_id)).toEqual(["me", "u2", "u3"]);
});

afterEach(async () => {
  await act(() => root.unmount());
});

describe("a reload keeps the participants that did not change", () => {
  it("an equal read keeps the list, each participant and the roles", async () => {
    const before = hook;
    await reload();
    // MUTATION: the list set as read — a new list of new objects on every load.
    expect(hook.participants).toBe(before.participants);
    expect(hook.participants[1]).toBe(before.participants[1]);
    // MUTATION: the roles set as read.
    expect(hook.participantRoles).toBe(before.participantRoles);
  });

  it.each(CHANGES)(
    "a change to %s is a new participant and a new list",
    async (column, value, field, shown) => {
      const before = hook;
      rows = rows.map(row => (row.user_id === "u2" ? { ...row, [column]: value } : row));
      await reload();
      // MUTATION: a field left out of the comparison — the change never shows.
      expect(hook.participants).not.toBe(before.participants);
      expect(hook.participants[1]).not.toBe(before.participants[1]);
      expect((hook.participants[1] as unknown as Record<string, unknown>)[field]).toBe(shown);
      // The ones that did not change stay as they were.
      expect(hook.participants[0]).toBe(before.participants[0]);
      expect(hook.participants[2]).toBe(before.participants[2]);
      expect(hook.participantRoles).toBe(before.participantRoles);
    },
  );

  it("a new order is a new list of the same participants", async () => {
    const before = hook;
    rows = [rows[0], rows[2], rows[1]];
    await reload();
    expect(hook.participants).not.toBe(before.participants);
    expect(hook.participants.map(p => p.user_id)).toEqual(["me", "u3", "u2"]);
    expect(hook.participants[1]).toBe(before.participants[2]);
    expect(hook.participants[2]).toBe(before.participants[1]);
  });

  it("a member who left is a shorter list", async () => {
    const before = hook;
    rows = rows.slice(0, 2);
    await reload();
    expect(hook.participants).not.toBe(before.participants);
    expect(hook.participants.map(p => p.user_id)).toEqual(["me", "u2"]);
    expect(hook.participants[1]).toBe(before.participants[1]);
    expect(hook.participantRoles).not.toBe(before.participantRoles);
    expect([...hook.participantRoles]).toEqual([
      ["me", "OWNER"],
      ["u2", "MEMBER"],
    ]);
  });

  it("a changed role is a new roles map, the participants kept", async () => {
    const before = hook;
    rows = rows.map(row => (row.user_id === "u2" ? { ...row, role: "ADMIN" } : row));
    await reload();
    // MUTATION: roles compared by size alone — a promotion never shows.
    expect(hook.participantRoles).not.toBe(before.participantRoles);
    expect(hook.participantRoles.get("u2")).toBe("ADMIN");
    expect(hook.participants).toBe(before.participants);
  });
});
