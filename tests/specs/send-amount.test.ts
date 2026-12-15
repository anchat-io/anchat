/**
 * The 25% / 50% shortcuts beside Max: a share of the balance, exact in the
 * token's smallest unit and rounded down (src/features/wallet/sendAmount.ts).
 */
import {
  amountExceedsBalance,
  amountToSend,
  exactAmount,
  formatTokenAmount,
  shareOfBalance,
  typedAmount,
  amountCursor,
} from "@/features/wallet/sendAmount";

it("takes the share exactly, never through a float", () => {
  // 0.3 SOL: 25% is 0.075, not 0.07500000000000001.
  expect(shareOfBalance("300000000", 9, 25)).toBe("0.075");
  expect(shareOfBalance("300000000", 9, 50)).toBe("0.15");
  // 1.000000000000000002 ETH: the last wei survives the arithmetic.
  expect(shareOfBalance("1000000000000000002", 18, 50)).toBe("0.500000000000000001");
});

it("rounds down: a share is never more than its part of the balance", () => {
  // MUTATION: rounding up sends a hair more than 25%.
  expect(shareOfBalance("3", 0, 50)).toBe("1");
  expect(shareOfBalance("7", 8, 25)).toBe("0.00000001");
  expect(shareOfBalance("1", 8, 25)).toBe("0");
});

it("writes whole amounts and trailing zeros the way an amount is typed", () => {
  expect(shareOfBalance("400000000", 8, 50)).toBe("2");
  expect(shareOfBalance("120000", 6, 25)).toBe("0.03");
  expect(shareOfBalance("0", 9, 50)).toBe("0");
});

it("refuses what is not a raw balance or a share", () => {
  expect(() => shareOfBalance("0.5", 9, 50)).toThrow();
  // MUTATION: BigInt alone reads these as amounts — "" as 0, "0x10" as 16.
  expect(() => shareOfBalance("", 9, 50)).toThrow();
  expect(() => shareOfBalance("0x10", 0, 50)).toThrow();
  expect(() => shareOfBalance("1e+21", 9, 50)).toThrow();
  expect(() => shareOfBalance("100", -1, 50)).toThrow();
  expect(() => shareOfBalance("100", 9, 0)).toThrow();
  expect(() => shareOfBalance("100", 9, 101)).toThrow();
});

describe("the amount field (wallet SDK 0.200 refuses what 0.107 truncated)", () => {
  it("takes a comma as the decimal point and drops what is not a digit", () => {
    expect(typedAmount("1,5", 9)).toBe("1.5");
    expect(typedAmount("1 000.25 SOL", 9)).toBe("1000.25");
  });

  it("keeps one decimal point", () => {
    expect(typedAmount("1.2.3", 9)).toBe("1.23");
  });

  it("takes no more fraction digits than the token has", () => {
    // MUTATION: a 7th digit on a 6-decimal token reached the SDK (INVALID_AMOUNT).
    expect(typedAmount("0.0000001", 6)).toBe("0.000000");
    expect(typedAmount("2.123456789", 8)).toBe("2.12345678");
    // A token with no decimals takes whole amounts only.
    expect(typedAmount("12.5", 0)).toBe("12");
  });

  it("leaves an unfinished amount as typed", () => {
    expect(typedAmount("5.", 9)).toBe("5.");
    expect(typedAmount(".", 9)).toBe(".");
  });
});

describe("the amount as sent", () => {
  it("writes the plain form the SDK takes", () => {
    // MUTATION: "5." and ".5" sent as typed — the SDK refuses both.
    expect(amountToSend("5.")).toBe("5");
    expect(amountToSend(".5")).toBe("0.5");
    expect(amountToSend("007.500")).toBe("7.5");
    expect(amountToSend("0.075")).toBe("0.075");
  });

  it("is no amount until there is more than zero to send", () => {
    for (const nothing of ["", ".", "0", "0.000", "  ", "1e-3", "-1", "1,5"]) {
      expect(amountToSend(nothing)).toBeNull();
    }
  });
});

