/**
 * `approvalIssuedAt` — an approval near midnight UTC.
 *
 * The new device dated its credential to ITS day; the approver dates the link
 * to its own. Each measured the server separately, so across midnight the two
 * can name different days — and a link dated the day before the credential it
 * lists is refused by every verifier (`credential-window-too-long`).
 */
import { approvalIssuedAt } from "@/core/use-cases/deviceAdmission/answerJoinRequest";
import { notBeforeListing, PRODUCTION_POLICY } from "@/data/crypto/v2/rosterPolicy";
import { ServerClock } from "@/infrastructure/time/ServerClock";

const DAY = 24 * 60 * 60 * 1000;
const entryMintedOn = (iso: string) => ({
  deviceId: "android-NEW",
  credHash: new Uint8Array(32),
  keysHash: new Uint8Array(32),
  credExpiresAt: new Date(Date.parse(iso) + PRODUCTION_POLICY.credentialLifetimeMs).toISOString(),
});
/** A clock measured at `serverIso`. */
function clockAt(serverIso: string): ServerClock {
  const device = Date.parse(serverIso);
  const clock = new ServerClock(() => device);
  clock.observe(device, device, device);
  return clock;
}

it("dates the approval to the credential's day when the approver's measure is still the day before", () => {
  // The newcomer read 00:00:30 on the 15th; the approver reads 23:59:50 on the 14th.
  const at = approvalIssuedAt(
    clockAt("2026-10-14T23:59:50.000Z"),
    "2026-10-01T00:00:00.000Z",
    entryMintedOn("2026-10-15T00:00:00.000Z"),
    PRODUCTION_POLICY,
  );
  // MUTATION: ignoring the credential's day signs the 14th, which every verifier refuses.
  expect(at).toBe("2026-10-15T00:00:00.000Z");
});

it("dates it to the approver's own day otherwise, and never before the head", () => {
  const credential = entryMintedOn("2026-10-10T00:00:00.000Z");
  expect(
    approvalIssuedAt(
      clockAt("2026-10-14T15:00:00.000Z"),
      "2026-10-01T00:00:00.000Z",
      credential,
      PRODUCTION_POLICY,
    ),
  ).toBe("2026-10-14T00:00:00.000Z");
  expect(
    approvalIssuedAt(
      clockAt("2026-10-14T15:00:00.000Z"),
      "2026-10-16T00:00:00.000Z",
      credential,
      PRODUCTION_POLICY,
    ),
  ).toBe("2026-10-16T00:00:00.000Z");
  expect(DAY).toBe(PRODUCTION_POLICY.signedTimeQuantumMs);
});

it("measures the floor against the protocol bound, never the approver's own lifetime", () => {
  // The approver runs a test build living an hour; the new phone minted a
  // production credential on the 15th. Its floor is the 15th, which the server
  // takes — not the 15th plus 90 days less an hour, which it would refuse as
  // dated in the future on every attempt.
  const testBuild = {
    ...PRODUCTION_POLICY,
    credentialLifetimeMs: 3_600_000,
    signedTimeQuantumMs: 40_000,
  };
  // MUTATION: the approver's lifetime here dates the link three months ahead.
  expect(
    approvalIssuedAt(
      clockAt("2026-10-14T23:59:50.000Z"),
      "2026-10-01T00:00:00.000Z",
      entryMintedOn("2026-10-15T00:00:00.000Z"),
      testBuild,
    ),
  ).toBe("2026-10-15T00:00:00.000Z");
});

it("never moves a link past what the verifier allows: a short credential leaves the head's date", () => {
  // A test-build credential minted on the 14th, an hour long: the protocol
  // bound is far behind it, so the head and the clock decide.
  const short = {
    ...entryMintedOn("2026-10-14T00:00:00.000Z"),
    credExpiresAt: "2026-10-14T01:00:00.000Z",
  };
  expect(notBeforeListing("2026-10-02T00:00:00.000Z", short.credExpiresAt)).toBe(
    "2026-10-02T00:00:00.000Z",
  );
});
