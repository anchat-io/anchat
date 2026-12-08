/**
 * The typed restore and the phrases it must not take as they are.
 *
 *   - A phrase anyone could guess (all one word, too few distinct words, a
 *     BIP-39 reference test vector) is refused when Restore is pressed, before
 *     any key is derived or anything is sent.
 *   - A phrase the server knows no account for is never made into a new
 *     account: the dialog says so with one button, Back, and the attempt is
 *     undone (device-bound-session-restore.test.ts holds what the undo removes).
 *
 * The rule and the dialogs are held by behaviour; the wiring in
 * `RestoreMnemonicStep` / `useAuthFlow` as source, because both need a rendered
 * React Native tree (the convention of signup-notice and sign-in-refused-wiring).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { MIN_DISTINCT_WORDS, isGuessablePhrase } from "@/data/crypto/mnemonic/guessablePhrase";

const mockAlert = jest.fn();
jest.mock("@/shared/alert", () => ({ showAlert: (...args: unknown[]) => mockAlert(...args) }));

import {
  refuseGuessablePhrase,
  tellNoAccountFound,
} from "@/features/auth/services/restorePhraseDialogs";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");
const repeat = (word: string, n: number) => Array(n).fill(word).join(" ");

/** n words with exactly `distinct` different ones (the list's first words, the last one repeated). */
function phraseWithDistinct(n: number, distinct: number): string {
  const words = wordlist.slice(0, distinct);
  while (words.length < n) words.push(words[distinct - 1]);
  return words.join(" ");
}

/** P(a uniform n-word phrase over 2048 words has at most k distinct words), exactly. */
function probAtMostDistinct(n: number, k: number): number {
  const N = 2048n;
  // Stirling numbers of the second kind, S(n, j), by the recurrence.
  const S: bigint[][] = Array.from({ length: n + 1 }, () => Array(n + 1).fill(0n));
  S[0][0] = 1n;
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= i; j++) S[i][j] = BigInt(j) * S[i - 1][j] + S[i - 1][j - 1];
  let favourable = 0n;
  for (let j = 1; j <= k; j++) {
    let falling = 1n;
    for (let i = 0n; i < BigInt(j); i++) falling *= N - i;
    favourable += S[n][j] * falling;
  }
  // Scaled to keep the precision of a double.
  const scale = 10n ** 30n;
  return Number((favourable * scale) / N ** BigInt(n)) / 1e30;
}

describe("a guessable phrase", () => {
  it('"tree" twelve times passes the checksum and is refused', () => {
    // MUTATION: drop the all-one-word rule and the distinct-count rule.
    const tree = repeat("tree", 12);
    expect(validateMnemonic(tree, wordlist)).toBe(true);
    expect(isGuessablePhrase(tree)).toBe(true);
    expect(isGuessablePhrase(`  TREE ${repeat("tree", 11)} `)).toBe(true);
    expect(isGuessablePhrase(repeat("zoo", 24))).toBe(true);
  });

  it("too few distinct words are refused, the threshold's count is taken", () => {
    // MUTATION: a threshold one lower (7 / 17) or one higher (9 / 19).
    expect(isGuessablePhrase(phraseWithDistinct(12, 7))).toBe(true);
    expect(isGuessablePhrase(phraseWithDistinct(12, 8))).toBe(false);
    expect(isGuessablePhrase(phraseWithDistinct(24, 17))).toBe(true);
    expect(isGuessablePhrase(phraseWithDistinct(24, 18))).toBe(false);
  });

  it("the threshold is the largest that refuses a random phrase with probability below 1e-9", () => {
    // MUTATION: MIN_DISTINCT_WORDS other than { 12: 8, 24: 18 }.
    for (const n of [12, 24] as const) {
      const min = MIN_DISTINCT_WORDS[n];
      expect(probAtMostDistinct(n, min - 1)).toBeLessThan(1e-9);
      expect(probAtMostDistinct(n, min)).toBeGreaterThan(1e-9);
    }
  });

  it("each BIP-39 reference test vector is refused", () => {
    // MUTATION: remove the test-vector list (or any of these from it).
    const vectors = [
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
      "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
      "ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic",
      "scheme spot photo card baby mountain device kick cradle pact join borrow",
      "cat swing flag economy stadium alone churn speed unique patch report train",
      "vessel ladder alter error federal sibling chat ability sun glass valve picture",
      "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length",
      "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside",
      "all hour make first leader extend hole alien behind guard gospel lava path output census museum junior mass reopen famous sing advance salt reform",
      "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold",
    ];
    for (const v of vectors) {
      expect(validateMnemonic(v, wordlist)).toBe(true);
      expect(isGuessablePhrase(v)).toBe(true);
    }
  });

  it("a random phrase is taken", () => {
    // MUTATION: refuse every phrase.
    for (let i = 0; i < 50; i++) {
      expect(isGuessablePhrase(generateMnemonic(wordlist, 128))).toBe(false);
      expect(isGuessablePhrase(generateMnemonic(wordlist, 256))).toBe(false);
    }
  });
});

