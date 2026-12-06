/**
 * The facts the own-device listeners read from records rather than from an
 * emit's payload: a sync's coalescing batch delivers the
 * topic and drops the payload, so the payload cannot carry them.
 */
import {
  presentedCredentialExpiry,
  recordedPrimaryDeviceId,
} from "@/core/use-cases/deviceIdentity/ownDeviceFacts";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { encodeCredential } from "@/data/crypto/v2/credentialWire";
import { signDeviceCredential } from "@/data/crypto/v2/deviceIdentity";
import { genesis, testAccount, testDevice, wireOf } from "../helpers/rosterChain";

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x21);
const phone = testDevice(alice, "ios-PHONE", 0x22, "2026-10-15T08:00:00.000Z");

describe("presentedCredentialExpiry", () => {
  it("is the window of the credential this device presents, read fresh", async () => {
    // The listener reschedules the lapse warnings from it after a renewal.
    const vias: unknown[] = [];
    const credential = toBase64(
      encodeCredential(signDeviceCredential(phone.credential, alice.identity)),
    );
    const expiry = await presentedCredentialExpiry(phone.deviceId, {
      ownCredential: {
        find: async (_id: string, via?: unknown) => {
          vias.push(via);
          return { device_id: phone.deviceId, user_id: alice.userId, credential, recorded_at: "" };
        },
      },
    });
    expect(expiry).toBe(phone.credential.expiresAt);
    // MUTATION: the lagging read connection can answer with the credential
    // the renewal replaced.
    expect(vias).toEqual(["fresh"]);
  });

  it("is null for a device that holds no credential, never a date", async () => {
    expect(
      await presentedCredentialExpiry("ios-NONE", { ownCredential: { find: async () => null } }),
    ).toBeNull();
  });
});

describe("recordedPrimaryDeviceId", () => {
  it("is the primary the recorded head names", async () => {
    const g = genesis(alice, phone);
    const row = { roster_version: 1, ...wireOf(g) };
    expect(
      await recordedPrimaryDeviceId(alice.userId, {
        ownRoster: { find: async () => row as never },
      }),
    ).toBe(phone.deviceId);
  });

  it("is null with no recorded head", async () => {
    expect(
      await recordedPrimaryDeviceId(alice.userId, { ownRoster: { find: async () => null } }),
    ).toBeNull();
  });
});