it("shareOfBalance of a 0-decimal token keeps the integer's zeros", () => {
  expect(shareOfBalance("1000", 0, 50)).toBe("500");
  expect(shareOfBalance("2500", 0, 100)).toBe("2500");
});

describe("Max of a token is the whole raw balance", () => {
  // 1.234567890123456789 of an 18-decimal token: the screen draws 1.234567.
  const RAW = "1234567890123456789";

  it("exactAmount is every unit it holds, formatTokenAmount only the figure drawn", () => {
    expect(exactAmount(RAW, 18)).toBe("1.234567890123456789");
    expect(formatTokenAmount(RAW, 18)).toBe("1.234567");
    expect(exactAmount("100", 0)).toBe("100");
    expect(exactAmount("2500000", 6)).toBe("2.5");
  });

  it("Max is not refused as more than the balance, though it is over the drawn figure", () => {
    // MUTATION: compare against the rounded balance (Number(formatTokenAmount(..))).
    expect(amountExceedsBalance(exactAmount(RAW, 18), RAW, 18)).toBe(false);
    expect(Number(exactAmount(RAW, 18))).toBeGreaterThan(Number(formatTokenAmount(RAW, 18)));
  });

  it("a unit more than the balance is refused, however small", () => {
    expect(amountExceedsBalance("1.234567890123456790", RAW, 18)).toBe(true);
    expect(amountExceedsBalance("1.234567890123456788", RAW, 18)).toBe(false);
    expect(amountExceedsBalance("101", "100", 0)).toBe(true);
    expect(amountExceedsBalance("100", "100", 0)).toBe(false);
  });

  it("a digit past the decimals can only be refused", () => {
    expect(amountExceedsBalance("1.5000001", "1500000", 6)).toBe(true);
    expect(amountExceedsBalance("1.5000000", "1500000", 6)).toBe(false);
  });

  it("refuses what is not an amount or a raw balance", () => {
    expect(() => amountExceedsBalance("5.", "100", 0)).toThrow();
    expect(() => amountExceedsBalance("5", "1e3", 0)).toThrow();
  });

  it("the shortcuts stay rounded down at full precision", () => {
    expect(shareOfBalance(RAW, 18, 50)).toBe("0.617283945061728394");
    expect(shareOfBalance(RAW, 18, 25)).toBe("0.308641972530864197");
  });
});

describe("the amount field's cursor", () => {
  it("a deletion keeps the cursor where the person is, however the events arrive", () => {
    const c = amountCursor("");
    c.focus();
    for (const t of ["0", "0.", "0.0", "0.00", "0.001"]) {
      c.typed(t);
      c.selectionMoved();
      expect(c.render(t)).toBeUndefined();
    }
    // Backspace: the text, then (iOS) the selection event, then the re-render.
    c.typed("0.00");
    c.selectionMoved();
    expect(c.render("0.00")).toBeUndefined();
  });

  it("while editing the cursor is never forced: 25%, Max or a move, it stays the person's", () => {
    const c = amountCursor("");
    c.focus();
    // MUTATION (amountCursor.render forced while focused): the cursor cannot be moved and
    // backspace after 25% deletes nothing.
    expect(c.render("0.075")).toBeUndefined();
    c.selectionMoved();
    expect(c.render("0.075")).toBeUndefined();
    expect(c.render("0.123456789012345678")).toBeUndefined();
    c.typed("0.07");
    c.selectionMoved();
    expect(c.render("0.07")).toBeUndefined();
  });

  it("a long Max written while not editing reads from its start; editing frees it", () => {
    const c = amountCursor("");
    const max = "0.123456789012345678";
    expect(c.render(max)).toEqual({ start: 0, end: 0 });
    c.selectionMoved();
    expect(c.render(max)).toEqual({ start: 0, end: 0 });
    c.focus();
    expect(c.render(max)).toBeUndefined();
    c.blur();
    expect(c.render(max)).toBeUndefined();
  });
});
