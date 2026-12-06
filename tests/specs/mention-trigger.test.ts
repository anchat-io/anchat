/**
 * Mention-trigger rule.
 *
 * The mechanism being pinned: one rule both OPENS and CLOSES the mention list.
 * Inserting a suggestion writes `@username ` — with a trailing space — and that
 * space is what makes the same regex stop matching. There is no separate
 * dismissal path, so nothing can forget to run it.
 *
 * What broke: `handleMentionSelect` wrote the new text into state but left
 * `textRef` / `cursorRef` at their pre-insert values, and the `focus()` that
 * follows re-asks this question through them. The stale text still ended in the
 * half-typed query, so the list re-opened the moment it had closed. Latent on
 * Android — the list never received the tap, so choosing a suggestion was
 * unreachable — and LIVE on iOS.
 *
 * Lifting the decision out of the 2000-line composer is what makes it testable
 * at all; it is why nothing covered this before.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source. Never to inferred behaviour.
 */
import { mentionTriggerAt } from "@/ui/ChatInput/mentionTrigger";

const at = (text: string) => mentionTriggerAt(text, text.length);

describe("what opens the mention list", () => {
  it("opens on a bare @, with an empty query", () => {
    expect(at("hey @")).toEqual({ query: "" });
  });

  it("carries the characters typed after the @", () => {
    expect(at("hey @jo")).toEqual({ query: "jo" });
  });

  it("stays closed when there is no @ before the cursor", () => {
    expect(at("hey there")).toBeNull();
  });

  it("reads the @ nearest the cursor, not the first one in the line", () => {
    expect(at("@ann said hi to @bo")).toEqual({ query: "bo" });
  });

  it("treats non-ASCII as part of the username", () => {
    // `\S` rather than `\w` is deliberate and stated in the source: a Greek
    // handle must not end the query at its first character.
    expect(at("γεια @γιάν")).toEqual({ query: "γιάν" });
  });
});

describe("what closes it — the same rule, which is the point", () => {
  it("closes once the inserted mention's trailing space is reached", () => {
    // Exactly what handleMentionSelect writes. If this matched, choosing a
    // suggestion could never dismiss the list.
    expect(at("hey @john ")).toBeNull();
  });

  it("closes on any whitespace between the @ and the cursor", () => {
    expect(at("hey @ john")).toBeNull();
  });
});

describe("the stale-refs bug, as a counterfactual", () => {
  // handleMentionSelect replaces `@jo` with `@john ` and moves the cursor past
  // it. Asked with the NEW text and cursor the list closes; asked with the ones
  // it used to leave behind, it re-opens. Both are asserted so the difference
  // cannot be mistaken for noise.
  const typed = "hey @jo";
  const inserted = "hey @john ";

  it("closes when asked with the text and cursor that were actually written", () => {
    expect(mentionTriggerAt(inserted, inserted.length)).toBeNull();
  });

  it("re-opens when asked with the stale ones — this WAS the bug", () => {
    expect(mentionTriggerAt(typed, typed.length)).toEqual({ query: "jo" });
  });
});

describe("cursor positions native selection events really produce", () => {
  it("looks only at text before the cursor", () => {
    // Cursor sits right after "@jo"; "hn" beyond it must not join the query.
    expect(mentionTriggerAt("hey @john", 7)).toEqual({ query: "jo" });
  });

  it("clamps a negative cursor instead of throwing", () => {
    // Selection events can land out of step with the text mid-replacement.
    expect(mentionTriggerAt("hey @jo", -1)).toBeNull();
  });

  it("tolerates a cursor past the end of the text", () => {
    expect(mentionTriggerAt("hey @jo", 999)).toEqual({ query: "jo" });
  });
});
