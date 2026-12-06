/**
 * The screens that show or take the 12 words.
 *
 *   #22 no "I forgot my recovery phrase": in v2 the identity derives from the
 *       seed, so a phrase made for an existing account is not that account's.
 *       No code path generates a phrase for an existing rootId.
 *   #21/#30 every such screen holds the screen-capture block while it shows.
 *   every word field is private whatever the keyboard-suggestions setting says.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const SRC = path.resolve(__dirname, "../../src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const WORD_SCREENS = [
  "features/auth/components/MnemonicStep.tsx",
  "features/auth/components/RestoreMnemonicStep.tsx",
  "features/auth/components/VerifyRecoveryPhraseStep.tsx",
];

describe("no forgotten-phrase path", () => {
  // MUTATION (restore the button, the handler or the step): a name below matches.
  it("the button, the handler, the step and the flag are gone", () => {
    const names =
      /handleForgotRecovery|isForgotRecoveryFlow|create-new-recovery|existingUserForForgot|I Forgot My Recovery Phrase|onForgot=/;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        // BiometricLockScreen's own "Forgot PIN" prop is another thing.
        else if (
          /\.tsx?$/.test(e.name) &&
          !p.endsWith("BiometricLockScreen.tsx") &&
          names.test(fs.readFileSync(p, "utf8"))
        )
          offenders.push(path.relative(SRC, p));
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });

  // MUTATION (generate a phrase in the step again): the call appears outside the crypto module.
  it("nothing outside the crypto module makes a phrase or derives one under a rootId", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (p.endsWith(path.join("data", "crypto", "mnemonic"))) continue;
        if (e.isDirectory()) walk(p);
        else if (
          /\.tsx?$/.test(e.name) &&
          /MnemonicManager\.generateMnemonic|saveSeedFromMnemonic/.test(fs.readFileSync(p, "utf8"))
        )
          offenders.push(path.relative(SRC, p));
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });

  it("the words step takes the phrase and seed create() made, and makes none", () => {
    const step = read("features/auth/components/MnemonicStep.tsx");
    expect(step).toMatch(/initialMnemonic: string;/);
    expect(step).toMatch(/initialSeed: Uint8Array;/);
    expect(step).toMatch(/SeedStorage\.saveSeed\(rootId, initialSeed\)/);
  });

  it("the restore screen offers Log out and says what coming back takes", () => {
    const verify = read("features/auth/components/VerifyRecoveryPhraseStep.tsx");
    expect(verify).toMatch(/another device that already has it approves this one/);
    expect(verify).toMatch(/handleLogoutPress/);
  });
});

describe("capture block and private fields", () => {
  it.each(WORD_SCREENS)("%s holds the capture block while mounted", rel => {
    const src = read(rel);
    // MUTATION (drop either call): the words can be screenshotted or the block leaks.
    expect(src).toMatch(/acquireScreenCaptureBlock\(CAPTURE_OWNER\)/);
    expect(src).toMatch(/return \(\) => releaseScreenCaptureBlock\(CAPTURE_OWNER\)/);
  });

  it.each([
    "features/auth/components/RestoreMnemonicStep.tsx",
    "features/auth/components/WordInput.tsx",
  ])("every field in %s is alwaysPrivate", rel => {
    const src = read(rel);
    const fields = src.match(/<PrivateTextInput\b[\s\S]*?\/>/g) ?? [];
    expect(fields.length).toBeGreaterThan(0);
    for (const f of fields) expect(f).toMatch(/\balwaysPrivate\b/);
  });

  it("VerifyRecoveryPhraseStep takes its words through WordInput only", () => {
    const src = read("features/auth/components/VerifyRecoveryPhraseStep.tsx");
    expect(src).not.toMatch(/TextInput/);
    expect(src).toMatch(/<WordInput /);
  });

  it("both copy paths use the one clipboard helper", () => {
    expect(read("features/auth/components/MnemonicStep.tsx")).toMatch(/secretClipboard\.copy\(/);
    expect(read("features/settings/screens/ShowRecoveryPhraseScreen.tsx")).toMatch(
      /secretClipboard\.copy\(/,
    );
    expect(read("features/auth/components/MnemonicStep.tsx")).not.toMatch(
      /Clipboard\.setStringAsync/,
    );
    expect(read("features/settings/screens/ShowRecoveryPhraseScreen.tsx")).not.toMatch(
      /Clipboard\.setStringAsync/,
    );
  });
});

describe("the recovery-phrase field is judged on Restore, never mid-typing", () => {
  const src = read("features/auth/components/RestoreMnemonicStep.tsx");

  // MUTATION (judge in render again): a 12-word phrase showed the recovery-words
  // note at its 6th word, and a 24-word one at its 18th.
  it("the judgement runs inside the Restore handler only", () => {
    expect(src).not.toMatch(/looksLikeRecoveryWords/);
    const calls = src.match(/judgeRestoreEntry\(/g) ?? [];
    expect(calls).toHaveLength(1);
    const handler = src.match(
      /const handleRestore = useCallback\(async \(\) => \{[\s\S]*?\n {2}\}, \[/,
    );
    expect(handler?.[0]).toContain("judgeRestoreEntry(mnemonic)");
    expect(handler?.[0]).toContain("setEntryNote(recoveryWordsInSeedField)");
    expect(handler?.[0]).toContain("setEntryNote(recoveryPhraseWordCount(judged.words))");
  });

  it("Restore is enabled for any entry, and an edit clears the note", () => {
    expect(src).toMatch(/disabled=\{!hasEntry \|\| isImporting\}/);
    expect(src).toMatch(/const hasEntry = wordCount > 0;/);
    expect(src).toMatch(/onChangeText=\{onChangeMnemonic\}/);
    expect(src).toMatch(/setMnemonic\(text\);\s*setEntryNote\(null\);/);
  });
});
