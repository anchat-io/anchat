/**
 * A vanish whose answer was lost still ends in the erase.
 *
 * The vanish deletes the account's wallets in its own commit, so the outbox's
 * retry of a vanish that landed is refused for a missing account and its row is
 * never marked synced. Waiting for the row alone left the account gone on the
 * server and this device unerased — on the duress path, back at the lock
 * screen with its history. The signed vanish, verified from our own roster, is
 * the other proof; the refusal alone never is.
 */
import {
  confirmVanishLanded,
  vanishConfirmWindowMs,
} from "@/features/settings/services/vanishConfirm";

function harness(
  rows: Array<{ status: string; failed_reason: string | null } | null>,
  proven: boolean,
) {
  let clock = 0;
  let proofAsked = 0;
  return {
    proofAsked: () => proofAsked,
    elapsed: () => clock,
    run: () =>
      confirmVanishLanded({
        deadlineMs: 10_000,
        pollMs: 2_000,
        now: () => clock,
        sleep: async ms => {
          clock += ms;
        },
        flush: async () => undefined,
        row: async () => (rows.length > 1 ? rows.shift()! : rows[0]),
        proven: async () => {
          proofAsked++;
          return proven;
        },
      }),
  };
}

it("is synced when the row is", async () => {
  const h = harness([{ status: "SYNCED", failed_reason: null }], false);
  expect(await h.run()).toBe("synced");
  expect(h.proofAsked()).toBe(0);
});

it("is proven when the retry is refused for a missing account and the signed vanish verifies", async () => {
  const h = harness(
    [
      { status: "IN_FLIGHT", failed_reason: null },
      { status: "PENDING", failed_reason: "ACCOUNT_NOT_FOUND" },
    ],
    true,
  );
  expect(await h.run()).toBe("proven");
  expect(h.proofAsked()).toBe(1);
});

it("erases nothing on the refusal alone", async () => {
  const h = harness([{ status: "PENDING", failed_reason: "ACCOUNT_NOT_FOUND" }], false);
  expect(await h.run()).toBe("unconfirmed");
  // Once on the refusal, once more at the deadline — not on every poll.
  expect(h.proofAsked()).toBe(2);
});

it("asks for the proof once more before giving up, whatever the row says", async () => {
  // The HTTP path answers a missing account AUTH_REQUIRED; a lost answer can
  // also look like a plain timeout.
  const h = harness([{ status: "PENDING", failed_reason: "AUTH_REQUIRED" }], true);
  expect(await h.run()).toBe("proven");
  expect(h.proofAsked()).toBe(1);
});

it("does not wait out the deadline on a row that failed for good", async () => {
  const h = harness([{ status: "FAILED", failed_reason: "AUTH_FORBIDDEN" }], false);
  expect(await h.run()).toBe("unconfirmed");
  expect(h.proofAsked()).toBe(1);
  expect(h.elapsed()).toBe(0);
});

describe("the window is bounded by what holds the row back", () => {
  const T0 = Date.parse("2026-11-21T10:00:00.000Z");

  it("adds the parents' hold to the send's own window", () => {
    const heldUntil = new Date(T0 + 120_000).toISOString();
    // MUTATION: a flat 60 s → a vanish held by an undeliverable notice is
    // given up on before the outbox may send it.
    expect(vanishConfirmWindowMs(heldUntil, 60_000, T0)).toBe(180_000);
    expect(vanishConfirmWindowMs(heldUntil, 60_000, T0 + 150_000)).toBe(60_000);
  });

  it("is the send's window alone when nothing holds it", () => {
    expect(vanishConfirmWindowMs(null, 60_000, T0)).toBe(60_000);
    expect(vanishConfirmWindowMs(undefined, 60_000, T0)).toBe(60_000);
  });

  it("refuses a deadline it cannot read rather than guessing one", () => {
    expect(() => vanishConfirmWindowMs("not a date", 60_000, T0)).toThrow(/unreadable/);
  });

  it("a row its parents hold past 60 s still confirms within the window", async () => {
    let clock = 0;
    const window = vanishConfirmWindowMs(new Date(T0 + 120_000).toISOString(), 60_000, T0);
    const result = await confirmVanishLanded({
      deadlineMs: window,
      pollMs: 2_000,
      now: () => clock,
      sleep: async ms => {
        clock += ms;
      },
      flush: async () => undefined,
      // Held by its parents until 120 s, sent, synced at 126 s.
      row: async () => ({ status: clock >= 126_000 ? "SYNCED" : "PENDING", failed_reason: null }),
      proven: async () => false,
    });
    expect(result).toBe("synced");
  });
});
