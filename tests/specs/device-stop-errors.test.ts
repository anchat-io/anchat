/**
 * What `refuseIfThisDeviceStopped` throws is what `deviceStopOfError`
 * recognises, for every kind of stop.
 *
 * Background passes tell "this device can no longer act" from a failure by the
 * second; an error thrown by the first and not recognised by the second is
 * reported at ERROR on every kick. One table (`satisfies Record<kind, …>`) holds
 * both, and this holds the table to its word.
 */
import {
  deviceStopOfError,
  refuseIfThisDeviceStopped,
  type ThisDeviceStop,
} from "@/infrastructure/crypto/deviceRemoved";

const COLUMN: Record<ThisDeviceStop["kind"], string> = {
  vanished: "account_vanished_at",
  removed: "self_revoked_at",
  displaced: "self_displaced_at",
  lapsed: "self_lapsed_at",
};

const rosterRecording = (kind: ThisDeviceStop["kind"]) => ({
  find: async () => ({ [COLUMN[kind]]: "2026-10-28T10:00:00Z" }) as never,
});

describe("a stop is thrown and recognised as the same kind", () => {
  it.each(Object.keys(COLUMN) as Array<ThisDeviceStop["kind"]>)("%s", async kind => {
    const thrown = await refuseIfThisDeviceStopped(rosterRecording(kind), "u-1", "fresh").then(
      () => null,
      (err: unknown) => err,
    );
    expect(thrown).toBeInstanceOf(Error);
    // MUTATION: a kind missing from the recognising side — it comes back null
    // and a removed device's passes log an ERROR per kick.
    expect(deviceStopOfError(thrown)).toBe(kind);
  });

  it("an ordinary error is not a stop, and a device with no stop is not refused", async () => {
    expect(deviceStopOfError(new Error("disk"))).toBeNull();
    await expect(
      refuseIfThisDeviceStopped({ find: async () => null as never }, "u-1", "fresh"),
    ).resolves.toBeUndefined();
  });
});

describe("the stop is read on the connection the caller names", () => {
  it("passes the caller's transaction through to the roster read", async () => {
    const vias: unknown[] = [];
    const tx = { get: async () => null } as never;
    await refuseIfThisDeviceStopped(
      {
        find: async (_userId: string, via?: unknown) => {
          vias.push(via);
          return null as never;
        },
      },
      "u-1",
      tx,
    );
    expect(vias).toEqual([tx]);
  });

  it("is read through the deposit's own transaction in the deposit seal", () => {
    // MUTATION: `"fresh"` there → the seal waits on its own transaction for 30 s
    // and fails (`delivery.seal_failed`, db.lane_stalled): no request is delivered.
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const src = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/crypto/DirectMessageCryptoAdapter.ts"),
      "utf8",
    );
    const seal = src.slice(
      src.indexOf("async sealDepositFor("),
      src.indexOf("async commitSessions("),
    );
    expect(seal).toContain("refuseIfThisDeviceStopped(config.ownRoster, config.selfUserId, tx)");
    expect(seal).toContain("sessionsVia: tx,");
    // The credential a handshake carries is read on the sessions' connection
    // (the seal's tx), never "fresh" inside it.
    const encrypt = readFileSync(
      join(__dirname, "..", "..", "src/core/use-cases/messages/encryptDirectMessage.ts"),
      "utf8",
    );
    expect(encrypt).not.toContain("deps.selfCredential()");
    expect(encrypt.match(/deps\.selfCredential\(deps\.sessionsVia\)/g)).toHaveLength(2);
    const root = readFileSync(
      join(__dirname, "..", "..", "src/infrastructure/CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toContain("ownDeviceCredentialRepo.find(identityRow.device_id, via)");
  });
});
