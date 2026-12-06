/**
 * The device limit, as the client holds and shows it (
 * at most `MAX_DEVICES_PER_ACCOUNT` = 5 active devices per account).
 *
 * The fact is `maxDevicesPerAccount` in `wireSizes.json`, written for the
 * functions (`oh.WireMaxDevicesPerAccount`) and the client alike. Held here:
 * the chain rule refuses a sixth active device (the same rule, the same
 * vectors, in Go: `roster-vectors`), a revoked device frees its slot, and a
 * person meets the refusal as ONE final sentence wherever it arrives — a joining
 * phone told before it waits, an approving phone about to add the sixth, a
 * recovery that could not start. Nothing is retried.
 *
 * What the writers answer is held by their Go tests (`device-approve`,
 * `device-join-request`, `recovery-start`, `recovery-complete`, `roster-publish`);
 * what the approving phone does at the tap, by `answer-join-request`.
 */
import { extendChain } from "@/data/crypto/v2/rosterChain";
import { MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/rosterPolicy";
import { WIRE_MAX_DEVICES_PER_ACCOUNT } from "@/data/crypto/v2/wireSizes.gen";
import {
  DEVICE_LIMIT_CODE,
  DeviceLimitError,
  deviceLimitOf,
  deviceLimitText,
  isDeviceLimit,
} from "@/shared/deviceLimit";
import { humanizeAdmissionError, humanizeJoinError } from "@/shared/errorMessages";
import { isTransientRpcCode, RpcError } from "@/infrastructure/sync/types";
import { genesis, headOf, next, testAccount, testDevice } from "../helpers/rosterChain";

const SENTENCE =
  "This account already has 5 devices. Remove one from My devices on another phone, then try again.";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x51);
const fleet = Array.from({ length: MAX_DEVICES_PER_ACCOUNT + 1 }, (_, i) =>
  testDevice(alice, `fleet-${String(i + 1).padStart(2, "0")}`, 0x40 + i),
);

describe("the fact", () => {
  it("is five, once: the client's number is the generated one", () => {
    expect(MAX_DEVICES_PER_ACCOUNT).toBe(WIRE_MAX_DEVICES_PER_ACCOUNT);
    expect(MAX_DEVICES_PER_ACCOUNT).toBe(5);
  });
});

describe("the chain rule", () => {
  const LIMIT = MAX_DEVICES_PER_ACCOUNT;
  const g = genesis(alice, fleet[0]);
  const oneShort = next(alice, g, { add: fleet.slice(1, LIMIT - 1), by: fleet[0] });
  const full = next(alice, oneShort, { add: [fleet[LIMIT - 1]], by: fleet[0] });

  it("takes the last active device the limit allows", () => {
    expect(full.devices).toHaveLength(LIMIT);
    expect(extendChain(headOf(alice, [g, oneShort]), full, alice.identity.publicKey).kind).toBe(
      "extended",
    );
  });

  it("refuses one more as `device-limit`", () => {
    const over = next(alice, full, { add: [fleet[LIMIT]], by: fleet[0] });
    // MUTATION: no device-limit in membershipRefusal — peers accept a roster
    // past the limit, and every fan-out is bounded by a number that is not true.
    expect(
      extendChain(headOf(alice, [g, oneShort, full]), over, alice.identity.publicKey),
    ).toMatchObject({ kind: "refused", reason: "device-limit" });
  });

  it("counts ACTIVE devices: a revoked one frees its slot", () => {
    const swapped = next(alice, full, {
      add: [fleet[LIMIT]],
      remove: [fleet[LIMIT - 1].deviceId],
      by: fleet[0],
    });
    expect(
      extendChain(headOf(alice, [g, oneShort, full]), swapped, alice.identity.publicKey).kind,
    ).toBe("extended");
  });
});

describe("what a person is told", () => {
  const refused = new RpcError({
    code: "DEVICE_LIMIT",
    message: "this account already holds the most devices it may",
    retryable: false,
    details: { reason: "device-limit", version: 0, limit: 5 },
  });

  it("is one sentence, final, in every place it arrives", () => {
    const expected = { message: SENTENCE, code: "ADM-015", retryable: false };
    // The joining phone (told up front by device.join-request) and a recovery.
    expect(humanizeJoinError(refused)).toEqual(expected);
    expect(humanizeAdmissionError(refused, "ADM-008", "Recovery failed.")).toEqual(expected);
    // The approving phone before it signs anything, and after a server refusal.
    expect(humanizeAdmissionError(new DeviceLimitError(), "ADM-020", "Couldn't answer.")).toEqual(
      expected,
    );
    expect(deviceLimitText()).toBe(SENTENCE);
  });

  it("names the limit the server named", () => {
    const eight = new RpcError({
      code: "DEVICE_LIMIT",
      message: "x",
      retryable: false,
      details: { reason: "device-limit", limit: 8 },
    });
    expect(humanizeJoinError(eight).message).toContain("This account already has 8 devices.");
    expect(deviceLimitOf(eight)).toBe(8);
    // A refusal that names none is this build's own.
    expect(deviceLimitOf(new RpcError({ code: "DEVICE_LIMIT", message: "x" }))).toBe(5);
  });

  it("is recognised by its code or by the chain rule's name for it, and nothing else", () => {
    expect(isDeviceLimit(refused)).toBe(true);
    expect(isDeviceLimit(new DeviceLimitError())).toBe(true);
    expect(isDeviceLimit({ details: { reason: "device-limit" } })).toBe(true);
    expect(isDeviceLimit(new RpcError({ code: "CONFLICT", message: "x" }))).toBe(false);
    expect(isDeviceLimit(new Error("device-limit"))).toBe(false);
    expect(DEVICE_LIMIT_CODE).toBe("DEVICE_LIMIT");
  });

  it("is never retried: not transient, whatever else the gateway forgot to say", () => {
    // MUTATION: DEVICE_LIMIT among the transient codes — a refused approval is sent again.
    expect(isTransientRpcCode("DEVICE_LIMIT")).toBe(false);
    expect(new RpcError({ code: "DEVICE_LIMIT", message: "x" }).retryable).toBe(false);
  });
});

describe("the approving phone, when the server refuses a link that raced the limit", () => {
  const mockAlert = jest.fn();
  beforeAll(() => {
    jest.doMock("@/shared/alert", () => ({ showAlert: (...a: unknown[]) => mockAlert(...a) }));
  });
  afterAll(() => jest.dontMock("@/shared/alert"));

  it("says the same sentence once, with its code", () => {
    jest.isolateModules(() => {
      const { tellRosterRefusalOnce } =
        require("@/features/settings/services/rosterRefusalNotice") as typeof import("@/features/settings/services/rosterRefusalNotice");
      expect(tellRosterRefusalOnce("device-limit", new Error("x"))).toBe(true);
      // Told once a session: the second is swallowed but still "told".
      expect(tellRosterRefusalOnce("device-limit", new Error("x"))).toBe(true);
    });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][1]).toContain(SENTENCE);
    expect(mockAlert.mock.calls[0][1]).toContain("ADM-015");
  });
});
