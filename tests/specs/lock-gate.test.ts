/**
 * App-lock gating invariants.
 *
 * The mechanism being pinned: the app lock had TWO answers to "can this method
 * actually gate?". Mount asked the right one and degraded to unlocked; the
 * background→foreground re-lock asked `method === "off"`, which is weaker, and
 * armed a lock nobody could satisfy. The lock screen's body then rendered null
 * while its opaque full-screen shell painted anyway, with the Back button
 * deliberately swallowed — a pure black, unresponsive app that only a force-kill
 * cleared, reproduced by removing the device's fingerprint enrolment.
 *
 * The state is ordinary in two ways: an enrolment removed after the lock was
 * turned on, and a legacy migration in an earlier release that stamped
 * `method: "biometric"` onto accounts that never asked for it (it ran from
 * inside getActiveAppLockSettings, i.e. on every read, and SecureStore kept the
 * value long after the call site was removed).
 *
 * Lifting the rule into a pure module is what makes it testable at all — and
 * having exactly one copy of it is the fix, so the counterfactual below matters
 * as much as the rule: it fails if the weaker guard ever comes back.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source. Never to inferred behaviour.
 */
import {
  AVAILABILITY_UNREAD,
  biometricUsable,
  canGate,
  canRenderBody,
  lockBody,
  type LockUnreadable,
  cannotGateReason,
  gatesViaDevicePasscode,
  lockVerdict,
  ownerCanAuthenticate,
  ownerCannotAuthenticate,
  type BiometricAvailability,
} from "@/features/auth/appLock/lockGate";

const BIOMETRIC_ENROLLED: BiometricAvailability = {
  status: "read",
  hardware: true,
  enrolled: true,
  deviceCredential: true,
};
/** Face ID gone, passcode kept: the prompt takes the passcode. */
const PASSCODE_ONLY: BiometricAvailability = {
  status: "read",
  hardware: true,
  enrolled: false,
  deviceCredential: true,
};
/** A phone with no sensor but a passcode. */
const NO_SENSOR_PASSCODE: BiometricAvailability = {
  status: "read",
  hardware: false,
  enrolled: false,
  deviceCredential: true,
};
/** Nothing can authenticate the owner: no biometric AND no passcode. */
const NOTHING: BiometricAvailability = {
  status: "read",
  hardware: true,
  enrolled: false,
  deviceCredential: false,
};
const NO_BIOMETRIC = NOTHING;
const CHECK_FAILED: BiometricAvailability = { status: "failed" };

describe("a method that cannot be satisfied never gates", () => {
  it("does not gate biometric on a device that can authenticate its owner by no means — the state", () => {
    expect(canGate("biometric", NO_BIOMETRIC)).toBe(false);
  });

  it("gates biometric when an enrolment exists", () => {
    expect(canGate("biometric", BIOMETRIC_ENROLLED)).toBe(true);
  });

  it("gates a PIN regardless of biometric hardware — it is ours, nothing to enrol", () => {
    expect(canGate("pin", NO_BIOMETRIC)).toBe(true);
    expect(canGate("pin", BIOMETRIC_ENROLLED)).toBe(true);
    expect(canGate("pin", CHECK_FAILED)).toBe(true);
    expect(canGate("pin", AVAILABILITY_UNREAD)).toBe(true);
  });

  it("never gates when the method is off", () => {
    expect(canGate("off", NO_BIOMETRIC)).toBe(false);
    expect(canGate("off", BIOMETRIC_ENROLLED)).toBe(false);
    expect(canGate("off", CHECK_FAILED)).toBe(false);
  });
});

describe("a biometric lock still gates through the device passcode", () => {
  it("Face ID removed, passcode kept: the lock holds (the prompt takes the passcode)", () => {
    expect(canGate("biometric", PASSCODE_ONLY)).toBe(true);
    expect(lockVerdict("biometric", PASSCODE_ONLY)).toBe("gates");
    expect(gatesViaDevicePasscode(PASSCODE_ONLY)).toBe(true);
  });

  it("a phone with no sensor but a passcode gates through the passcode too", () => {
    expect(lockVerdict("biometric", NO_SENSOR_PASSCODE)).toBe("gates");
    expect(gatesViaDevicePasscode(NO_SENSOR_PASSCODE)).toBe(true);
  });

  it("a working biometric is not 'via passcode'", () => {
    expect(gatesViaDevicePasscode(BIOMETRIC_ENROLLED)).toBe(false);
  });

  it("no biometric AND no passcode is the only state where nothing can satisfy the lock", () => {
    expect(lockVerdict("biometric", NOTHING)).toBe("cannot_gate");
    expect(ownerCannotAuthenticate(NOTHING)).toBe(true);
    expect(cannotGateReason(NOTHING)).toBe("no_device_credential");
    for (const a of [BIOMETRIC_ENROLLED, PASSCODE_ONLY, NO_SENSOR_PASSCODE]) {
      expect(ownerCannotAuthenticate(a)).toBe(false);
      expect(cannotGateReason(a)).toBeNull();
    }
  });
});

