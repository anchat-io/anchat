/**
 * Harness for running EVERY apply handler against recording fakes.
 *
 * Why a harness instead of ~60 hand-written tests: a test written by reading a
 * handler and asserting the calls it makes ("upsertFromSync received these 16
 * fields") is the source in a second syntax. Change the handler, change the
 * test, always green — it protects nothing, and it freezes today's bugs as
 * expected behaviour.
 *
 * What IS worth pinning across all of them are the structural invariants — the
 * ones that hold regardless of what a given handler does, and that break
 * silently when someone adds handler 61 by copy-pasting the wrong template:
 *
 *   1. every write goes through the passed `tx` (not a captured db handle),
 *      or the SyncEngine's apply-then-advance-cursor atomicity is void
 *   2. a failure propagates — swallowing it advances the cursor past an event
 *      that never applied, which loses it permanently
 *   3. applying the same event twice is indistinguishable from applying it once
 *      (pubsub is at-least-once; Orama delivers some wakes literally twice)
 *
 * Per-handler behaviour is asserted separately, and only where a shipped bug
 * says what the behaviour must be.
 */
import type { Tx } from "@/infrastructure/db/types";
import { subscriptionLine } from "./subscriptionLine";

export type Call = { target: string; method: string; args: unknown[] };

/**
 * Deps stand-in. Any `deps.someRepo.someMethod(...)` resolves to a recording
 * async fn, so a handler runs to completion without naming its dependencies
 * up front — which is what makes covering all ~60 tractable.
 *
 * Return values are deliberately permissive: `undefined` for scalars, and the
 * handlers that branch on a lookup get their shape from `returns`.
 */
export function makeDeps(
  returns: Record<string, unknown> = {},
  opts: { lookupRow?: unknown } = {},
) {
  const calls: Call[] = [];
  const repoCache = new Map<string, unknown>();
  // Read-then-write handlers (`const existing = await repo.find(...); if
  // (existing) await repo.delete(...)`) do nothing at all when the lookup comes
  // back empty. Opt into a found row so the write half actually runs.
  const isLookup = (m: string) => /^(find|get|load|query|list|count|exists)/i.test(m);

  // The proxy target is a FUNCTION, not an object: some deps are plain callables
  // (`deps.selfUserId()`) rather than repos, and a non-callable proxy throws
  // "is not a function" on those. A callable target serves both shapes.
  const makeRepo = (target: string) =>
    new Proxy(function () {} as never, {
      apply(_t, _this, args: unknown[]) {
        calls.push({ target, method: "()", args });
        return target in returns ? returns[target] : "user-1";
      },
      get(_t, method: string) {
        if (method === "then") return undefined; // never look thenable
        return (...args: unknown[]) => {
          calls.push({ target, method, args });
          const key = `${target}.${method}`;
          if (key in returns) return Promise.resolve(returns[key]);
          if (opts.lookupRow !== undefined && isLookup(method)) {
            return Promise.resolve(opts.lookupRow);
          }
          return Promise.resolve(undefined);
        };
      },
    });

  const deps = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === "then") return undefined;
        if (!repoCache.has(prop)) repoCache.set(prop, makeRepo(prop));
        return repoCache.get(prop);
      },
    },
  );

  return { deps, calls };
}

export type FakeTx = Tx & {
  executed: { sql: string; args: readonly unknown[] }[];
  emitted: { topic: string; payload?: unknown }[];
};

/**
 * Recording transaction. `get`/`getAll` answer from `rows` keyed by a substring
 * of the SQL, defaulting to "no such row" — the common case for a fresh device
 * receiving an event for the first time.
 */
export function makeTx(rows: Record<string, unknown> = {}): FakeTx {
  const executed: { sql: string; args: readonly unknown[] }[] = [];
  const emitted: { topic: string; payload?: unknown }[] = [];
  const lookup = (sql: string) => {
    for (const [frag, val] of Object.entries(rows)) if (sql.includes(frag)) return val;
    return undefined;
  };
  return {
    executed,
    emitted,
    get: async (sql: string) => (lookup(sql) as never) ?? null,
    getAll: async (sql: string) => (lookup(sql) as never[]) ?? [],
    execute: async (sql: string, args: readonly unknown[] = []) => {
      executed.push({ sql, args });
      return { rowsAffected: 1 } as never;
    },
    emit: (topic: string, payload?: unknown) => void emitted.push({ topic, payload }),
  } as FakeTx;
}

/** A SyncEvent with every field a handler might read off the envelope. */
export function makeEvent(over: Record<string, unknown> = {}) {
  return {
    topic: "conversation/conv-1",
    seq: 42,
    type: "message.new",
    // epoch millis, NOT an ISO string: the server writes oh.NowMillis() and
    // WireEvent types it `number` (types.ts:44). Handlers do Number(ms) on it.
    server_timestamp: 1767225600000,
    ...over,
  } as never;
}

