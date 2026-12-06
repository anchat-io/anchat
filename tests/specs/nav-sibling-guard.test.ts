/**
 * Which destinations count as siblings for the rapid-tap guard.
 *
 * The guard drops a push to a SIBLING of the one just made — two rows of one
 * list — and must not touch anything else. The tab bar pushes through the same
 * router, so getting this predicate wrong does not stack a screen, it makes
 * rapid tab switching feel broken.
 *
 * RULE FOR THIS FILE: every assertion traces to a rule stated in the source.
 * Never to inferred behaviour.
 */
import { areSiblingDestinations } from "@/shared/hooks/siblingDestinations";

describe("siblings — what the guard may drop", () => {
  it("treats two items of one list as siblings", () => {
    // The reported bug: three chat rows tapped quickly opened three screens.
    expect(areSiblingDestinations("/chat/A", "/chat/B")).toBe(true);
    expect(areSiblingDestinations("/profile/X", "/profile/Y")).toBe(true);
    expect(areSiblingDestinations("/group/1", "/group/2")).toBe(true);
  });

  it("does not treat two tabs as siblings", () => {
    // The tab bar pushes through this router. A blanket "different destination"
    // rule blocked /friends → /calls and made switching feel dead.
    expect(areSiblingDestinations("/friends", "/calls")).toBe(false);
    expect(areSiblingDestinations("/", "/settings")).toBe(false);
  });

  it("does not treat a drill-down as a sibling", () => {
    // A screen and its child are a deliberate sequence, not a stray tap.
    expect(areSiblingDestinations("/wallet", "/wallet/token")).toBe(false);
    expect(areSiblingDestinations("/wallet/token", "/wallet")).toBe(false);
  });

  it("does not treat different families as siblings", () => {
    // Opening a profile from inside a chat is normal navigation.
    expect(areSiblingDestinations("/chat/A", "/profile/X")).toBe(false);
  });

  it("does not call a destination its own sibling", () => {
    // Identical destinations are the DUPLICATE rule's business, which has its
    // own reasons and its own log line; this predicate must leave them alone.
    expect(areSiblingDestinations("/chat/A", "/chat/A")).toBe(false);
  });
});
