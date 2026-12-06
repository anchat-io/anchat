/**
 * Ids other people see are drawn from the CSPRNG: message
 * ids every group member reads, sender-key distribution ids and archive-key
 * share ids, on some of which the server keys mailboxes. A predictable id is
 * one a member can squat before it is written.
 */
import { generateUUID, isValidUUID } from "@/shared/uuid";

describe("generateUUID", () => {
  it("is a well-formed v4 UUID", () => {
    for (let i = 0; i < 100; i++) expect(isValidUUID(generateUUID())).toBe(true);
  });

  it("draws from crypto.getRandomValues, never Math.random", () => {
    // MUTATION: a Math.random generator calls Math.random here.
    const spy = jest.spyOn(Math, "random");
    const draw = jest.spyOn(globalThis.crypto, "getRandomValues");
    generateUUID();
    expect(spy).not.toHaveBeenCalled();
    expect(draw).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    draw.mockRestore();
  });

  it("refuses to hand out an id when the platform has no CSPRNG", () => {
    // MUTATION: dropping the check fails later, on a TypeError, not by name.
    const real = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
    try {
      expect(() => generateUUID()).toThrow(/getRandomValues is unavailable/);
    } finally {
      Object.defineProperty(globalThis, "crypto", real);
    }
  });
});
