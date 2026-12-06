/**
 * Structural contract, enforced on EVERY apply handler.
 *
 * Not one test per handler. A test that reads a handler and asserts the calls it
 * makes ("upsertFromSync received these 16 fields") is the source in a second
 * syntax: change the handler, change the test, always green. It also freezes
 * today's bugs as expected behaviour.
 *
 * What IS worth enforcing across all of them are the invariants that hold no
 * matter what a given handler does, and that break silently when handler N+1 is
 * added from the wrong template. The handler list is DISCOVERED from the modules
 * rather than hard-coded, so a new one is covered the moment it is exported —
 * there is no list to forget to update.
 *
 * THE FIRST TEST IS THE IMPORTANT ONE. Every handler opens with a guard
 * (`if (!conversationId || !userId) return`) or loops over a collection. Feed it
 * a payload missing one field and it returns having done nothing — and then all
 * three assertions below hold vacuously. A suite of 180 green vacuous tests is
 * worse than no suite: it reports coverage it does not have. So each handler
 * must first PROVE it did something before its invariants are checked.
 */
import * as messages from "@/infrastructure/sync/applyHandlers/messages";
import * as conversations from "@/infrastructure/sync/applyHandlers/conversations";
import * as groupsRooms from "@/infrastructure/sync/applyHandlers/groupsRooms";
import * as account from "@/infrastructure/sync/applyHandlers/account";
import * as requestsBlocks from "@/infrastructure/sync/applyHandlers/requestsBlocks";
import * as settingsBackground from "@/infrastructure/sync/applyHandlers/settingsBackground";
import * as spaces from "@/infrastructure/sync/applyHandlers/spaces";
import {
  makeDeps,
  makeTx,
  makeEvent as makeEventBase,
  makeData,
  type Call,
} from "../helpers/applyHarness";
import type { Tx } from "@/infrastructure/db/types";
import { subscriptionLine } from "../helpers/subscriptionLine";

type Handler = (deps: unknown) => (d: Record<string, unknown>, tx: Tx, e: never) => Promise<void>;

const MODULES: Record<string, Record<string, unknown>> = {
  messages,
  conversations,
  groupsRooms,
  account,
  requestsBlocks,
  settingsBackground,
  spaces,
};

/**
 * `applyEmbeddedAttachments` is a shared helper, not a registered handler — it
 * takes (repo, messageId, …) rather than the (deps) => (data, tx, event) shape.
 * Excluded by name because it is the one export starting with "apply" that is
 * not one; anything added later is picked up automatically.
 */
const NOT_A_HANDLER = new Set(["applyEmbeddedAttachments"]);

/**
 * Read-then-write handlers that do nothing unless the lookup finds a row. For
 * these the fake repo answers reads with a generic row so the write half runs.
 */
const NEEDS_EXISTING_ROW = new Set<string>([]);

/**
 * Rows the transaction answers, for handlers that read through `tx` itself
 * rather than a repository. The attachment stub writes only for a message
 * stored here that names the id, so its message is given.
 */
const txRows = (name: string, conversationId = "conv-1"): Record<string, unknown> =>
  name === "applyAttachmentAdded"
    ? {
        "FROM messages WHERE message_id": {
          conversation_id: conversationId,
          metadata: JSON.stringify({ attachments: [{ attachment_id: "att-1" }] }),
        },
      }
    : name === "applyReceiptCursorAdvanced"
      ? // This account's own read asks what is left unread in the chat (`noteOwnReadLanded`): a SELECT EXISTS always answers one row.
        { "AS unread_left": { unread_left: 0 } }
      : {};

/**
 * Handlers that write NOTHING, by design, because what they carry is intent.
 *
 * An apply runs inside the transaction that advances the topic cursor, so it
 * cannot go to the network — the architecture states this and the codebase has
 * the deadlock scar to show for it. A handler whose whole job is "this
 * conversation needs a key reconcile" therefore records that and returns; the
 * settled-batch drain does the work afterwards, outside any transaction.
 *
 * They are NOT exempt from the checks below, they take a different one: the
 * write assertion becomes "it called something", which for these is the queue.
 * Exempting them outright would let a handler that returns early on a guard sit
 * here green forever, which is the exact failure the assertion exists to stop.
 */
const INTENT_ONLY = new Set([
  "applyArchiveKeySignal",
  "applyCallAnswered",
  "applySenderKeyDelivered",
]);

/**
 * Handlers whose guard compares the payload against a DEP rather than against
 * the payload alone. `makeData` gives every id as "user-1" and the default
 * stub answers `selfUserId()` with the same, so a handler that deliberately
 * ignores its own account sees "this is me" and returns — with nothing wrong
 * on either side. Point the dep somewhere else so the guard passes.
 */
