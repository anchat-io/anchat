/**
 * Handing out a sender key.
 *
 * Nothing is sealed here (the deposit scheduler seals each copy). What
 * these cover is the decision: who counts as a recipient.
 *
 * Getting that from the server's participant list would be easy, usually
 * correct, and exactly the attack this guards against: a gateway that inserts a
 * membership gets handed the next rotation by every honest member, with no
 * safety number anywhere changing.
 */
import {
  distributeSenderKey,
  SenderKeyDistributionRefused,
  type MemberTrust,
} from "@/core/use-cases/groups/distributeSenderKey";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import type { SenderKeyDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import { listing, testAccount } from "../helpers/rosterChain";

const GROUP = "group-1";
const ME = "alice";
const MY_DEVICE = "ios-alice";
const BOB = "bob";
const CAROL = "carol";

const distribution: SenderKeyDistribution = {
  groupId: GROUP,
  epoch: 2,
  senderUserId: ME,
  senderDeviceId: MY_DEVICE,
  chainKey: new Uint8Array(32).fill(1),
  signingPublicKey: new Uint8Array(32).fill(2),
  messageNumber: 0,
  groupStateHash: new Uint8Array(32).fill(0xaa),
};

function trust(userId: string, deviceIds: string[]): MemberTrust {
  const account = testAccount(userId, 9);
  return {
    userId,
    accountPublicKey: account.identity.publicKey,
    roster: listing(account, deviceIds),
  };
}

/** `members`: a bare id is ACCEPTED; `id!` is still INVITED. */
const verified = (members: string[]): ChainVerdict => {
  const rows = members.map(m => ({
    userId: m.replace("!", ""),
    status: m.endsWith("!") ? "INVITED" : "ACCEPTED",
  }));
  return {
    kind: "verified",
    headAuthorUserId: "genesis-author",
    head: new Uint8Array(32).fill(0xaa),
    hashes: [new Uint8Array(32).fill(0xaa)],
    members: rows as never,
    membersAt: [rows] as never,
  };
};

/** Who the fan-out decided to address, as `userId:deviceId` targets. */
function run(chain: ChainVerdict, known: Record<string, MemberTrust | null>, nowIso?: string) {
  const at = nowIso ?? "2026-09-26T00:00:00.000Z";
  const result = distributeSenderKey(
    { distribution, chain: chain as never, nowIso: "2026-09-21T12:00:00.000Z", nowMs: 1 },
    {
      selfUserId: ME,
      selfDeviceId: MY_DEVICE,
      nowMs: () => Date.parse(at),
      trustFor: async (userId: string) => known[userId] ?? null,
    },
  );
  return { result };
}
const addressed = async (r: { result: ReturnType<typeof distributeSenderKey> }) =>
  [...(await r.result).copies.keys()].sort();

describe("who a sender key is handed to", () => {
  it("hands nothing to a device that has lapsed", async () => {
    // Every test device's credential runs out on 2026-12-24.
    // MUTATION: dropping the `liveDevices` filter addresses it.
    const r = run(
      verified([ME, BOB]),
      { [ME]: trust(ME, [MY_DEVICE]), [BOB]: trust(BOB, ["android-bob"]) },
      "2026-12-25T00:00:00.000Z",
    );
    await r.result.catch(() => undefined);
    const out = await r.result.catch(() => null);
    expect(out === null || out.copies.size === 0).toBe(true);
  });

  it("refuses outright when the group state is not verified", async () => {
    for (const chain of [
      { kind: "empty" } as ChainVerdict,
      { kind: "broken", atSeq: 3 } as ChainVerdict,
    ]) {
      await expect(run(chain, {}).result).rejects.toBeInstanceOf(SenderKeyDistributionRefused);
    }
  });

  it("addresses every device of every ACCEPTED member, and never an invitee", async () => {
    const r = run(verified([ME, BOB, CAROL, "dave!"]), {
      [ME]: trust(ME, [MY_DEVICE]),
      [BOB]: trust(BOB, ["android-bob", "ios-bob"]),
      [CAROL]: trust(CAROL, ["ios-carol"]),
      dave: trust("dave", ["ios-dave"]),
    });
    // MUTATION: `keyRecipients` returns every member — dave is handed the key.
    expect(await addressed(r)).toEqual(["bob:android-bob", "bob:ios-bob", "carol:ios-carol"]);
  });

  it("does not address the device that minted the key, but our other devices", async () => {
    const r = run(verified([ME]), { [ME]: trust(ME, [MY_DEVICE, "android-alice"]) });
    expect(await addressed(r)).toEqual(["alice:android-alice"]);
  });

  it("reports a member it holds no verified trust for, and skips them", async () => {
    const r = run(verified([ME, BOB, CAROL]), {
      [ME]: trust(ME, [MY_DEVICE]),
      [BOB]: trust(BOB, ["android-bob"]),
      [CAROL]: null,
    });
    const out = await r.result;
    expect(out.unverifiedMembers).toEqual([CAROL]);
    expect([...out.copies.keys()]).toEqual(["bob:android-bob"]);
  });

  it("returns an empty fan-out for a group with nobody else in it", async () => {
    const out = await run(verified([ME]), { [ME]: trust(ME, [MY_DEVICE]) }).result;
    expect(out.copies.size).toBe(0);
  });

  it("refuses when the chain names members and none could be addressed", async () => {
    await expect(
      run(verified([ME, BOB]), { [ME]: trust(ME, [MY_DEVICE]), [BOB]: null }).result,
    ).rejects.toThrow(SenderKeyDistributionRefused);
  });

  it("reports our own account when this device does not know its devices", async () => {
    const r = run(verified([ME, BOB]), { [ME]: null, [BOB]: trust(BOB, ["android-bob"]) });
    expect((await r.result).unverifiedMembers).toEqual([ME]);
  });

  it("re-hands only the devices asked for", async () => {
    const out = await distributeSenderKey(
      {
        distribution,
        chain: verified([ME, BOB, CAROL]) as never,
        onlyDevices: new Set(["bob:android-bob"]),
        nowIso: "x",
        nowMs: 1,
      },
      {
        selfUserId: ME,
        selfDeviceId: MY_DEVICE,
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        trustFor: async (u: string) =>
          u === BOB
            ? trust(BOB, ["android-bob"])
            : u === CAROL
              ? trust(CAROL, ["ios-carol"])
              : null,
      },
    );
    expect([...out.copies.keys()]).toEqual(["bob:android-bob"]);
  });

  it("carries what a device is given: the grant device gets its own bytes, the rest share", async () => {
    const r = await distributeSenderKey(
      { distribution, chain: verified([ME, BOB, CAROL]) as never, nowIso: "x", nowMs: 1 },
      {
        selfUserId: ME,
        selfDeviceId: MY_DEVICE,
        nowMs: () => Date.parse("2026-09-26T00:00:00.000Z"),
        trustFor: async (u: string) =>
          u === BOB ? trust(BOB, ["b1"]) : u === CAROL ? trust(CAROL, ["c1"]) : null,
        profileGrantFor: async t =>
          t.deviceId === "b1"
            ? { bytes: new Uint8Array([9]), record: { userId: "bob" } as never }
            : null,
      },
    );
    expect(r.copies.get("bob:b1")).not.toEqual(r.copies.get("carol:c1"));
    expect(r.profileGrants).toHaveLength(1);
  });
});
