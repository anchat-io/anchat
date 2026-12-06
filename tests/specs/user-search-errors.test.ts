/**
 * What a refused or failed username search says
 * (errorMessages). Each cause of a private lookup that did not end in an answer
 * is its own fact and its own code, and none reads as "no one has that username".
 */
import {
  ERROR_CODES,
  humanizeUserSearchError,
  userSearchFailureText,
  waitPhrase,
} from "@/shared/errorMessages";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { DirectoryError } from "@/data/crypto/v2/directoryLookup";
import { UnsupportedSuiteError } from "@/data/crypto/v2/cipherSuite";
import { DirectoryNotWiredError } from "@/infrastructure/directory/directoryWiring";

describe("waitPhrase", () => {
  it("rounds UP to the minute, so the person is not sent back to a refusal", () => {
    // MUTATION: Math.floor tells someone "1 minute" for 61 seconds.
    expect(waitPhrase(1)).toBe("1 minute");
    expect(waitPhrase(60)).toBe("1 minute");
    expect(waitPhrase(61)).toBe("2 minutes");
    expect(waitPhrase(3000)).toBe("50 minutes");
    expect(waitPhrase(3540)).toBe("59 minutes");
  });
  it("tells long waits in hours, rounded up", () => {
    expect(waitPhrase(7200)).toBe("2 hours");
    expect(waitPhrase(7201)).toBe("3 hours");
    expect(waitPhrase(86400)).toBe("24 hours");
  });
});

describe("humanizeUserSearchError", () => {
  it("no token left says the day's searches are used, and for how long when it is known", () => {
    // MUTATION: map LOOKUP_TOKENS_EXHAUSTED to the generic failure and a limit the person
    // reached reads as something broken.
    const fe = humanizeUserSearchError(
      new TokensExhaustedError("lookup", Date.now() + 3 * 3600_000, null),
    );
    expect(fe).toEqual({
      message: "You've used today's searches. Try again in 3 hours.",
      code: "SRCH-003",
      retryable: true,
    });
    expect(humanizeUserSearchError(new TokensExhaustedError("lookup", null, null)).message).toBe(
      "You've used today's searches. Try again later.",
    );
  });

  describe("no INTRO token left", () => {
    // A search that finds someone reads the account's intro door, paid with one intro token
    // (introDoorReader): a phone linked on a day its other device already drew the account's
    // budget showed "Couldn't search right now. Try again." on every search.
    const at = (dayOffset: number, h: number, m: number) => {
      const d = new Date();
      d.setDate(d.getDate() + dayOffset);
      d.setHours(h, m, 0, 0);
      return d.getTime();
    };
    let now: jest.SpyInstance;
    beforeEach(() => {
      now = jest.spyOn(Date, "now").mockReturnValue(at(0, 10, 0));
    });
    afterEach(() => now.mockRestore());

    it("names this device's day and the phone's local time of the next issuance, not retryable", () => {
      // MUTATION: drop the INTRO_TOKENS_EXHAUSTED branch and it is SRCH-001, "Try again".
      expect(
        humanizeUserSearchError(new TokensExhaustedError("intro", at(1, 2, 0), "device")),
      ).toEqual({
        message:
          "This device has used today's searches for new people. You can search again tomorrow after 02:00.",
        code: "SRCH-008",
        retryable: false,
      });
      // MUTATION: compare against UTC or drop the same-day test and this reads "tomorrow".
      expect(
        humanizeUserSearchError(new TokensExhaustedError("intro", at(0, 14, 30), "device")).message,
      ).toBe(
        "This device has used today's searches for new people. You can search again after 14:30.",
      );
    });

    it("names the account's day apart from this device's", () => {
      // The account's cap spent by its other or removed devices; this device's own day is not.
      // MUTATION: one sentence for both bounds — it tells this device it used a day it never drew.
      expect(
        humanizeUserSearchError(new TokensExhaustedError("intro", at(1, 2, 0), "account")),
      ).toEqual({
        message:
          "Your account's devices have used today's searches for new people. You can search again tomorrow after 02:00.",
        code: "SRCH-009",
        retryable: false,
      });
    });

    it("claims neither bound when the server did not name one", () => {
      // MUTATION: an absent `spent` read as "device" (the old sentence), or as "account".
      const fe = humanizeUserSearchError(new TokensExhaustedError("intro", at(1, 2, 0), null));
      expect(fe).toEqual({
        message:
          "Searches for new people are used up for today. You can search again tomorrow after 02:00.",
        code: "SRCH-010",
        retryable: false,
      });
      expect(fe.message).not.toMatch(/device|account/i);
      // A value the server never sends is not a bound either.
      const odd = Object.assign(new TokensExhaustedError("intro", null, null), { spent: "other" });
      expect(humanizeUserSearchError(odd).code).toBe("SRCH-010");
    });

    it("says 'tomorrow' when the wallet does not know the time (its day is the UTC day)", () => {
      expect(
        humanizeUserSearchError(new TokensExhaustedError("intro", null, "device")).message,
      ).toBe(
        "This device has used today's searches for new people. You can search again tomorrow.",
      );
      expect(humanizeUserSearchError(new TokensExhaustedError("intro", null, null)).message).toBe(
        "Searches for new people are used up for today. You can search again tomorrow.",
      );
    });

    it("is drawn without a code, as the other limits, and registered for support", () => {
      // MUTATION: drop SRCH-008, -009 or -010 from userSearchFailureText and "(SRCH-00x)" is drawn under it.
      expect(userSearchFailureText(new TokensExhaustedError("intro", null, "device"))).toBe(
        "This device has used today's searches for new people. You can search again tomorrow.",
      );
      expect(userSearchFailureText(new TokensExhaustedError("intro", null, "account"))).toBe(
        "Your account's devices have used today's searches for new people. You can search again tomorrow.",
      );
      expect(userSearchFailureText(new TokensExhaustedError("intro", null, null))).toBe(
        "Searches for new people are used up for today. You can search again tomorrow.",
      );
      for (const c of ["SRCH-008", "SRCH-009", "SRCH-010"]) expect(ERROR_CODES[c]).toBeDefined();
    });

    it("a lookup token's limit and a failure stay their own facts", () => {
      expect(humanizeUserSearchError(new TokensExhaustedError("lookup", null, null)).code).toBe(
        "SRCH-003",
      );
      for (const c of ["SRCH-008", "SRCH-009", "SRCH-010"]) {
        expect(humanizeUserSearchError(new Error("Network request failed")).code).not.toBe(c);
      }
      expect(humanizeUserSearchError(new Error("boom")).code).toBe("SRCH-001");
    });
  });

  it("an answer that cannot be trusted is said as such, never as 'no one'", () => {
    // MUTATION: drop either branch and a forged answer reads as a failed connection.
    expect(humanizeUserSearchError(new DirectoryError("DIRECTORY_PROOF_INVALID")).code).toBe(
      "SRCH-004",
    );
    for (const code of ["INTRO_RECORD_UNSIGNED", "INTRO_RECORD_MALFORMED"] as const) {
      expect(humanizeUserSearchError(new DirectoryError(code, "x"))).toEqual({
        message: "An account was found, but it couldn't be verified, so it isn't shown.",
        code: "SRCH-005",
        retryable: false,
      });
    }
  });

  it("a build that cannot search says to update", () => {
    expect(humanizeUserSearchError(new DirectoryError("DIRECTORY_KEY_NOT_PINNED")).code).toBe(
      "SRCH-006",
    );
    expect(humanizeUserSearchError(new UnsupportedSuiteError(9, "intro record")).code).toBe(
      "SRCH-006",
    );
  });

  it("any other failure is a failure to search, with a code, never a refusal", () => {
    const fe = humanizeUserSearchError(new Error("boom"));
    expect(fe).toEqual({
      message: "Couldn't search right now. Try again.",
      code: "SRCH-001",
      retryable: true,
    });
    expect(humanizeUserSearchError(new DirectoryNotWiredError()).code).toBe("SRCH-001");
  });

  it("keeps the cross-cutting causes (offline) over the generic text", () => {
    expect(humanizeUserSearchError(new Error("Network request failed")).code).not.toBe("SRCH-003");
  });

  it("registers every code for support, and SRCH-002 is retired with user.lookup", () => {
    for (const c of ["SRCH-001", "SRCH-003", "SRCH-004", "SRCH-005", "SRCH-006", "SRCH-008"]) {
      expect(ERROR_CODES[c]).toBeDefined();
    }
    expect(ERROR_CODES["SRCH-002"]).toBeUndefined();
  });
});

