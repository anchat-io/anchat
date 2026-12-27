/**
 * The words prompt a tap opens for an account this phone holds no key for, and its Forget.
 *
 *   1. the approved words, exactly: the line above the field, the text button, the confirmation;
 *   2. the confirmation answers true only for its destructive button;
 *   3. the step and the flow, as source (they need a rendered React Native tree, the convention of
 *      restore-guessable-phrase): the button with every `forAccount`, the key line only when its
 *      key is gone, the Forget only after the confirmation, its outcome back to the list or the
 *      welcome;
 *   4. while the Forget runs, its button shows the spinner and every control of the step waits;
 *   5. the list after a Forget: the rows already shown, never the names read again for them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockAlert = jest.fn();
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));

import { confirmForgetAccount } from "@/features/auth/services/restorePhraseDialogs";
import { FORGET_THIS_ACCOUNT, wordsForAccountLine } from "@/features/auth/restorePhraseCopy";
import { pressForget } from "@/features/auth/components/forgetPress";
import { rowsAfterForget, type PickerAccount } from "@/features/auth/services/pickerAccounts";
import type { DeviceAccount } from "@/data/crypto/mnemonic/SeedStorage";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

type Button = { text: string; style?: string; onPress?: () => void };

beforeEach(() => mockAlert.mockReset());

describe("1. the approved words", () => {
  it("the line above the field and the text button", () => {
    expect(wordsForAccountLine("Maria")).toBe(
      "This phone no longer holds the key of Maria. Enter its 12 words to use it here.",
    );
    expect(FORGET_THIS_ACCOUNT).toBe("Forget this account");
  });

  it("the confirmation: title, body naming the account, Cancel and a destructive Forget Account", () => {
    void confirmForgetAccount("Maria");
    const [title, body, buttons] = mockAlert.mock.calls[0] as [string, string, Button[]];
    expect(title).toBe("Forget this account?");
    expect(body).toBe(
      "Maria leaves this phone. Other accounts here are not touched. The account is not deleted, but without its 12 words or another device signed in to it, it can't be opened again.",
    );
    expect(buttons.map(b => [b.text, b.style])).toEqual([
      ["Cancel", "cancel"],
      ["Forget Account", "destructive"],
    ]);
  });
});

describe("2. what the confirmation answers", () => {
  const asked = () => {
    const answer = confirmForgetAccount("Maria");
    const [, , buttons, options] = mockAlert.mock.calls[0] as [
      string,
      string,
      Button[],
      { onDismiss?: () => void },
    ];
    return { answer, buttons, options };
  };

  it("Forget Account: true", async () => {
    const { answer, buttons } = asked();
    buttons[1].onPress?.();
    expect(await answer).toBe(true);
  });

  it("Cancel: false", async () => {
    // MUTATION: Cancel answered as the Forget — the account erased on Cancel.
    const { answer, buttons } = asked();
    buttons[0].onPress?.();
    expect(await answer).toBe(false);
  });

  it("closed any other way: false, and a later press changes nothing", async () => {
    const { answer, buttons, options } = asked();
    options.onDismiss?.();
    buttons[1].onPress?.();
    expect(await answer).toBe(false);
  });
});

describe("3. the step and the flow", () => {
  const step = read("src/features/auth/components/RestoreMnemonicStep.tsx");
  const flow = read("src/features/auth/hooks/useAuthFlow.ts");

  it("the button with every forAccount; the key line only when its key is gone", () => {
    // MUTATION: the line drawn for a kept seed — "no longer holds the key" said of a key it holds.
    expect(step).toContain(
      "{forAccount?.keyGone && (\n          <Text style={styles.accountLine}>{wordsForAccountLine(forAccount.name)}</Text>\n        )}",
    );
    // MUTATION: drawn for every typed restore — "I already have an account" names nobody.
    expect(step).toMatch(
      /\{forAccount && \(\s*<TouchableOpacity\s*onPress=\{\(\) => \{\s*Keyboard\.dismiss\(\);\s*void pressForget\(forgetting, setIsForgetting, forAccount\.onForget\);/,
    );
    expect(step.match(/forAccount &&/g)).toHaveLength(1);
    expect(step.match(/wordsForAccountLine\(/g)).toHaveLength(1);
    // The line above the field, the button under Restore and above Back.
    const line = step.indexOf("wordsForAccountLine(forAccount.name)");
    const field = step.indexOf("<PrivateTextInput");
    const restore = step.indexOf("<Text style={styles.restoreButtonText}>Restore</Text>");
    const forget = step.indexOf("{FORGET_THIS_ACCOUNT}");
    const back = step.indexOf("setTimeout(onBack, 250)");
    expect([line < field, restore < forget, forget < back]).toEqual([true, true, true]);
  });

  it("the Forget runs only after the confirmation, for the account the prompt names", () => {
    const body = flow.slice(flow.indexOf("const handleForgetAccount = useCallback("));
    const confirm = body.indexOf("await confirmForgetAccount(target.name)");
    const forget = body.indexOf("await forgetUnsignedAccount(target.rootId)");
    // MUTATION: forgotten before (or without) the confirmation.
    expect(confirm).toBeGreaterThan(-1);
    expect(forget).toBeGreaterThan(confirm);
    expect(body.slice(confirm, forget)).toMatch(
      /logger\.info\("auth\.account_forget_cancelled"\);\s*return;/,
    );
  });

  it("forgotten: the list of the accounts left, or the welcome with none; failed: try again", () => {
    const body = flow.slice(flow.indexOf("const handleForgetAccount = useCallback("));
    expect(body).toMatch(
      /if \(outcome\.kind === "failed"\) \{\s*logger\.warn\("auth\.account_forget_failed", \{ step: outcome\.step \}\);\s*setError\(humanizeError\(undefined\)\);\s*return;/,
    );
    expect(body).toMatch(
      /const rows = await rowsAfterForget\(existingAccount, target\.rootId, outcome\.remaining\);\s*if \(rows\.length > 0\) \{\s*setExistingAccount\(rows\);\s*setStep\("account-picker"\);\s*\} else \{\s*setExistingAccount\(null\);\s*setStep\("welcome"\);/,
    );
    // Timed from the confirmation to the forgotten account.
    expect(body).toMatch(
      /const t0 = Date\.now\(\);[\s\S]*logger\.info\("auth\.account_forgotten", \{\s*remaining: outcome\.remaining\?\.length \?\? null,\s*ms: Date\.now\(\) - t0,\s*\}\);/,
    );
  });

  it("the logs name no account", () => {
    const body = flow.slice(
      flow.indexOf("const handleForgetAccount = useCallback("),
      flow.indexOf("const handleLogout = useCallback("),
    );
    for (const line of body.match(/logger\.\w+\([^;]*;/g) ?? []) {
      expect([line, /rootId|userId|target|wordsFor/.test(line)]).toEqual([line, false]);
    }
  });
});

describe("4. while the Forget runs", () => {
  const step = read("src/features/auth/components/RestoreMnemonicStep.tsx");

  it("the button says it is working from the press until the Forget settles", async () => {
    const latch = { current: false };
    const shown: boolean[] = [];
    let settle!: () => void;
    const forget = jest.fn(() => new Promise<void>(resolve => (settle = resolve)));
    const pressed = pressForget(latch, on => shown.push(on), forget);
    // MUTATION: the spinner set after the Forget — the screen looks frozen while it runs.
    expect(shown).toEqual([true]);
    // A second press while it runs is not a second Forget.
    await pressForget(latch, on => shown.push(on), forget);
    expect(forget).toHaveBeenCalledTimes(1);
    settle();
    await pressed;
    expect(shown).toEqual([true, false]);
    expect(latch.current).toBe(false);
  });

  it("a Forget that throws still gives the button back", async () => {
    const latch = { current: false };
    const shown: boolean[] = [];
    await expect(
      pressForget(
        latch,
        on => shown.push(on),
        async () => {
          throw new Error("refused");
        },
      ),
    ).rejects.toThrow("refused");
    expect([shown, latch.current]).toEqual([[true, false], false]);
  });

  it("the spinner Restore shows, in the Forget button; Restore, the field and Back wait", () => {
    // MUTATION: the text kept while forgetting — nothing says the press was taken.
    expect(step).toMatch(
      /\{isForgetting \? \(\s*<Spinner size=\{20\} tone="onPrimary" \/>\s*\) : \(\s*<Text style=\{styles\.forgetButtonText\}>\{FORGET_THIS_ACCOUNT\}<\/Text>\s*\)\}/,
    );
    expect(step).toContain("const busy = isImporting || isForgetting;");
    // MUTATION: Back left enabled — a tap mid-Forget leaves for a list that still shows it.
    expect(step).toMatch(
      /setTimeout\(onBack, 250\);\s*\}\}\s*activeOpacity=\{0\.7\}\s*disabled=\{busy\}/,
    );
    expect(step).toContain("disabled={!hasEntry || busy}");
    expect(step).toContain("editable={!busy}");
    // No disable left on the import alone.
    expect(step).not.toMatch(/disabled=\{isImporting\}/);
    // The system back waits too.
    const flow = read("src/features/auth/hooks/useAuthFlow.ts");
    expect(flow).toMatch(
      /if \(step === "restore-mnemonic" && wordsFor\) \{[^}]*if \(forgetting\.current\) return true;/,
    );
    // The screen hands the step the Forget's promise, not a fire-and-forget.
    expect(read("src/features/auth/screens/LoginScreen.tsx")).toContain(
      "onForget: handleForgetAccount,",
    );
  });
});

describe("5. the list after a Forget", () => {
  const row = (rootId: string): PickerAccount => ({ username: `n-${rootId}`, rootId });
  const shown = [row("r1"), row("r2"), row("r3")];
  const ids = (...roots: string[]): DeviceAccount[] => roots.map(rootId => ({ rootId }));

  it("the rows shown, less the forgotten one: no names read", async () => {
    const readNamed = jest.fn(async () => [] as DeviceAccount[]);
    // MUTATION: the rows built again from the named list — every account's names opened.
    expect(await rowsAfterForget(shown, "r2", ids("r1", "r3"), readNamed)).toEqual([
      row("r1"),
      row("r3"),
    ]);
    expect(readNamed).not.toHaveBeenCalled();
  });

  it("an account left that no row shows: the list read again", async () => {
    const readNamed = jest.fn(async () => [{ rootId: "r4", username: "four" }] as DeviceAccount[]);
    const rows = await rowsAfterForget(shown, "r2", ids("r1", "r4"), readNamed);
    expect(readNamed).toHaveBeenCalledTimes(1);
    expect(rows.map(r => [r.rootId, r.username])).toEqual([["r4", "four"]]);
  });

  it("the accounts left untold: the rows shown, less the forgotten one", async () => {
    const readNamed = jest.fn(async () => [] as DeviceAccount[]);
    expect(await rowsAfterForget(shown, "r1", null, readNamed)).toEqual([row("r2"), row("r3")]);
    expect(await rowsAfterForget(null, "r1", null, readNamed)).toEqual([]);
    expect(readNamed).not.toHaveBeenCalled();
  });
});
