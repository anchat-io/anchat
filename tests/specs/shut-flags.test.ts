/**
 * "Waiting" and "never" are different pixels.
 *
 * Every shut group row used to render "waiting for the key", forever —
 * including rows that could provably never open and rows that were refused.
 * The mapping from verdict to what is drawn is held here.
 */
import { shutFlagsFor } from "@/presentation/hooks/shutFlags";

describe("shutFlagsFor", () => {
  it("draws a row that can never open as such, not as waiting", () => {
    expect(shutFlagsFor(false, "unopenable")).toEqual({ decrypt_unopenable: true });
    // Its own words: the device was there, the sender's app did not know it.
    expect(shutFlagsFor(false, "not-addressed")).toEqual({ decrypt_not_addressed: true });
  });

  it("draws a refused row as an error", () => {
    expect(shutFlagsFor(false, "refused")).toEqual({ decrypt_error: true });
  });

  it("draws a sender not yet judged as pending, without re-trying it", () => {
    expect(shutFlagsFor(false, "awaiting-sender")).toEqual({ decrypt_pending: true });
  });

  it("draws a session not held as its own wait, never as a key in flight", () => {
    // MUTATION: awaiting-session back to `decrypt_pending` — a skeleton, and
    // ChatScreen's "whole window pending" spinner over a conversation whose
    // every message waits on a session: "Loading messages…" for good, with the
    // request to the sender (drawn under the bubble) never on screen.
    const flags = shutFlagsFor(false, "awaiting-session");
    expect(flags).toEqual({ decrypt_awaiting_session: true });
    expect(flags).not.toHaveProperty("decrypt_pending");
    // And a decrypt would not change it: it is drawn from the verdict.
    expect(shutFlagsFor(true, "awaiting-session")).toBeNull();
  });

  it("draws a body the server expired as expired, not as unable to decrypt", () => {
    // MUTATION: folded into "refused" — 🔒 for a message that aged out.
    expect(shutFlagsFor(false, "expired")).toEqual({ decrypt_expired: true });
  });

  it("draws a message this device sent and keeps no copy of as such, never as waiting", () => {
    // MUTATION: left to the decrypt — a spinner for a key no device will send.
    expect(shutFlagsFor(false, "sent-here-not-kept")).toEqual({ decrypt_own_not_kept: true });
  });

  it("draws a message from a removed device as that, never as an error", () => {
    // MUTATION: left out of the switch — null, so the decrypt runs and draws 🔒.
    expect(shutFlagsFor(false, "sender-device-revoked")).toEqual({ decrypt_sender_revoked: true });
    expect(shutFlagsFor(true, "sender-device-revoked")).toBeNull();
  });

  it("draws a body this build cannot read as update the app, never as an error", () => {
    // MUTATION: left out of the switch — null, so the decrypt runs; or folded into
    //   "refused" — 🔒 for a message an update would open.
    expect(shutFlagsFor(false, "update-required")).toEqual({ decrypt_unsupported: true });
    expect(shutFlagsFor(true, "update-required")).toBeNull();
  });

  it("sends a row waiting for a KEY through the decrypt, which is where it asks for it", () => {
    expect(shutFlagsFor(false, "awaiting-key")).toBeNull();
  });

  it("leaves an unjudged row, and one this device already opened, to the decrypt", () => {
    expect(shutFlagsFor(false, null)).toBeNull();
    // A stale verdict must never hide a readable copy.
    expect(shutFlagsFor(true, "refused")).toBeNull();
  });
});