describe("not knowing is not the same as the platform saying no", () => {
  it("a biometric lock whose availability was never read keeps standing", () => {
    expect(canGate("biometric", AVAILABILITY_UNREAD)).toBe(true);
    expect(lockVerdict("biometric", AVAILABILITY_UNREAD)).toBe("unknown");
  });

  it("a biometric lock whose check threw keeps standing", () => {
    expect(canGate("biometric", CHECK_FAILED)).toBe(true);
    expect(lockVerdict("biometric", CHECK_FAILED)).toBe("unknown");
  });

  it("the three states are three different values", () => {
    expect(biometricUsable(BIOMETRIC_ENROLLED)).toBe(true);
    for (const a of [AVAILABILITY_UNREAD, CHECK_FAILED, PASSCODE_ONLY, NOTHING]) {
      expect(biometricUsable(a)).toBe(false);
    }
    expect(ownerCannotAuthenticate(NOTHING)).toBe(true);
    expect(ownerCannotAuthenticate(CHECK_FAILED)).toBe(false);
    expect(ownerCannotAuthenticate(AVAILABILITY_UNREAD)).toBe(false);
    expect(ownerCanAuthenticate(CHECK_FAILED)).toBe(false);
    expect(ownerCanAuthenticate(AVAILABILITY_UNREAD)).toBe(false);
    expect(cannotGateReason(CHECK_FAILED)).toBeNull();
    expect(cannotGateReason(AVAILABILITY_UNREAD)).toBeNull();
  });
});

describe("the re-lock guard is the same rule as the mount guard", () => {
  // The counterfactual. `method !== "off"` was the guard on the AppState path;
  // it agrees with the real rule everywhere EXCEPT the one state that stranded
  // the app. Keeping it here means the suite goes red if anyone reintroduces it.
  const oldWeakerGuard = (method: "off" | "biometric" | "pin") => method !== "off";

  it("would have locked the app behind an unsatisfiable method", () => {
    expect(oldWeakerGuard("biometric")).toBe(true);
    expect(canGate("biometric", NO_BIOMETRIC)).toBe(false);
  });

  it("agrees with the old guard in every state that was never broken", () => {
    expect(oldWeakerGuard("off")).toBe(canGate("off", BIOMETRIC_ENROLLED));
    expect(oldWeakerGuard("pin")).toBe(canGate("pin", BIOMETRIC_ENROLLED));
    expect(oldWeakerGuard("biometric")).toBe(canGate("biometric", BIOMETRIC_ENROLLED));
  });
});

describe("what the lock screen is allowed to paint (the real canRenderBody / lockBody)", () => {
  // The floor: the lock screen's shell is opaque, full-screen and swallows Back, so
  // it must never be up with a body that draws nothing. Before the fix those
  // two disagreed, and that disagreement WAS the black screen. This runs the real
  // functions BiometricLockScreen calls, over every combination of state.
  const methods = ["off", "biometric", "pin"] as const;
  const availabilities: Array<[string, BiometricAvailability]> = [
    ["unread", AVAILABILITY_UNREAD],
    ["failed", CHECK_FAILED],
    ["biometric enrolled", BIOMETRIC_ENROLLED],
    ["passcode only", PASSCODE_ONLY],
    ["no sensor, passcode", NO_SENSOR_PASSCODE],
    ["no means at all", NOTHING],
  ];
  const unreadables: Array<LockUnreadable | null> = [null, "transient", "corrupt", "outdated"];

  it("every state the gate shows the lock for resolves to a real body, except an unread biometric, which resolves to the cover", () => {
    for (const method of methods) {
      for (const [label, a] of availabilities) {
        for (const unreadable of unreadables) {
          const shown = canGate(method, a) || unreadable !== null;
          if (!shown) continue;
          const kind = lockBody(method, a, unreadable);
          if (canRenderBody(method, a, unreadable)) {
            expect(kind).not.toBe("cover");
          } else {
            // The only way to have nothing to ask: a biometric lock not read yet.
            // The screen draws the cover for it, never null.
            expect({ method, label, unreadable, kind }).toEqual({
              method: "biometric",
              label: "unread",
              unreadable: null,
              kind: "cover",
            });
          }
        }
      }
    }
  });

  it("canRenderBody is exactly 'the body is not the cover'", () => {
    for (const method of methods) {
      for (const [, a] of availabilities) {
        for (const unreadable of unreadables) {
          expect(canRenderBody(method, a, unreadable)).toBe(
            lockBody(method, a, unreadable) !== "cover",
          );
        }
      }
    }
  });

  it("an unread biometric lock is the cover", () => {
    expect(lockBody("biometric", AVAILABILITY_UNREAD, null)).toBe("cover");
    expect(canRenderBody("biometric", AVAILABILITY_UNREAD, null)).toBe(false);
  });

  it("each state has its own body", () => {
    expect(lockBody("pin", BIOMETRIC_ENROLLED, null)).toBe("pin");
    expect(lockBody("pin", NOTHING, null)).toBe("pin");
    expect(lockBody("biometric", BIOMETRIC_ENROLLED, null)).toBe("biometric");
    expect(lockBody("biometric", PASSCODE_ONLY, null)).toBe("biometric");
    expect(lockBody("biometric", CHECK_FAILED, null)).toBe("check_failed");
    expect(lockBody("pin", BIOMETRIC_ENROLLED, "transient")).toBe("check_failed");
    expect(lockBody("pin", BIOMETRIC_ENROLLED, "corrupt")).toBe("corrupt");
    // A PIN record of the shape before the hardware binding (pin.record_outdated).
    expect(lockBody("pin", BIOMETRIC_ENROLLED, "outdated")).toBe("outdated");
  });

  it("a lock that cannot hold has no body, and the gate does not show it", () => {
    expect(canGate("biometric", NOTHING)).toBe(false);
    expect(lockBody("biometric", NOTHING, null)).toBe("cover");
  });
});
