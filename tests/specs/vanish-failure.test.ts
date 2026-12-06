/**
 * A Settings vanish that did not finish turns its overlay into the named
 * failure with a retry, never a hang (the screen stayed on
 * "Vanishing your account…" and the alert opened as the overlay closed never
 * showed).
 */
import { vanishFailureOf } from "@/features/settings/services/vanishFailure";

function named(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

it("names an unconfirmed vanish and offers a retry", () => {
  const f = vanishFailureOf(
    named("VanishUnconfirmedError", "Vanish didn't confirm on the server — nothing was erased."),
  );
  expect(f).toMatchObject({ kind: "unconfirmed", retryable: true });
  expect(f.message).toMatch(/nothing was erased/);
});

it("names a vanish never sent, and offers a retry", () => {
  expect(vanishFailureOf(named("VanishNotSentError", "offline"))).toMatchObject({
    kind: "not-sent",
    retryable: true,
  });
});

it("offers no retry to a device that can never vanish the account", () => {
  // MUTATION: retryable here → "Try again" re-signs a request this device can never send.
  expect(vanishFailureOf(named("VanishRefusedError", "removed"))).toMatchObject({
    kind: "refused",
    retryable: false,
  });
});

it("anything else is still a named failure that says nothing was erased", () => {
  const f = vanishFailureOf(new Error("boom"));
  expect(f.kind).toBe("failed");
  expect(f.message).toBe("Nothing was erased. boom");
  expect(vanishFailureOf("weird").message).toBe("Nothing was erased. weird");
});
