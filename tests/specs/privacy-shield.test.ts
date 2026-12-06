/**
 * Privacy-shield policy invariants.
 *
 * The mechanism being pinned: the shield is raised by an AppState event and can
 * only be lowered by another one. RN's Android AppStateModule drops those events
 * silently while the react instance is being torn down or re-attached — pressing
 * Back destroys the Activity while the JS context survives, so `background`
 * lands and the `active` on return may not. Nothing else re-derives it, so the
 * overlay outlives the background it was meant to cover.
 *
 * NOT a regression test, despite being written during that
 * investigation. The reports describe an UNRESPONSIVE screen, and this
 * overlay carries `pointerEvents="none"` — touches pass straight through it — so
 * it does not explain what they see and that problem stays open on its own track.
 * What this file pins is the defect the investigation turned up on the way: an
 * overlay that could outlive the foreground on a platform where it protected
 * nothing to begin with.
 *
 * Lifting the decision into a pure module is what makes that testable at all.
 * The failure is a lifecycle sequence, and a sequence replays here
 * deterministically on any machine, with no device and no luck.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source. Never to inferred behaviour.
 */
import {
  isShieldSupported,
  shieldStateFor,
  type ShieldAppState,
} from "@/features/auth/appLock/privacyShield";

const ALL_STATES: ShieldAppState[] = ["active", "background", "inactive", "extension", "unknown"];

/**
 * Mirrors BiometricAuthGate's adapter: subscribe only where the shield is
 * supported, then fold the DELIVERED events through the policy. `delivered` is
 * what JS actually received — the whole problem lives in the gap between that
 * and what the OS did.
 */
function runShield(platform: string, delivered: ShieldAppState[], lockEngaged = false): boolean {
  if (!isShieldSupported(platform)) return false;
  return delivered.reduce<boolean>(
    (_prev, event) => shieldStateFor(event, lockEngaged),
    /* initial */ false,
  );
}

describe("the shield cannot strand the Android foreground", () => {
  it("never renders on Android, for any state RN can deliver", () => {
    for (const state of ALL_STATES) {
      expect(runShield("android", [state])).toBe(false);
      expect(runShield("android", [state], /* lockEngaged */ true)).toBe(false);
    }
  });

  it("stays down on Android when the `active` event on return is dropped", () => {
    // Back destroys the Activity → `background` is delivered. The user reopens
    // the app → `onHostResume` fires natively, but the event is swallowed by the
    // `hasActiveReactInstance()` guard, so JS is never told. This array IS the
    // bug: everything the listener ever saw.
    expect(runShield("android", ["background"])).toBe(false);
  });

  it("would have stranded on the same sequence if Android were still supported", () => {
    // The counterfactual — without it the two assertions above pass on a policy
    // that simply never shields anywhere, and this file would be worthless. iOS
    // keeps the shield because iOS is where it protects something AND where the
    // event is not dropped: the app is not torn down while it is foreground.
    expect(runShield("ios", ["background"])).toBe(true);
  });
});

describe("iOS behaviour preserved", () => {
  it("shields on background, the floor case", () => {
    expect(shieldStateFor("background", /* lockEngaged */ false)).toBe(true);
    expect(shieldStateFor("background", /* lockEngaged */ true)).toBe(true);
  });

  it("shields on inactive — that is when iOS captures the app-switcher snapshot", () => {
    // Shielding only on `background` would be too late: the snapshot is already
    // taken by then, which is the entire reason the shield covers `inactive` too.
    expect(shieldStateFor("inactive", /* lockEngaged */ false)).toBe(true);
  });

  it("does NOT shield on an inactive raised by the Face ID sheet (196a4b54)", () => {
    // The lock screen already hides content while it is engaged, so skipping the
    // shield leaks nothing — and covering here flashed the blur on every unlock.
    expect(shieldStateFor("inactive", /* lockEngaged */ true)).toBe(false);
  });

  it("clears on active", () => {
    expect(shieldStateFor("active", /* lockEngaged */ false)).toBe(false);
    expect(shieldStateFor("active", /* lockEngaged */ true)).toBe(false);
  });

  it("stays down across a full Face ID unlock round trip", () => {
    // active → inactive (prompt) → active (unlocked). The `inactive` here is read
    // with the lock engaged, which is why the shield must never come up.
    expect(runShield("ios", ["active", "inactive", "active"], /* lockEngaged */ true)).toBe(false);
  });
});

describe("platform gate", () => {
  it("allows iOS and nothing else", () => {
    expect(isShieldSupported("ios")).toBe(true);
    expect(isShieldSupported("android")).toBe(false);
    expect(isShieldSupported("web")).toBe(false);
  });
});