describe("the dialogs", () => {
  beforeEach(() => mockAlert.mockReset());

  it("the refusal says the owner's words, with one button", () => {
    refuseGuessablePhrase();
    expect(mockAlert).toHaveBeenCalledWith(
      "This phrase isn't safe",
      "These words follow a pattern anyone could guess, so an account on them could be taken by someone else. Use the 12 words AnChat gave you, or create a new account.",
      [{ text: "OK" }],
    );
  });

  const told = () => {
    const pending = tellNoAccountFound();
    const [title, body, buttons, options] = mockAlert.mock.calls[0];
    return { pending, title, body, buttons, options };
  };

  it("no account found: the owner's words and one button, Back", () => {
    // MUTATION: a second button (a way to make an account from typed words).
    const { title, body, buttons } = told();
    expect(title).toBe("No account found");
    expect(body).toBe(
      "No account uses these words. Check them and try again, or go back and create a new account.",
    );
    expect(buttons.map((b: { text: string }) => b.text)).toEqual(["Back"]);
  });

  it("Back, or closing it any other way, ends the dialog", async () => {
    // MUTATION: Back resolves nothing (the restore never returns to the field).
    const a = told();
    a.buttons[0].onPress();
    await expect(a.pending).resolves.toBeUndefined();
    mockAlert.mockReset();
    const b = told();
    b.options.onDismiss();
    await expect(b.pending).resolves.toBeUndefined();
  });
});

describe("the wiring", () => {
  const between = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    expect(a).toBeGreaterThan(-1);
    const b = src.indexOf(to, a);
    expect(b).toBeGreaterThan(a);
    return src.slice(a, b);
  };

  it("Restore refuses a guessable phrase before the restore runs", () => {
    // MUTATION: drop the check, or move it after onRestore.
    const step = read("src/features/auth/components/RestoreMnemonicStep.tsx");
    const press = between(step, "const handleRestore = useCallback(", "}, [mnemonic, onRestore]);");
    const check = press.indexOf("if (isGuessablePhrase(mnemonic)) {");
    expect(check).toBeGreaterThan(-1);
    const refusal = press.slice(check, press.indexOf("}", check));
    expect(refusal).toContain("refuseGuessablePhrase();");
    expect(refusal).toContain("return;");
    expect(check).toBeLessThan(press.indexOf("onRestore("));
    expect(check).toBeLessThan(press.indexOf("setIsImporting(true)"));
  });

  const hook = read("src/features/auth/hooks/useAuthFlow.ts");

  it("no account for a typed phrase is never a signup: answered on the lookup, before it", () => {
    // MUTATION: the typed phrase's no-account answer falls through to
    // setStep("username"), or is answered before the lookup.
    const auth = between(
      hook,
      "const handleAuthenticate = useCallback(",
      "const handleCreateWallet",
    );
    const lookup = auth.indexOf('getUserByWallet(signerAddress, "SOL")');
    const typed = auth.indexOf("if (typedPhrase) {");
    const signup = auth.indexOf('setStep("username")');
    expect(lookup).toBeGreaterThan(-1);
    expect(typed).toBeGreaterThan(lookup);
    expect(signup).toBeGreaterThan(typed);
    const branch = auth.slice(typed, auth.indexOf("}", typed));
    expect(branch).toContain('return "no-account";');
    // One server lookup, the one the flow always made.
    expect(auth.match(/getUserByWallet\(/g)).toHaveLength(1);
  });

  it("no code path makes an account from typed words", () => {
    // MUTATION: a "create from these words" choice brought back.
    expect(hook).not.toMatch(/askNoAccountFound|NO_ACCOUNT_CREATE/);
    expect(read("src/features/auth/restorePhraseCopy.ts")).not.toMatch(/Create new account/);
  });

  it("only the typed phrase is held to it: not a link, a create or an account tap", () => {
    // MUTATION: restoreFromPhrase passes false (or nothing) for the typed phrase.
    const restore = between(
      hook,
      "const restoreFromPhrase = useCallback(",
      "const handleRestoreMnemonic",
    );
    expect(restore).toMatch(
      /const outcome = await handleAuthenticate\(\s*rootId,\s*account,\s*linked \? \{ expectUserId: linked\.userId \} : undefined,\s*!linked,\s*\)/,
    );
    expect(hook.match(/handleAuthenticate\([^)]*!linked/g)).toHaveLength(1);
    expect(hook).toContain("await handleAuthenticate(rootId, account);");
    expect(hook).toContain("await handleAuthenticate(targetRootId, account);");
  });
});
