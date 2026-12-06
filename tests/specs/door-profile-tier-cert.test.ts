/**
 * The tier certificate rides a contact door's `door.profile` answer (integration B):
 * the receiver holds it to the door's account and to the tier the same answer states,
 * verifies it under the pinned key and keeps it, so `certsFor` finds the TARGET's
 * certificate when a promotion, an owner transfer or an invite needs it.
 */
jest.mock("@react-native-async-storage/async-storage", () => ({}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { OTHER_TIER_KEY, T0, TIER_KEY, cert } from "../helpers/groupFixtures";
import { encodeTierCertB64 } from "@/data/crypto/v2/tierCert";
import { TierCertRepository } from "@/data/repositories/TierCertRepository";
import { TierCertService } from "@/infrastructure/tierCerts/TierCertService";
import { DoorAnswerMalformedError, DoorProfiles } from "@/infrastructure/delivery/doorProfile";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(() => f.close());

function rig(answer: unknown) {
  const repo = new TierCertRepository(f.db as never);
  const certs = new TierCertService({
    rpc: { invoke: jest.fn() } as never,
    repo,
    selfUserId: () => "me",
    tierKey: () => TIER_KEY.publicKey,
    now: () => T0,
    jobs: { run: (_label, work, onFailure) => void work().catch(onFailure) },
  });
  const profiles = new DoorProfiles({
    doors: {
      openDoorFor: async () => ({
        kind: "contact",
        doorId: "d".repeat(32),
        token: "t",
        expiresMin: 9e9,
      }),
      markClosedNow: async () => undefined,
    },
    caller: { call: async () => answer as never },
    certs,
  });
  return { profiles, certs };
}

const answerWith = (tierCert: unknown, tier = "VIP", user = "carol") => ({
  profile: { user_id: user, status: "not_published" },
  tier,
  username_tag: null,
  tier_cert: tierCert,
});

describe("a contact's certificate, handed with its profile", () => {
  it("is verified, kept, and found by certsFor", async () => {
    const c = cert("carol", "VIP");
    const { profiles, certs } = rig(answerWith(encodeTierCertB64(c)));
    await profiles.read("carol");
    // MUTATION: not remembering the certificate leaves a promotion's target without one (T-ADMIN refuses).
    expect((await certs.certsFor(["carol"], T0)).certs).toEqual([c]);
  });

  it("signed by another key is dropped by the keeper, and the profile still reads", async () => {
    const forged = cert("carol", "VIP", { key: OTHER_TIER_KEY });
    const { profiles, certs } = rig(answerWith(encodeTierCertB64(forged)));
    // MUTATION: remembering without verifying lets a contact vouch for any tier it likes.
    expect((await profiles.read("carol")).kind).toBe("read");
    expect((await certs.certsFor(["carol"], T0)).absent).toEqual(["carol"]);
  });

  it("naming another account, or another tier than the answer's, is refused by name", async () => {
    for (const [c, tier] of [
      [cert("mallory", "VIP"), "VIP"],
      [cert("carol", "PREMIUM"), "VIP"],
    ] as const) {
      const { profiles, certs } = rig(answerWith(encodeTierCertB64(c), tier));
      // MUTATION: not holding the certificate to the door's account keeps a stranger's proof under this door.
      await expect(profiles.read("carol")).rejects.toBeInstanceOf(DoorAnswerMalformedError);
      expect((await certs.certsFor(["carol", "mallory"], T0)).certs).toEqual([]);
    }
  });

  it("an answer with none reads as null, which is unknown and not Free", async () => {
    const { profiles, certs } = rig(answerWith(undefined));
    const r = await profiles.read("carol");
    expect(r.kind === "read" && r.tierCert).toBeNull();
    expect((await certs.certsFor(["carol"], T0)).absent).toEqual(["carol"]);
  });

  it("garbage in the field is malformed", async () => {
    const { profiles } = rig(answerWith("not-a-cert"));
    await expect(profiles.read("carol")).rejects.toBeInstanceOf(DoorAnswerMalformedError);
  });
});
