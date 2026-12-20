/**
 * The notice "Create account" shows first: Cancel creates nothing,
 * Continue reaches the signup that was always there. The decision is pure and
 * held by behaviour; the wiring in `useAuthFlow` / `LoginScreen` is held as
 * source, because the hook needs a rendered React Native tree (the same
 * convention as sign-in-refused-wiring).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SIGNUP_NOTICE_CANCEL_LABEL,
  SIGNUP_NOTICE_CONTINUE_LABEL,
  SIGNUP_NOTICE_INTRO,
  SIGNUP_NOTICE_POINTS,
  SIGNUP_NOTICE_TITLE,
  outcomeOfSignupNotice,
} from "@/features/auth/services/signupNotice";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

describe("the buttons of the signup notice", () => {
  it("Cancel goes back to the welcome step and starts nothing", () => {
    // MUTATION: startSignup true for "cancel" — a seed and a key made on Cancel.
    expect(outcomeOfSignupNotice("cancel")).toEqual({ step: "welcome", startSignup: false });
  });

  it("Continue starts the signup that was always there", () => {
    // MUTATION: startSignup false for "continue" — the notice would be a dead end.
    expect(outcomeOfSignupNotice("continue")).toEqual({ step: "welcome", startSignup: true });
  });
});

describe("the wiring", () => {
  const hook = read("src/features/auth/hooks/useAuthFlow.ts");
  const login = read("src/features/auth/screens/LoginScreen.tsx");
  const welcome = read("src/features/auth/components/WelcomeStep.tsx");

  const between = (src: string, from: string, to: string) => {
    const a = src.indexOf(from);
    expect(a).toBeGreaterThan(-1);
    const b = src.indexOf(to, a);
    expect(b).toBeGreaterThan(a);
    return src.slice(a, b);
  };

  it("Create account opens the notice and calls nothing that makes an account", () => {
    const begin = between(
      hook,
      "const handleBeginSignUp = useCallback(",
      "const handleSignupNotice = useCallback(",
    );
    // MUTATION: handleCreateWallet (or any wallet/storage call) in the opener.
    expect(begin).toContain('setStep("signup-notice")');
    expect(begin).not.toMatch(/handleCreateWallet|create\(|walletStorage|PrefixedWalletStorage/);
    expect(login).toContain("onSignUp={handleBeginSignUp}");
    expect(login).not.toContain("onSignUp={handleCreateWallet}");
    expect(welcome).not.toContain("handleCreateWallet");
  });

  it("the only caller of handleCreateWallet is the notice's Continue, behind the decision", () => {
    // MUTATION: a second caller, or the call outside `outcome.startSignup`.
    expect(hook.match(/await handleCreateWallet\(\)/g)).toHaveLength(1);
    const choice = between(
      hook,
      "const handleSignupNotice = useCallback(",
      "const handleImportAccount = useCallback(",
    );
    expect(choice).toContain("outcomeOfSignupNotice(choice)");
    expect(choice).toContain("if (outcome.startSignup) await handleCreateWallet();");
  });

  it("the hardware/back path from the notice is Cancel: welcome, nothing made", () => {
    const back = between(hook, "const handleBackPress = useCallback(", "const handleLogout");
    // The notice is one of the steps whose back is the welcome, and nothing else is done there.
    expect(back).toMatch(
      /step === "signup-notice" \|\|[\s\S]*?\) \{\s*setStep\("welcome"\);\s*return true;/,
    );
  });

  it("the screen shows the notice for its own step, and Import never passes through it", () => {
    expect(login).toMatch(/step === "signup-notice" && \(\s*<SignupNoticeStep/);
    const imp = between(
      hook,
      "const handleImportAccount = useCallback(",
      "const handleSignIn = useCallback(",
    );
    expect(imp).toContain('setStep("restore-mnemonic")');
    expect(imp).not.toContain("signup-notice");
    expect(login).toContain("onImportAccount={handleImportAccount}");
  });
});

describe("Log In waits for the phone's accounts, inside its own button", () => {
  it("tapped before the accounts are read, the button shows it loading and the list opens after", () => {
    const flow = read("src/features/auth/hooks/useAuthFlow.ts");
    // MUTATION: the list opened at once — an empty list on a slow secure element.
    expect(flow).toMatch(/if \(!accountsRead\) \{\s*setSignInWaiting\(true\);\s*return;/);
    // MUTATION: set only on success — a Log In tapped early waits for ever.
    expect(flow).toMatch(/\} finally \{[^}]*setAccountsRead\(true\);/s);
    const welcome = read("src/features/auth/components/WelcomeStep.tsx");
    expect(welcome).toMatch(/signInWaiting \? \(\s*<Spinner/);
  });
});

describe("the words", () => {
  it("say the ticket's text, with the app's own names", () => {
    expect(SIGNUP_NOTICE_TITLE).toBe("Before you begin");
    expect(SIGNUP_NOTICE_INTRO).toBe(
      "Creating your account takes a few minutes. Along the way you'll get your recovery phrase and your 6 recovery words. They are the only way back into your account if you lose this phone, and nobody, us included, can recover them for you.",
    );
    const lines = SIGNUP_NOTICE_POINTS.map(parts => parts.map(p => p.text).join(""));
    expect(lines).toEqual([
      "Have a pen and paper ready to write them down. Don't take a screenshot or save them in another app.",
      "Do this somewhere quiet, on your own, where nobody can see your screen.",
    ]);
    expect(
      SIGNUP_NOTICE_POINTS.flat()
        .filter(p => p.bold)
        .map(p => p.text),
    ).toEqual(["pen and paper", "somewhere quiet, on your own"]);
    expect([SIGNUP_NOTICE_CANCEL_LABEL, SIGNUP_NOTICE_CONTINUE_LABEL]).toEqual([
      "Cancel",
      "Continue",
    ]);
  });
});
