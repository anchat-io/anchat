/**
 * What a refusal means for the row that stays shut.
 *
 * Until now every unopened group row was drawn as "waiting for the key" —
 * including the ones that can provably never open here. Each case below is a
 * refusal and the one answer the screen may give for it.
 */
import { directOpenState, groupOpenState } from "@/core/use-cases/messages/openVerdict";

describe("groupOpenState", () => {
  it("waits for a key that has not arrived", () => {
    expect(groupOpenState("awaiting-key")).toBe("awaiting-key");
  });

  it("calls a message sealed before this device held the chain never-openable", () => {
    // The chain was handed over at a later position: the key for this message
    // was spent before this device ever had it.
    expect(groupOpenState("refused", "replayed")).toBe("unopenable");
  });

  it("calls a message under a retired epoch never-openable", () => {
    expect(groupOpenState("retired-epoch")).toBe("unopenable");
  });

  it("calls an integrity failure refused, not waiting", () => {
    expect(groupOpenState("refused", "bad-signature")).toBe("refused");
    expect(groupOpenState("malformed")).toBe("refused");
  });
});

describe("directOpenState", () => {
  it("waits for a sender this device cannot judge yet", () => {
    expect(directOpenState("initiator-unverified")).toBe("awaiting-sender");
  });

  it("calls a judged-and-refused sender refused", () => {
    expect(directOpenState("initiator-refused")).toBe("refused");
    expect(directOpenState("bad-envelope")).toBe("refused");
  });

  it("names a message from a device its account removed apart from a refused one", () => {
    // MUTATION: folded into "refused" — a genuine message shown as a failed one.
    expect(directOpenState("sender-device-revoked")).toBe("sender-device-revoked");
    expect(directOpenState("initiator-refused")).toBe("refused");
  });

  it("names a message the sender did not seal to this device, apart from never-openable", () => {
    // MUTATION: "unopenable" — a placeholder its sender can be asked to fill
    // shares a name with what nothing will ever open.
    expect(directOpenState("not-addressed-to-this-device")).toBe("not-addressed");
    expect(groupOpenState("unversioned")).toBe("unopenable");
  });
});

describe("update-required and a local fault, apart from a refusal", () => {
  it("a body this build cannot read is update-required, never refused", () => {
    // MUTATION: folded into "refused" — drawn "Unable to decrypt", and nothing says update.
    expect(groupOpenState("unsupported-suite", "suite 42")).toBe("update-required");
    expect(groupOpenState("unsupported-extension", "sealed extension 99")).toBe("update-required");
  });

  it("a fault of this device records nothing: it is not the sender's refusal", () => {
    // MUTATION: "refused" — a lane stall marks a readable message unreadable for good.
    expect(groupOpenState("reopen-failed", "the seal failed")).toBeNull();
    expect(groupOpenState("reopen-write-failed")).toBeNull();
    expect(groupOpenState("bound-field-mismatch")).toBe("refused");
  });
});
