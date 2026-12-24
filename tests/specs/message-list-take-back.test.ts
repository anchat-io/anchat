/**
 * A message taken back before it left the device leaves the chat list entirely.
 *
 * The bug (device): offline, a text was sent and then deleted before it
 * left (the take-back). The row and its outbox job were gone, nothing
 * was sent after reconnect — but the list kept an EMPTY SPACE where the bubble
 * had been, until the chat was left and re-entered.
 *
 * Why: the list is `dbMessages ∪ placeholders`. A placeholder is hidden by its
 * row (same id) and pruned when a read sees that row. A take-back deletes the
 * row outright; when the patch for the insert reads AFTER that, it finds
 * nothing, no read ever carries the id, the placeholder is never pruned, and —
 * the DB set no longer holding the id — the merge stops hiding it. It stays
 * as the bubble the delete animation has already faded out. Proven on the real
 * hook (react-test-renderer over real SQLite) before this spec was written; the
 * hook cannot be rendered in this suite, so the cases here drive the pure
 * transitions it is built from, and one case pins that the hook uses both.
 *
 * RULE FOR THIS FILE: every case traces to the behaviour described above.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  dropById,
  mergeOptimistic,
  spliceById,
  withDb,
  withPlaceholders,
  withoutMessage,
  withoutMessages,
  withoutPlaceholders,
  type ListState,
} from "@/presentation/hooks/messageListState";
import type { DecryptedMessage } from "@/presentation/hooks/useMessages.types";

const CONV = "conv-1";
const OTHER_CONV = "conv-2";

type Row = DecryptedMessage & { message_id: string };

function msg(id: string, sentAt: string, over: Partial<DecryptedMessage> = {}): Row {
  return {
    message_id: id,
    conversation_id: CONV,
    sender_id: "me",
    sent_at: sentAt,
    decrypted_content: `text ${id}`,
    client_status: "PENDING",
    ...over,
  } as Row;
}

const ids = (list: DecryptedMessage[]) => list.map(m => m.message_id);

describe("a taken-back message leaves the list", () => {
  const older = msg("m-old", "2026-10-29T10:00:00.000Z", { client_status: "SENT" });
  const mine = msg("m-new", "2026-10-29T13:19:00.000Z");

  it("a row hides its own placeholder while it exists (superseded by id)", () => {
    const landed = spliceById([older], mine);
    const placeholders = new Map([[mine.message_id, mine]]);
    expect(ids(mergeOptimistic(landed, placeholders, CONV))).toEqual(["m-new", "m-old"]);
  });

  it("other messages and other conversations' placeholders are untouched", () => {
    const sibling = msg("m-sibling", "2026-10-29T13:20:00.000Z");
    const elsewhere = msg("m-else", "2026-10-29T13:21:00.000Z", { conversation_id: OTHER_CONV });
    const placeholders = new Map([
      [mine.message_id, mine],
      [sibling.message_id, sibling],
      [elsewhere.message_id, elsewhere],
    ]);
    const next = withoutPlaceholders(placeholders, [mine.message_id]);
    expect([...next.keys()].sort()).toEqual(["m-else", "m-sibling"]);
    // The conversation scope of the merge is unchanged.
    expect(ids(mergeOptimistic([older], next, CONV))).toEqual(["m-sibling", "m-old"]);
    expect(ids(mergeOptimistic([], next, OTHER_CONV))).toEqual(["m-else"]);
  });

  it("removing what is not there changes nothing and renders nothing", () => {
    const list = [older];
    const placeholders = new Map([[mine.message_id, mine]]);
    expect(dropById(list, "no-such-id")).toBe(list);
    expect(withoutPlaceholders(placeholders, ["no-such-id"])).toBe(placeholders);
    expect(withoutPlaceholders(placeholders, [])).toBe(placeholders);
  });

  it("pruning several landed ids at once removes exactly those", () => {
    const a = msg("a", "2026-10-29T13:00:00.000Z");
    const b = msg("b", "2026-10-29T13:01:00.000Z");
    const c = msg("c", "2026-10-29T13:02:00.000Z");
    const placeholders = new Map([
      ["a", a],
      ["b", b],
      ["c", c],
    ]);
    const next = withoutPlaceholders(placeholders, ["a", "c", "not-there"]);
    expect([...next.keys()]).toEqual(["b"]);
    // The input Map is never mutated: React state stays immutable.
    expect([...placeholders.keys()]).toEqual(["a", "b", "c"]);
  });

  describe("withoutMessage: one step takes the message out of both halves", () => {
    const stateOf = (db: DecryptedMessage[], placeholders: Map<string, DecryptedMessage>) => ({
      db,
      placeholders,
    });
    const rendered = (state: ListState) => ids(mergeOptimistic(state.db, state.placeholders, CONV));

    it("row only - the row goes", () => {
      const state = stateOf([older, mine], new Map());
      const next = withoutMessage(state, mine.message_id);
      expect(ids(next.db)).toEqual(["m-old"]);
      expect(rendered(next)).toEqual(["m-old"]);
    });

    it("placeholder only (the row was never seen) - the placeholder goes", () => {
      const state = stateOf([older], new Map([[mine.message_id, mine]]));
      const next = withoutMessage(state, mine.message_id);
      expect(next.placeholders.size).toBe(0);
      expect(rendered(next)).toEqual(["m-old"]);
    });

    it("both - both go", () => {
      const state = stateOf([older, mine], new Map([[mine.message_id, mine]]));
      const next = withoutMessage(state, mine.message_id);
      expect(ids(next.db)).toEqual(["m-old"]);
      expect(next.placeholders.size).toBe(0);
    });

    it("neither - the very same state comes back, so nothing re-renders", () => {
      const state = stateOf([older], new Map());
      expect(withoutMessage(state, mine.message_id)).toBe(state);
    });

    it("other messages, and other conversations' placeholders, stay", () => {
      const sibling = msg("m-sibling", "2026-10-29T13:20:00.000Z");
      const elsewhere = msg("m-else", "2026-10-29T13:21:00.000Z", { conversation_id: OTHER_CONV });
      const state = stateOf(
        [older, mine, sibling],
        new Map([
          [mine.message_id, mine],
          [sibling.message_id, sibling],
          [elsewhere.message_id, elsewhere],
        ]),
      );
      const next = withoutMessage(state, mine.message_id);
      expect(ids(next.db)).toEqual(["m-old", "m-sibling"]);
      expect([...next.placeholders.keys()].sort()).toEqual(["m-else", "m-sibling"]);
      // The input state is never mutated: React state stays immutable.
      expect(ids(state.db)).toEqual(["m-old", "m-new", "m-sibling"]);
      expect(state.placeholders.size).toBe(3);
    });

    it("withDb / withPlaceholders return the same state when the value is unchanged", () => {
      const state = stateOf([older], new Map());
      expect(withDb(state, prev => prev)).toBe(state);
      expect(withPlaceholders(state, prev => prev)).toBe(state);
      expect(ids(withDb(state, [mine]).db)).toEqual(["m-new"]);
      const withPlaceholder = withPlaceholders(state, new Map([["m-new", mine]]));
      expect(withPlaceholder.placeholders.size).toBe(1);
      // Each leaves the other half alone.
      expect(withPlaceholder.db).toBe(state.db);
      expect(withDb(withPlaceholder, [mine]).placeholders).toBe(withPlaceholder.placeholders);
    });
  });
});

describe("a delete the user commits leaves the list in the same step", () => {
  // Seen on a phone: offline, an image was sent and taken back; the change emit
  // that would have patched the list was held back by a coalescing batch, the
  // image was only a placeholder, and no read prunes a placeholder whose row is
  // gone - so the cell stayed. The hook now removes what it deleted itself.
  const a = msg("a", "2026-10-30T12:00:00.000Z");
  const b = msg("b", "2026-10-30T12:01:00.000Z");
  const c = msg("c", "2026-10-30T12:02:00.000Z");

  it("a message that exists only as a placeholder is removed", () => {
    const state: ListState = { db: [a], placeholders: new Map([[b.message_id, b]]) };
    const next = withoutMessages(state, [b.message_id]);
    expect(next.placeholders.size).toBe(0);
    expect(ids(mergeOptimistic(next.db, next.placeholders, CONV))).toEqual(["a"]);
  });

  it("several messages leave together, rows and placeholders alike, the rest stays", () => {
    const state: ListState = { db: [a, b], placeholders: new Map([[c.message_id, c]]) };
    const next = withoutMessages(state, ["a", "c"]);
    expect(ids(mergeOptimistic(next.db, next.placeholders, CONV))).toEqual(["b"]);
    // Immutable input.
    expect(ids(state.db)).toEqual(["a", "b"]);
    expect(state.placeholders.size).toBe(1);
  });

  it("nothing deleted, or none of them in the list, returns the very same state", () => {
    const state: ListState = { db: [a], placeholders: new Map() };
    expect(withoutMessages(state, [])).toBe(state);
    expect(withoutMessages(state, ["not-there"])).toBe(state);
  });

  // The hook cannot be rendered in this suite (see the header), so the one
  // thing that cannot be driven here - that the hook calls these after the use
  // case commits and not before - is pinned on its source.
  describe("the hook removes only after the use case committed", () => {
    const hook = readFileSync(
      join(__dirname, "..", "..", "src", "presentation", "hooks", "useMessages.ts"),
      "utf8",
    );

    it("deleteMessage removes the message after the use case returns", () => {
      const body = hook.slice(hook.indexOf("const deleteMessage = useCallback("));
      const end = body.indexOf("const deleteMessages = useCallback(");
      const one = body.slice(0, end);
      const call = one.indexOf("await deleteMessageUseCase(");
      const removal = one.indexOf("setList(prev => withoutMessage(prev, messageId))");
      expect(call).toBeGreaterThan(-1);
      expect(removal).toBeGreaterThan(call);
    });

    it("deleteMessages removes exactly the ones the use case deleted, after it returns", () => {
      const start = hook.indexOf("const deleteMessages = useCallback(");
      const many = hook.slice(start, hook.indexOf("const onScreenRead = useCallback(", start));
      const call = many.indexOf("await deleteMessagesUseCase(");
      const removal = many.indexOf("setList(prev => withoutMessages(prev, result.deleted))");
      expect(call).toBeGreaterThan(-1);
      expect(removal).toBeGreaterThan(call);
    });
  });
});
