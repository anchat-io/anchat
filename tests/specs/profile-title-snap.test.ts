/**
 * A profile's title never rests half in: a scroll that stops inside the
 * title's range settles at its nearer end, and the page is tall enough to reach the end.
 */
import { snapTarget } from "@/ui/ProfileIdentityCard/useProfileScroll";

jest.mock("react-native-reanimated", () => ({ scrollTo: jest.fn() }));

describe("the profile title's range", () => {
  it("a stop inside the range settles at the nearer end; outside it, where it is", () => {
    // MUTATION: returning y — a short drag leaves the title half in.
    expect(snapTarget(110, 100, 200, 900)).toBe(100);
    expect(snapTarget(170, 100, 200, 900)).toBe(200);
    expect(snapTarget(50, 100, 200, 900)).toBe(50);
    expect(snapTarget(260, 100, 200, 900)).toBe(260);
    expect(snapTarget(150, 200, 200, 900)).toBe(150);
  });

  it("a page too short to finish the range settles back, the hero in full", () => {
    // MUTATION: the max ignored — a short page snaps toward an end it cannot reach.
    expect(snapTarget(170, 100, 200, 150)).toBe(100);
  });
});
