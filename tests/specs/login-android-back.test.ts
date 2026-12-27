/**
 * Android's back on the login screens goes one step back.
 *
 * The account picker's own back arrow and swipe called `handleBackPress`, but
 * the system's back (the edge gesture, the key) reached nobody on the login
 * screen, and Android closed the app. LoginScreen now hears it, hands it to
 * `handleBackPress`, and leaves it to the system only where that has no step
 * behind (the welcome) — so the app closes from the welcome alone.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../../src", rel), "utf8");

describe("Android's back on the login screens", () => {
  const screen = read("features/auth/screens/LoginScreen.tsx");
  const flow = read("features/auth/hooks/useAuthFlow.ts");

  it("LoginScreen hands the system back to handleBackPress", () => {
    // MUTATION: removing the listener closes the app from the account picker again.
    expect(screen).toMatch(/BackHandler\.addEventListener\("hardwareBackPress"/);
    expect(screen).toMatch(/isVerifying \? true : handleBackPress\(\)/);
    expect(screen).toMatch(/sub\.remove\(\)/);
  });

  it("handleBackPress says whether it moved, and the account picker moves", () => {
    const body = flow.slice(
      flow.indexOf("const handleBackPress = useCallback("),
      flow.indexOf("}, [step, wordsFor]);"),
    );
    expect(body).toMatch(/\(\): boolean =>/);
    expect(body).toMatch(/step === "account-picker"/);
    // The welcome has no step behind it: false, so the system closes the app there only.
    expect(body).not.toMatch(/step === "welcome"/);
    expect(body.trim().endsWith("return false;")).toBe(true);
  });
});
