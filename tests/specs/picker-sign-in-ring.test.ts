/**
 * Signing in from the account picker.
 *
 * - The tapped account's avatar stays, with the spinner around it; the label is the step
 *   running now, never a bare "Signing in…" while a step is known.
 * - When the sign-in lands, a green ring closes inside the handoff before the chats open: the
 *   ring's duration is within `SIGN_IN_HANDOFF_MS`, and every wait of the auth flow before
 *   `router.replace` is that one handoff.
 * - The picker draws files: the sign-in avatar is the local copy, no key.
 * - No "Add account"; the waiting label stays.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { motion } from "@/ui/theme/motion";
import { landedFor, SIGN_IN_HANDOFF_MS } from "@/features/auth/services/signInHandoff";

const SRC = path.join(__dirname, "..", "..", "src");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("the green ring fits inside the handoff", () => {
  it("the ring closes over motion.duration.normal, within the 300 ms handoff", () => {
    expect(SIGN_IN_HANDOFF_MS).toBe(300);
    expect(motion.duration.normal).toBeLessThanOrEqual(SIGN_IN_HANDOFF_MS);
    const ring = read("features/auth/components/SignInRing.tsx");
    // MUTATION: a longer duration (motion.duration.slow, 360) here fails.
    expect(ring).toMatch(/withTiming\(1, timingFor\(reduced, motion\.duration\.normal\)\)/);
    expect(ring).toMatch(/landedFor\(state, rootId\)/);
    expect(ring).toMatch(/useSignInLanded\(account\?\.rootId\)/);
  });

  it("only the tapped account signed in turns the ring green", () => {
    const signedIn = { status: "authenticated", rootId: "root-a" };
    expect(landedFor(signedIn, "root-a")).toBe(true);
    // MUTATION: "any account authenticated" fails here.
    expect(landedFor(signedIn, "root-b")).toBe(false);
    expect(landedFor(signedIn, undefined)).toBe(false);
    expect(landedFor({ status: "loading", rootId: "root-a" }, "root-a")).toBe(false);
  });

  it("every wait before the chats open is the one handoff", () => {
    const flow = read("features/auth/hooks/useAuthFlow.ts");
    expect(flow).not.toMatch(/setTimeout\(r, 300\)/);
    expect(
      flow.match(/await waitForSignInHandoff\(\);\s*router\.replace\("\/\(tabs\)"\)/g),
    ).toHaveLength(4);
  });
});

describe("the picker", () => {
  const picker = () => read("features/auth/components/AccountPickerStep.tsx");

  it("holds the tapped account and draws it with the spinner", () => {
    expect(picker()).toMatch(/setTapped\(account\);\s*onAccountTap\(account\.rootId\);/);
    expect(picker()).toMatch(/<SignInRing account=\{signingIn\} \/>/);
    expect(read("features/auth/components/SignInRing.tsx")).toMatch(
      /<Spinner\s+size=\{SIGN_IN_RING_SIZE\}/,
    );
  });

  it("says the running step", () => {
    expect(picker()).toMatch(/signupStep \? SIGNUP_STEP_LABEL\[signupStep\] : "Signing in…"/);
  });

  it("the sign-in avatar is the local file, with no key", () => {
    const ring = read("features/auth/components/SignInRing.tsx");
    const avatar = ring.match(/<UserAvatar[\s\S]*?\/>/)?.[0];
    expect(avatar).toContain("avatarUrl={account.avatarLocalUri}");
    expect(avatar).not.toMatch(/encryptionKey|isUserAvatar/);
  });

  it("keeps the waiting label and has no Add account", () => {
    expect(picker()).toMatch(/account\.waitingLabel \?/);
    expect(picker()).not.toMatch(/Add (an )?account/i);
    expect(picker()).not.toMatch(/TouchableOpacity|ActivityIndicator/);
  });
});
