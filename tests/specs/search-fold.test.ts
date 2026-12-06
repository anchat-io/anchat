/**
 * The one fold in-chat search applies to the query and to the text.
 *
 * In-chat search compared `toLowerCase()` strings, so a Greek name typed
 * without its accent, or in capitals, found nothing. The table below is the
 * contract: each pair folds to the same string, and the query side finds the
 * text side as a substring. `matchSpan` must agree with `foldForSearch` on
 * every case and point at the text as it was written.
 */
import { foldForSearch, foldQuery, matchSpan } from "@/shared/searchFold";

describe("foldForSearch", () => {
  const SAME: Array<[string, string]> = [
    ["ΓΙΑΝΝΗΣ", "γιάννης"],
    ["Γιαννης", "γιάννης"],
    ["ΓΙΆΝΝΗΣ", "Γιαννησ"],
    ["café", "cafe"],
    ["CAFÉ", "cafe"],
    ["Ελλάδα", "ελλαδα"],
    ["ΑΘΗΝΑ", "αθήνα"],
    ["Ϊ ϋ ΐ", "ι υ ι"],
    ["naïve façade", "naive facade"],
    ["Straße", "straße"],
    ["ﬁle", "file"],
    ["Ａｂｃ", "abc"],
    ["two   spaces\n\tand tabs", "two spaces and tabs"],
  ];
  it.each(SAME)("folds %j and %j to one string", (a, b) => {
    expect(foldForSearch(a)).toBe(foldForSearch(b));
  });

  it("reads final sigma as sigma, wherever it stands", () => {
    expect(foldForSearch("ς")).toBe("σ");
    expect(foldForSearch("ΟΔΟΣ")).toBe("οδοσ");
    expect(foldForSearch("οδός")).toBe("οδοσ");
  });

  it("keeps different letters different", () => {
    expect(foldForSearch("γιαννης")).not.toBe(foldForSearch("γιανης"));
    expect(foldForSearch("cafe")).not.toBe(foldForSearch("cafa"));
  });

  it("lower-cases without the phone's locale (a capital I is i, never a dotless ı)", () => {
    expect(foldForSearch("İSTANBUL I")).toBe("istanbul i");
  });
});

describe("foldQuery", () => {
  it("searches nothing for an empty or whitespace-only query", () => {
    expect(foldQuery("")).toBeNull();
    expect(foldQuery("   ")).toBeNull();
    expect(foldQuery("\n\t ")).toBeNull();
  });

  it("drops the spaces around the query and collapses those inside it", () => {
    expect(foldQuery("  Γιάννης   Παπάς ")).toBe("γιαννησ παπασ");
  });
});

describe("matchSpan", () => {
  const FOUND: Array<[text: string, query: string, written: string]> = [
    ["Ο ΓΙΑΝΝΗΣ ήρθε", "γιάννης", "ΓΙΑΝΝΗΣ"],
    ["είδα τον Γιάννη χθες", "γιαννη", "Γιάννη"],
    ["Meet at the Café du Nord", "cafe du", "Café du"],
    ["e\u0301te\u0301 is here", "ete", "e\u0301te\u0301"],
    ["see   you  soon", "you soon", "you  soon"],
    ["🙂 καλημέρα 🙂", "καλημερα", "καλημέρα"],
    ["the ﬁle is ready", "file", "ﬁle"],
  ];
  it.each(FOUND)("finds %j for %j as %j", (text, query, written) => {
    const folded = foldQuery(query)!;
    expect(foldForSearch(text).includes(folded)).toBe(true);
    const span = matchSpan(text, folded)!;
    expect(text.slice(span.start, span.end)).toBe(written);
  });

  it("returns null exactly when the fold does not contain the query", () => {
    for (const [text] of FOUND) {
      expect(matchSpan(text, "zzz")).toBeNull();
      expect(foldForSearch(text).includes("zzz")).toBe(false);
    }
  });

  it("folds one code point at a time to the same string as the whole text", () => {
    // matchSpan's index map is only right if this holds.
    const texts = [...FOUND.map(f => f[0]), "ΟΔΟΣ  ΟΔΟΣ", "x \u0301 y", "\ufdfa test"];
    for (const text of texts) {
      const piecewise = [...text]
        .map(cp => foldForSearch(cp))
        .join("")
        .replace(/\s+/g, " ");
      expect(piecewise).toBe(foldForSearch(text));
    }
  });
});