const DEPS_RETURNS: Record<string, Record<string, unknown>> = {
  // roster.changed emits a DIFFERENT topic for a contact than for this account,
  // and the fixture gives every id in the event the same value it gives
  // selfUserId — so without this the handler only ever takes the self branch and
  // the contact path is never exercised.
  applyRosterChanged: { selfUserId: "someone-else" },
  // A member's purge from a conversation topic never purges this device's own
  // account: the fixture's member must be someone else.
  applyMemberPurged: { selfUserId: "someone-else" },
  // An edit of a row this device does not hold is placed only for a member who
  // may hold it; without this the fixture's edit is a newcomer's, and
  // the handler correctly does nothing.
  applyMessageEdited: { "participantRepo.mayHoldMessage": true },
  // A calls-only block tells the call stack only if it still stands after it
  // is applied: the repository must say the pair is blocked.
  applyCallUserBlocked: { "blockRepo.isStanding": true },
  // A call start is judged against when this device was listed: the
  // stub's generic answer is not a time, so give the dep a real one.
  applyCallStarted: { "ownDeviceListedRepo.findListedAt": "2026-10-01T00:00:00.000Z" },
};

const LOOKUP_ROW = {
  participant_id: "part-1",
  message_id: "msg-1",
  conversation_id: "conv-1",
  user_id: "user-2",
  role: "MEMBER",
};

const HANDLERS: { module: string; name: string; fn: Handler }[] = Object.entries(MODULES).flatMap(
  ([module, mod]) =>
    Object.entries(mod)
      .filter(([n, f]) => n.startsWith("apply") && !NOT_A_HANDLER.has(n) && typeof f === "function")
      .map(([name, fn]) => ({ module, name, fn: fn as Handler })),
);

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "debug").mockImplementation(() => {});
});

it("discovers every handler module (guards against a silently empty table)", () => {
  // A typo'd import or renamed export would otherwise shrink the table and
  // every test below would disappear rather than fail.
  // 57: call.user_blocked / call.user_unblocked left with the server's call blocks.
  // 52: the five 1:1 call handlers left, the call history being local.
  expect(HANDLERS.length).toBeGreaterThanOrEqual(52);
  expect(new Set(HANDLERS.map(h => h.module)).size).toBe(Object.keys(MODULES).length);
});

/**
 * The event each handler is fed. Space events are applied only from the
 * account's own feed (a peer-writable topic once forged them), and the stub
 * answers `selfUserId()` with "user-1".
 */
const EVENT_TOPIC: Record<string, string> = { spaces: "user/user-1/feed" };

/**
 * Fields a handler's own guard requires that the shared payload does not carry.
 * `call.hidden` states the server's moment in its data: an
 * event without it is named and writes nothing.
 */
// A line's events carry the whole line: the superset
// payload's generic `tier: "FREE"` is no line's tier.
const LINE = { ...subscriptionLine({ user_id: "user-1" }) };
const DATA_FOR: Record<string, Record<string, unknown>> = {
  applyCallHidden: { server_timestamp: 1767225600000 },
  applySubscriptionCreated: LINE,
  applySubscriptionUpdated: LINE,
};

