/**
 * The signup screen says the step that is running.
 *
 * The welcome step cycled four lines on a 2.5 s timer ("Creating your
 * account...", "Setting up encryption...", ...) whatever the signup was doing,
 * so a slow step looked like the same text coming back again and again. Now the flow's own step runner reports each step as it starts
 * (`reportingStep`), `useAuthFlow` holds it, and the welcome step and the
 * account picker draw `SIGNUP_STEP_LABEL[step]`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  reportingStep,
  SIGNUP_STEP_LABEL,
  type SignupStep,
} from "@/features/auth/services/signupSteps";
import { logger } from "@/infrastructure/logger";

const SRC = path.resolve(__dirname, "../../src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

afterEach(() => jest.restoreAllMocks());

describe("reportingStep", () => {
  it("says the step before it runs, then times it and hands back its result", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const seen: Array<{ step: SignupStep; ranYet: boolean }> = [];
    let ran = false;
    const step = reportingStep(s => seen.push({ step: s, ranYet: ran }));

    const out = await step("wallet_create", async () => {
      ran = true;
      return 42;
    });

    // MUTATION: calling onStart after `run` makes ranYet true.
    expect(seen).toEqual([{ step: "wallet_create", ranYet: false }]);
    expect(out).toBe(42);
    expect(info).toHaveBeenCalledWith(
      "signup.step",
      expect.objectContaining({ step: "wallet_create" }),
    );
  });

  it("a step that throws is still reported, and the error goes on", async () => {
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    const seen: SignupStep[] = [];
    const step = reportingStep(s => seen.push(s));
    await expect(
      step("attest", async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(seen).toEqual(["attest"]);
  });

  it("every step has a line of its own", () => {
    const lines = Object.values(SIGNUP_STEP_LABEL);
    expect(lines.every(l => l.length > 0)).toBe(true);
    expect(new Set(lines).size).toBe(lines.length);
  });
});

describe("the screens draw the running step, never a timer", () => {
  it("the welcome step has no rotating messages", () => {
    const text = read("features/auth/components/WelcomeStep.tsx");
    // MUTATION: putting the setInterval of loading messages back fails here.
    expect(text).not.toMatch(/setInterval|loadingMessages/);
    expect(text).toMatch(/SIGNUP_STEP_LABEL\[signupStep\]/);
  });

  it("the account picker says the running step", () => {
    expect(read("features/auth/components/AccountPickerStep.tsx")).toMatch(
      /SIGNUP_STEP_LABEL\[signupStep\]/,
    );
  });

  it("every step of useAuthFlow goes through the reporting runner", () => {
    const text = read("features/auth/hooks/useAuthFlow.ts");
    // MUTATION: one `await signupStep(` left in the hook is a step the screen never names.
    expect(text).not.toMatch(/\bsignupStep\(/);
    expect(text).toMatch(/reportingStep\(setSignupStepNow\)/);
    expect(
      read("features/auth/screens/LoginScreen.tsx").match(/signupStep=\{signupStepNow\}/g),
    ).toHaveLength(2);
  });
});
