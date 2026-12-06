/**
 * The seen ticks count a member only for a message above their join floor: two messages a private group's creator sent
 * before the invitee accepted showed as seen once the invitee opened the group,
 * though the invitee could never read them.
 */
import { readByAnyMember } from "@/shared/readByMember";

describe("readByAnyMember", () => {
  it("a message below a member's floor is not read by them, wherever their cursor stands", () => {
    // MUTATION: the floor ignored — the bug.
    expect(readByAnyMember(3, [{ seq: 9, floor: 4 }])).toBe(false);
    expect(readByAnyMember(4, [{ seq: 9, floor: 4 }])).toBe(false);
  });

  it("a message above the floor is read once the cursor reaches it", () => {
    expect(readByAnyMember(5, [{ seq: 5, floor: 4 }])).toBe(true);
    // MUTATION: `>=` turned into `>` on the cursor.
    expect(readByAnyMember(5, [{ seq: 4, floor: 4 }])).toBe(false);
  });

  it("no floor (public group, DM) reads by the cursor alone", () => {
    expect(readByAnyMember(1, [{ seq: 1, floor: null }])).toBe(true);
    expect(readByAnyMember(2, [{ seq: 1, floor: null }])).toBe(false);
  });

  it("any one member who could see it and has read it is enough", () => {
    expect(
      readByAnyMember(3, [
        { seq: 9, floor: 4 },
        { seq: 3, floor: null },
      ]),
    ).toBe(true);
  });

  it("an unplaced message is never read", () => {
    expect(readByAnyMember(null, [{ seq: 99, floor: null }])).toBe(false);
  });
});
