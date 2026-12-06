/**
 * Redeeming a gift code, on the phone: what is typed becomes the
 * one canonical spelling the server hashes (the same vectors the admin script is
 * held to), the server decides everything and each of its refusals is worded by its
 * own name, and the screen asks through the one mechanism the trial claim uses.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { redeemGiftCode } from "@/core/use-cases/subscription/redeemGiftCode";
import { canonicalizeGiftCode, formatGiftCodeEntry } from "@/shared/giftCode";
import { ERROR_CODES, giftCodeMalformed, humanizeGiftRedeemError } from "@/shared/errorMessages";
import { giftGrantedText, GIFT_ALREADY_YOURS_TEXT } from "@/features/subscription/giftCopy";
import { RpcError } from "@/infrastructure/sync/types";

const ROOT = join(__dirname, "..", "..");
const VECTORS = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "gift-code.json"), "utf8"),
) as {
  drawn: { canonical: string; shown: string }[];
  typed: { input: string; canonical: string | null }[];
};

describe("the field puts the hyphens in", () => {
  it("puts the hyphen in as soon as a group of four is typed", () => {
    // MUTATION: no hyphen after the 4th character — the owner's ask.
    expect(formatGiftCodeEntry("zhjz", "zhj")).toBe("ZHJZ-");
    expect(formatGiftCodeEntry("ZHJZ-e", "ZHJZ-")).toBe("ZHJZ-E");
    expect(formatGiftCodeEntry("ZHJZ-E9EW-HQQ2-7GYD", "ZHJZ-E9EW-HQQ2-7GY")).toBe(
      "ZHJZ-E9EW-HQQ2-7GYD",
    );
  });
  it("a backspace over the hyphen takes it away, and it is not put back", () => {
    // MUTATION: the hyphen added while deleting — the field gives it straight back.
    expect(formatGiftCodeEntry("ZHJZ", "ZHJZ-")).toBe("ZHJZ");
    expect(formatGiftCodeEntry("ZHJ", "ZHJZ")).toBe("ZHJ");
  });
  it("takes a pasted code with spaces or hyphens, and nothing past 16 characters", () => {
    expect(formatGiftCodeEntry("zhjz e9ew-hqq2 7gyd")).toBe("ZHJZ-E9EW-HQQ2-7GYD");
    // MUTATION: no cut at 16 — a 17th character makes a code that can never be one.
    expect(formatGiftCodeEntry("ZHJZE9EWHQQ27GYDX")).toBe("ZHJZ-E9EW-HQQ2-7GYD");
    expect(formatGiftCodeEntry("")).toBe("");
  });
  it("what it shows is still read by the one canonicaliser", () => {
    expect(canonicalizeGiftCode(formatGiftCodeEntry("zhjz e9ew hqq2 7gyd"))).toBe(
      "ZHJZE9EWHQQ27GYD",
    );
  });
});

describe("what is typed becomes the canonical code", () => {
  it("is the script's reading, vector for vector", () => {
    // MUTATION: O or I/L not mapped, separators kept, case kept, or 'U' accepted.
    for (const t of VECTORS.typed) expect(canonicalizeGiftCode(t.input)).toBe(t.canonical);
    for (const d of VECTORS.drawn) expect(canonicalizeGiftCode(d.shown)).toBe(d.canonical);
  });
});

const refused = (code: string, details?: Record<string, unknown>) =>
  new RpcError({ code: code as never, message: code, retryable: false, details });

function deps(answer: unknown | RpcError) {
  const invoke = jest.fn(async () => {
    if (answer instanceof RpcError) throw answer;
    return answer;
  });
  return { invoke, deps: { rpc: { invoke } as never } };
}

const CODE = VECTORS.drawn[2];

describe("redeemGiftCode", () => {
  it("sends the canonical code to subscription.gift-redeem, and nothing else", async () => {
    const t = deps({ tier: "VIP", period: "6mo", days: 180, source: "GIFT" });
    await expect(redeemGiftCode({ typed: CODE.shown.toLowerCase() }, t.deps)).resolves.toEqual({
      outcome: "redeemed",
      tier: "VIP",
      period: "6mo",
      days: 180,
    });
    // MUTATION: the grouped spelling sent (a code with two hashes); a tier or a
    // period from the phone (the client never decides the tier).
    expect(t.invoke).toHaveBeenCalledWith(
      "subscription.gift-redeem",
      { code: CODE.canonical },
      expect.anything(),
    );
  });

  it("sends nothing for what is not a code", async () => {
    const t = deps({});
    await expect(redeemGiftCode({ typed: "1234" }, t.deps)).resolves.toEqual({
      outcome: "malformed",
    });
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it("a redemption made already is not claimed as a new grant", async () => {
    const t = deps({ tier: "VIP", period: "6mo", days: 180, deduped: true });
    // MUTATION: deduped read as a grant — the person is told the gift is theirs twice.
    await expect(redeemGiftCode({ typed: CODE.shown }, t.deps)).resolves.toEqual({
      outcome: "already_yours",
    });
  });

  it("a grant without its tier, period or days is a defect, not a message", async () => {
    for (const bad of [
      { period: "6mo", days: 1 },
      { tier: "VIP", days: 1 },
      { tier: "VIP", period: "6mo" },
      { tier: "GOLD", period: "6mo", days: 1 },
      { tier: "VIP", period: "2mo", days: 1 },
    ]) {
      await expect(redeemGiftCode({ typed: CODE.shown }, deps(bad).deps)).rejects.toThrow(
        /without its tier, period or days/,
      );
    }
  });

  it("lets the server's refusal through as it came", async () => {
    const err = refused("GIFT_CODE_EXHAUSTED");
    await expect(redeemGiftCode({ typed: CODE.shown }, deps(err).deps)).rejects.toBe(err);
  });
});

describe("every refusal has its own words and code", () => {
  const cases: [string, string][] = [
    ["GIFT_CODE_UNKNOWN", "PREM-002"],
    ["GIFT_CODE_EXPIRED", "PREM-003"],
    ["GIFT_CODE_REVOKED", "PREM-004"],
    ["GIFT_CODE_EXHAUSTED", "PREM-005"],
    ["GIFT_CODE_ALREADY_REDEEMED", "PREM-006"],
    ["GIFT_LIFETIME_TIER", "PREM-008"],
    ["GIFT_WOULD_DOWNGRADE", "PREM-009"],
  ];
  it.each(cases)("%s is %s", (code, support) => {
    const fe = humanizeGiftRedeemError(refused(code));
    expect(fe.code).toBe(support);
    expect(ERROR_CODES[support]).toBeDefined();
    // The words never carry the protocol's name or an internal word.
    expect(fe.message).not.toMatch(/GIFT_|rpc|subscription\.|hash|server/i);
  });

  it("no two refusals share words or a code", () => {
    const all = [
      ...cases.map(([c]) => humanizeGiftRedeemError(refused(c))),
      humanizeGiftRedeemError(refused("RATE_LIMITED", { reason: "gift_budget", retry_after: 600 })),
      giftCodeMalformed,
      humanizeGiftRedeemError(new Error("something unforeseen")),
    ];
    // MUTATION: two refusals collapsed onto one message — "unknown" and "used up" read alike.
    expect(new Set(all.map(f => f.message)).size).toBe(all.length);
    expect(new Set(all.map(f => f.code)).size).toBe(all.length);
    for (const f of all) expect(ERROR_CODES[f.code]).toBeDefined();
  });

  it("too many tries says for how long, and never reads as a wrong code", () => {
    const fe = humanizeGiftRedeemError(
      refused("RATE_LIMITED", { reason: "gift_budget", retry_after: 3000 }),
    );
    expect(fe).toEqual({
      message: "Too many tries — try again in 50 minutes.",
      code: "PREM-007",
      retryable: true,
    });
    // MUTATION: a wait invented when the server named none.
    for (const absent of [undefined, 0, -1, "soon"]) {
      expect(
        humanizeGiftRedeemError(
          refused("RATE_LIMITED", {
            reason: "gift_budget",
            ...(absent === undefined ? {} : { retry_after: absent }),
          }),
        ).message,
      ).toBe("Too many tries — try again later.");
    }
  });

  it("another rate limit is not the gift budget", () => {
    expect(
      humanizeGiftRedeemError(refused("RATE_LIMITED", { reason: "lookup_budget", retry_after: 60 }))
        .code,
    ).toBe("NET-002");
  });

  it("a failure that is not the server's answer is retryable: the network's own words, else this screen's", () => {
    expect(humanizeGiftRedeemError(new Error("network down"))).toMatchObject({
      code: "NET-001",
      retryable: true,
    });
    expect(humanizeGiftRedeemError(new Error("something unforeseen"))).toMatchObject({
      code: "PREM-011",
      retryable: true,
    });
  });
});

describe("what is said on a grant", () => {
  it("names the tier and the period the server gave", () => {
    expect(giftGrantedText("VIP", "6mo")).toBe("VIP for 6 months is yours.");
    expect(giftGrantedText("PREMIUM", "1mo")).toBe("Premium for 1 month is yours.");
    expect(giftGrantedText("PREMIUM", "1yr")).toBe("Premium for 1 year is yours.");
    expect(GIFT_ALREADY_YOURS_TEXT).not.toBe(giftGrantedText("VIP", "6mo"));
  });
});

describe("the screen", () => {
  const src = (p: string) => readFileSync(join(ROOT, p), "utf8");
  const screen = src("src/features/settings/components/PremiumSection/RedeemGiftCode.tsx");

  it("types into a private field with no suggestions, and asks through the use case", () => {
    // MUTATION: a plain TextInput, or suggestions left on for a code.
    expect(screen).toMatch(/<PrivateTextInput[\s\S]*noSuggestions/);
    expect(screen).not.toMatch(/from "react-native"[^;]*\bTextInput\b/);
    expect(screen).toContain("redeemGiftCode(");
    expect(screen).not.toMatch(/rpc\.invoke|\.invoke\(/);
  });

  it("words every refusal through the module, and shows the grant as the server gave it", () => {
    expect(screen).toContain("humanizeGiftRedeemError");
    expect(screen).toContain("giftGrantedText(out.tier, out.period)");
  });

  it("is its own screen, reached from Settings beside About", () => {
    expect(src("src/features/settings/screens/RedeemGiftCodeScreen.tsx")).toContain(
      "<RedeemGiftCode />",
    );
    expect(src("src/app/settings/redeem-gift.tsx")).toContain("RedeemGiftCodeScreen");
    const settings = src("src/features/settings/screens/SettingsScreen.tsx");
    // MUTATION: the row moved before About — it is the last thing in the list's group.
    expect(settings.indexOf('label="Redeem a gift code"')).toBeGreaterThan(
      settings.indexOf('label="About"'),
    );
    expect(settings).toContain('router.push("/settings/redeem-gift"');
    expect(src("src/features/settings/components/PremiumSection/PremiumSection.tsx")).not.toContain(
      "RedeemGiftCode",
    );
  });
});
