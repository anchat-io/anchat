/**
 * The sentence under a message from a removed device says what is
 * true, and nothing that suggests a key or a decrypt problem.
 */
import { shutRowText } from "@/ui/MessageBubble/shutRowCopy";

describe("shutRowText", () => {
  it("says a message was sent from a device that was removed, with no key or decrypt wording", () => {
    const text = shutRowText({ senderRevoked: true });
    expect(text).toBe("🚫 Sent from a device that was removed");
    // MUTATION: falls through to the generic line.
    expect(text.toLowerCase()).not.toMatch(/decrypt|key|unable|lock/);
    expect(text).not.toContain("🔒");
  });

  it("says a message waits on the sender's device when no session is held", () => {
    const text = shutRowText({ awaitingSession: true });
    expect(text).toBe("⏳ Waiting for the sender's device");
    // MUTATION: falls through to the generic line — the user is told a lock
    // failed when the sender is simply asked to start over.
    expect(text.toLowerCase()).not.toMatch(/decrypt|key|unable|lock/);
    expect(text).not.toContain("🔒");
  });

  it("keeps every other state's sentence", () => {
    expect(shutRowText({})).toBe("🔒 Unable to decrypt");
    expect(shutRowText({ unsupportedSuite: true })).toBe("⬆️ Update the app to read this message");
    expect(shutRowText({ unopenableHere: true })).toBe("🕓 Sent before this device could read it");
    expect(shutRowText({ notAddressedHere: true })).toBe(
      "📨 Sent before the sender's app knew this device",
    );
    expect(shutRowText({ expiredHere: true })).toBe("⌛ Expired before it reached this device");
    expect(shutRowText({ ownNotKept: true })).toBe(
      "📤 Sent from this device — its text was not kept here",
    );
  });
});
