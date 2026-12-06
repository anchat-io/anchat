/**
 * The identifier a device provisions under.
 *
 * This exists because of a real dead end: the id came from the handset, a
 * revoked id stays revoked forever by design, and so a phone that signed out
 * with Forget and imported its recovery phrase again was refused by its own
 * account with no way back. The rule these tests hold in place is that the id
 * names a KEY SET, not a piece of hardware — so wiping the keys and minting
 * new ones produces a new device, which is what lets a re-import succeed
 * without weakening what revocation means.
 */

import { mintDeviceInstallId, readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";

describe("readDeviceInstallId", () => {
  it("reports the id this device provisioned under", async () => {
    const repo = { findIdentity: async () => ({ device_id: "ios-abc" }) as never };
    expect(await readDeviceInstallId(repo)).toBe("ios-abc");
  });

  it("reports nothing when the device has no identity", async () => {
    // Forget deletes the account's database, identity row included. The answer
    // is "no id", never a substitute — a screen marking THIS DEVICE against an
    // invented id would point at a row belonging to nobody.
    const repo = { findIdentity: async () => null };
    expect(await readDeviceInstallId(repo)).toBeNull();
  });
});

describe("mintDeviceInstallId", () => {
  it("is unique per mint, so re-provisioning is a new device", () => {
    // The whole fix in one assertion: two mints on the same handset differ, so
    // an id that has been revoked cannot be reclaimed by re-importing on it.
    const ids = new Set(Array.from({ length: 500 }, () => mintDeviceInstallId()));
    expect(ids.size).toBe(500);
  });

  it("keeps a platform prefix, which is all a device list reads from an id", () => {
    const id = mintDeviceInstallId();
    expect(id).toMatch(/^(ios|android|device)-[0-9a-f]{32}$/);
  });
});