describe.each(HANDLERS)("$module/$name", ({ module, name, fn }) => {
  const makeEvent = () => makeEventBase(EVENT_TOPIC[module] ? { topic: EVENT_TOPIC[module] } : {});
  const spawn = (returns: Record<string, unknown> = {}) =>
    makeDeps(
      { ...(DEPS_RETURNS[name] ?? {}), ...returns },
      NEEDS_EXISTING_ROW.has(name) ? { lookupRow: LOOKUP_ROW } : {},
    );

  it("actually runs — writes, executes SQL, or emits", async () => {
    const { deps, calls } = spawn();
    const tx = makeTx(txRows(name));
    await fn(deps)(makeData(DATA_FOR[name] ?? {}), tx, makeEvent());

    const did = INTENT_ONLY.has(name)
      ? calls.length
      : calls.filter(c => isWrite(c.method)).length + tx.executed.length + tx.emitted.length;
    // Zero means the payload tripped a guard and the handler returned early.
    // That is a broken TEST, not a broken handler — fix makeData (add the field
    // the guard checks) or add the handler to NEEDS_EXISTING_ROW. Never delete
    // this assertion: it is the only thing standing between this file and 180
    // green tests that execute nothing.
    expect(did).toBeGreaterThan(0);
  });

  it("routes every repository write through the transaction it was given", async () => {
    const { deps, calls } = spawn();
    const tx = makeTx(txRows(name));
    await fn(deps)(makeData(DATA_FOR[name] ?? {}), tx, makeEvent());

    // The SyncEngine applies an event and advances the cursor in ONE
    // transaction. A handler writing through a captured db handle instead of
    // `tx` lands its write outside that atomicity: the apply survives a rollback
    // that resets the cursor, or the cursor advances past a write that rolled
    // back. Both are silent.
    //
    // Reads are exempt — a lookup returning nothing is not a durability hazard,
    // and several handlers legitimately read outside the write set.
    const outsideTx = calls
      .filter((c: Call) => isWrite(c.method))
      .filter((c: Call) => !c.args.includes(tx));
    expect(outsideTx.map(c => `${c.target}.${c.method}`)).toEqual([]);
  });

  it("is idempotent: applying the same event twice does what applying it once does", async () => {
    // pubsub is at-least-once by definition, and Orama delivers some wakes
    // literally twice (~50-100ms apart). A handler whose second application
    // differs from its first double-counts, duplicates a row, or re-emits.
    // SEQUENTIALLY — the second application must run after the first has fully
    // settled. Starting both and awaiting afterwards races them: any state the
    // first would set is not yet set when the second reads it, so a handler
    // carrying module-level memory looks idempotent when it is not. (Verified:
    // adding a module-level `seen` Set to a handler passes under the parallel
    // version and fails under this one.)
    // Fresh ids: a handler holding module-level memory would already have this
    // event's ids recorded from the tests above, so BOTH applications here
    // would return early and compare equal — two empties proving nothing.
    const ids = {
      message_id: `idem-msg-${name}`,
      conversation_id: `idem-conv-${name}`,
      call_id: `idem-call-${name}`,
      request_id: `idem-req-${name}`,
      room_id: `idem-room-${name}`,
    };

    const a = await run();
    const b = await run();

    // The first application must DO something, or the comparison below is
    // between two empty transcripts and holds for any handler at all.
    expect(
      INTENT_ONLY.has(name)
        ? a.calls.length
        : a.calls.filter(c => isWrite(c.method)).length +
            a.tx.executed.length +
            a.tx.emitted.length,
    ).toBeGreaterThan(0);

    expect(shape(b.calls)).toEqual(shape(a.calls));
    expect(b.tx.executed.map(e => e.sql)).toEqual(a.tx.executed.map(e => e.sql));
    expect(b.tx.emitted.map(e => e.topic)).toEqual(a.tx.emitted.map(e => e.topic));

    async function run() {
      const { deps, calls } = spawn();
      const tx = makeTx(txRows(name, ids.conversation_id));
      await fn(deps)(makeData({ ...ids, ...(DATA_FOR[name] ?? {}) }), tx, makeEvent());
      return { calls, tx };
    }
  });

  it("propagates a repository failure instead of swallowing it", async () => {
    const { deps, calls } = spawn();
    await fn(deps)(makeData(DATA_FOR[name] ?? {}), makeTx(txRows(name)), makeEvent());
    const firstWrite = calls.find((c: Call) => isWrite(c.method));

    // Handlers that persist only through raw tx.execute have no repo call to
    // fail; their failure path is the transaction's, covered by SyncEngine's
    // "cursor does not advance when the apply throws".
    if (!firstWrite) return;

    const { deps: failing } = spawn({
      [`${firstWrite.target}.${firstWrite.method}`]: Promise.reject(new Error("repo exploded")),
    });

    // A swallowed failure is the worst outcome available here: SyncEngine reads
    // "applied fine", commits, and advances the cursor past an event that never
    // landed. The event is then unreachable — the next pull starts after it.
    await expect(
      fn(failing)(makeData(DATA_FOR[name] ?? {}), makeTx(txRows(name)), makeEvent()),
    ).rejects.toThrow();
  });
});

/** Repo methods that persist. Everything else is treated as a read. */
function isWrite(method: string): boolean {
  return /^(upsert|insert|update|delete|remove|create|set|mark|add|clear|prune|save|store|purge|advance|apply|reset|bump|increment|hide)/i.test(
    method,
  );
}

/**
 * Compare call SHAPE, not identity: `target.method` plus each argument's kind.
 * Two applications of the same event must produce the same sequence of writes;
 * comparing raw args would fail on the fake `tx` object identity alone.
 */
function shape(calls: Call[]): string[] {
  return calls.map(c => `${c.target}.${c.method}(${c.args.map(kind).join(",")})`);
}

function kind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return `array[${v.length}]`;
  return typeof v;
}
