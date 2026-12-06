/**
 * Avatar initials.
 *
 * Both generators sliced UTF-16 CODE UNITS (`charAt(0)`, `w[0]`). For any name
 * starting outside the BMP that returns a lone high surrogate, which renders as
 * the replacement character — a diamond with a question mark where the initial
 * should be.
 *
 * It surfaced on a room header, where the title is composed as
 * "<emoji> <room name>" and was being passed to the avatar as well. But the
 * defect is not room-specific: any user whose display name begins with an emoji
 * had a broken avatar everywhere in the app.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { getInitial } from "@/shared/avatarHelper";
import { getInitials } from "@/shared/formatters";

/** True when s is a lone surrogate — i.e. an unrenderable half-character. */
const isBrokenHalfChar = (s: string) => {
  const c = s.charCodeAt(0);
  return c >= 0xd800 && c <= 0xdfff && s.length === 1;
};

describe("getInitial", () => {
  it("returns a whole emoji, not half of one", () => {
    const got = getInitial("💬 Bugs");

    // The exact shape of the bug: charAt(0) here yielded "\ud83d".
    expect(isBrokenHalfChar(got)).toBe(false);
    expect(got).toBe("💬");
  });

  it("handles a display name that begins with an emoji", () => {
    // Not a room-only case — this is any user who puts an emoji in their name.
    expect(getInitial("🎉 Party Dave")).toBe("🎉");
  });

  it("still upper-cases an ordinary name", () => {
    expect(getInitial("koop")).toBe("K");
  });

  it("upper-cases outside ASCII too", () => {
    // The uppercase step must not be ASCII-only; Greek, Cyrillic and friends
    // are ordinary display names here.
    expect(getInitial("ωμέγα")).toBe("Ω");
  });

  it("falls back to ? for empty and nullish input", () => {
    expect(getInitial("")).toBe("?");
    expect(getInitial(undefined as unknown as string)).toBe("?");
  });
});

describe("getInitials", () => {
  it("does not split an emoji when taking each word's first character", () => {
    const got = getInitials("🎉 Party");

    expect([...got].every(ch => !isBrokenHalfChar(ch))).toBe(true);
    expect(got).toBe("🎉P");
  });

  it("takes the first letter of the first two words", () => {
    expect(getInitials("Party Dave Smith")).toBe("PD");
  });

  it("returns ? for an empty name", () => {
    expect(getInitials("")).toBe("?");
  });
});
