/**
 * Settings' Biometric row says WHY a lock holds or does not, in four
 * different sentences for four different facts (lockCopy.ts). The facts are
 * never merged into one "unavailable".
 */
import { biometricRowSub } from "@/features/auth/appLock/lockCopy";
import { AVAILABILITY_UNREAD, type BiometricAvailability } from "@/features/auth/appLock/lockGate";

const read = (enrolled: boolean, deviceCredential: boolean): BiometricAvailability => ({
  status: "read",
  hardware: true,
  enrolled,
  deviceCredential,
});

describe("the Biometric row's sub-line", () => {
  it("a check that threw names the failure, with its support code", () => {
    expect(biometricRowSub("biometric", { status: "failed" })).toContain("LOCK-001");
  });

  it("a working biometric says so", () => {
    expect(biometricRowSub("biometric", read(true, true))).toContain("Face ID / Touch ID");
  });

  it("only a passcode: says the passcode unlocks the app", () => {
    expect(biometricRowSub("biometric", read(false, true))).toContain("passcode unlocks the app");
  });

  it("no means at all on a selected biometric lock: 'Not active', with the reason", () => {
    const sub = biometricRowSub("biometric", read(false, false));
    expect(sub).toContain("Not active");
    expect(sub).toContain("no passcode or biometric");
  });

  it("no means at all on an unselected row: 'Unavailable'", () => {
    expect(biometricRowSub("off", read(false, false))).toContain("Unavailable");
  });

  it("not read yet is not 'unavailable'", () => {
    const sub = biometricRowSub("biometric", AVAILABILITY_UNREAD);
    expect(sub).not.toContain("Unavailable");
    expect(sub).not.toContain("Not active");
  });

  it("the four facts are four different sentences", () => {
    const sentences = [
      biometricRowSub("biometric", { status: "failed" }),
      biometricRowSub("biometric", read(true, true)),
      biometricRowSub("biometric", read(false, true)),
      biometricRowSub("biometric", read(false, false)),
    ];
    expect(new Set(sentences).size).toBe(4);
  });
});
