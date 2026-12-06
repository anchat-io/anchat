/**
 * The Forget warning says what forgetting THIS device costs,
 * from the head this device recorded. Seen on a phone: Forget on the
 * account's only device revoked it (deliberate) and left the account
 * with no device; the warning had said "If this is your only device…" though
 * the device knew it was.
 */
import { forgetConsequenceText } from "@/features/settings/services/forgetConsequence";

describe("forgetConsequenceText", () => {
  it("the only device, with recovery words: said as a fact, with what coming back takes", () => {
    // MUTATION: `deviceCount <= 1` dropped — the conditional text again.
    expect(forgetConsequenceText({ hasRecoveryWords: true, deviceCount: 1 })).toBe(
      "This is this account's only device. Coming back needs your 6 recovery words and a 24-hour wait.",
    );
  });

  it("other devices, with recovery words: an approval, or the words and the wait", () => {
    const text = forgetConsequenceText({ hasRecoveryWords: true, deviceCount: 2 });
    expect(text).toMatch(/approval from one of your other devices/);
    expect(text).not.toMatch(/only device/);
  });

  it("no recovery words: lost for good on the only device, an approval otherwise", () => {
    expect(forgetConsequenceText({ hasRecoveryWords: false, deviceCount: 1 })).toMatch(
      /loses the account and its messages for good/,
    );
    expect(forgetConsequenceText({ hasRecoveryWords: false, deviceCount: 3 })).toBe(
      "This account has no recovery words: signing back in here will need approval from one of your other devices.",
    );
  });

  it("no head recorded: only the conditional can be said", () => {
    expect(forgetConsequenceText(null)).toMatch(/^If this is your only device/);
  });
});
