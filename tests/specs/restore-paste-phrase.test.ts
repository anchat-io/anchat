import { pastedPhrase } from "@/features/auth/services/pastedPhrase";

describe("pasting a recovery phrase", () => {
  it("joins the words with single spaces in lower case", () => {
    expect(pastedPhrase("  Link  FIX\thalf\nneck ")).toBe("link fix half neck");
  });

  it("drops the numbers and punctuation of a numbered list", () => {
    expect(pastedPhrase("1. link\n2. fix\n3) half\n4 - neck")).toBe("link fix half neck");
  });

  it("gives nothing for empty or wordless text", () => {
    expect(pastedPhrase("")).toBeNull();
    expect(pastedPhrase(null)).toBeNull();
    expect(pastedPhrase("1. 2. 3.")).toBeNull();
  });
});