/**
 * Superset payload. Individual handlers read a subset; supplying every field
 * any of them might need lets one table drive all of them. Values are shaped
 * like the real wire (ids are strings, timestamps ISO) so a handler that
 * string-parses does not get an unrepresentative value.
 */
export function makeData(over: Record<string, unknown> = {}) {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    user_id: "user-1",
    users: [],
    sender_id: "user-1",
    actor_user_id: "user-1",
    target_user_id: "user-2",
    owner_user_id: "user-1",
    initiator_user_id: "user-1",
    blocked_user_id: "user-2",
    conversation_id: "conv-1",
    parent_group_id: null,
    message_id: "msg-1",
    message_ids: ["msg-1"],
    room_id: "room-1",
    call_id: "call-1",
    space_id: "space-1",
    request_id: "req-1",
    notification_id: "notif-1",
    device_id: "dev-1",
    wallet_address: "So11111111111111111111111111111111111111112",
    chain: "solana",
    key_id: "key-1",
    key_version: 1,
    encrypted_key: "enc-key",
    encrypted_keys: [{ user_id: "user-2", encrypted_key: "enc", key_version: 1 }],
    shares: [{ user_id: "user-2", encrypted_key: "enc", key_version: 1 }],
    encrypted_content: "ciphertext",
    content_type: "TEXT",
    encryption_version: 3,
    metadata: null,
    emoji: "👍",
    reaction_id: "react-1",
    status: "ONLINE",
    type: "DIRECT",
    // Guard fields. Every handler opens with `if (!x || !y) return`, so a
    // payload missing one of these silently exercises nothing — the handler
    // returns and the contract tests below pass vacuously. Each name here was
    // added because a handler was observed doing exactly that.
    action: "start",
    // The membership a privacy exception belongs to.
    member_seq: 1,
    // The moment a call history clear reached.
    cleared_before: now,
    // The overrides a background clear-all cleared.
    conversation_ids: ["conv-1"],
    // A pair's block: its blocker, when, and the event version
    // since a block became the state of a pair — the handlers apply nothing older.
    v: 3,
    blocker_user_id: "user-1",
    blocked_at: now,
    topic: "presence/u/user-1",
    key: "user-1",
    host_user_id: "user-1",
    new_owner_user_id: "user-2",
    old_owner_user_id: "user-1",
    last_read_message_id: "msg-1",
    last_delivered_message_id: "msg-1",
    last_seen_reaction_at: now,
    last_seen_mention_at: now,
    // The ephemeral handlers decode this with atob + JSON.parse; an absent or
    // malformed value makes them log and return without touching anything.
    payload: Buffer.from(
      JSON.stringify({ user_id: "user-1", status: "ONLINE", last_seen: now }),
    ).toString("base64"),
    // Collection fields must be NON-EMPTY. A handler that loops over an empty
    // array does nothing at all and every contract assertion below holds
    // vacuously — the failure mode this whole file exists to avoid.
    user_profiles: [
      {
        user_id: "user-2",
        username: "someone",
        display_name: "Someone",
      },
    ],
    // `subscription.switched` (the development tier switch) carries every row
    // its commit wrote, each a whole entitlement line.
    rows: [{ ...subscriptionLine({ user_id: "user-1", tier: "VIP", source: "ADMIN" }) }],
    // `subscription.test_tier` (the development tier switch's test tier):
    // FREE (`tier` below) has no end.
    until: null,
    // `preferences.updated` carries the owner's tier and nothing else.
    preferences: '{"nft_collection_type":"VIP"}',
    name: "Name",
    username: "someone",
    slug: "a-slug",
    title: "Title",
    body: "Body",
    reason: "explicit",
    role: "MEMBER",
    participants: [
      {
        participant_id: "part-1",
        conversation_id: "conv-1",
        user_id: "user-2",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        joined_at: now,
      },
    ],
    participant_ids: ["user-1"],
    members: [{ user_id: "user-2", role: "MEMBER" }],
    is_admin: false,
    is_incognito: false,
    is_active: true,
    notifications_enabled: true,
    muted: false,
    pinned: false,
    is_typing: false,
    seq: 42,
    server_seq: 42,
    last_seq: 42,
    cursor_seq: 42,
    tier: "FREE",
    stealth_code: "ABC123",
    background_id: "bg-1",
    attachment_id: "att-1",
    file_id: "0123456789abcdef0123456789abcdef",
    size_bytes: 1024,
    mime_type: "image/jpeg",
    sent_at: now,
    created_at: now,
    updated_at: now,
    edited_at: null,
    deleted_at: null,
    started_at: now,
    ended_at: now,
    // Spaces (space.*): the seat and the moderation fields each handler guards on.
    host_tier: "PREMIUM",
    seat_key: "seat-1",
    joined_at: now,
    left_at: now,
    hand_raised_at: now,
    hand_changed_at: now,
    stage_changed_at: now,
    by_user_id: "user-1",
    changed_at: now,
    kicked_at: now,
    last_seen: now,
    expires_at: null,
    server_timestamp: 1767225600000,
    ...over,
  } as Record<string, unknown>;
}