describe("userSearchFailureText", () => {
  it("shows a limit's message alone and a failure with its code", () => {
    expect(userSearchFailureText(new TokensExhaustedError("lookup", null, null))).toBe(
      "You've used today's searches. Try again later.",
    );
    expect(userSearchFailureText(new Error("boom"))).toBe(
      "Couldn't search right now. Try again. (SRCH-001)",
    );
  });
});

describe("the account's own name is not a failure", () => {
  it("says 'That's you' with its own code, and shows no code under it", () => {
    // MUTATION: drop the SEARCH_OWN_ACCOUNT branch and it reads "Couldn't search right now"
    // (SRCH-001); drop SRCH-007 from userSearchFailureText and a code is drawn under the sentence.
    const err = Object.assign(new Error("SEARCH_OWN_ACCOUNT"), { code: "SEARCH_OWN_ACCOUNT" });
    expect(humanizeUserSearchError(err)).toEqual({
      message: "That's you. Search for someone else's username to add them.",
      code: "SRCH-007",
      retryable: false,
    });
    expect(userSearchFailureText(err)).toBe(
      "That's you. Search for someone else's username to add them.",
    );
    expect(ERROR_CODES["SRCH-007"]).toBeDefined();
  });

  it("the hook hands the lookup the account's id, so the refusal can be told", () => {
    // MUTATION: no selfUserId in the lookup's deps — the check never runs.
    const { readFileSync } = require("node:fs");
    const { join } = require("node:path");
    const hook = readFileSync(join(__dirname, "../../src/presentation/hooks/useUsers.ts"), "utf8");
    expect(hook).toContain("selfUserId: infra.selfUserId");
  });
});
