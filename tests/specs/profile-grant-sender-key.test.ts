/**
 * The profile grant that rides a sender-key
 * distribution.
 *
 * Three things hold it in place: the wire carries the grant only when there is
 * one; a device that is given a grant is handed its OWN bytes while everyone
 * else keeps sharing one; and a grant on a RECEIVED distribution is judged by the identity the pairwise session
 * proved — and only if the key itself was accepted.
 */
import {
  distributeSenderKey,
  type ProfileGrantOffer,
} from "@/core/use-cases/groups/distributeSenderKey";
import { receiveSenderKey } from "@/core/use-cases/groups/receiveSenderKey";
import {
  LABEL_SENDER_KEY_DISTRIBUTION,
  openLabelledText,
  sealLabelled,
} from "@/data/crypto/v2/boundPlaintext";
import type { ChainVerdict } from "@/data/crypto/v2/groupState";
import {
  encodeDistribution,
  parseDistribution,
  type SenderKeyDistribution,
} from "@/data/crypto/v2/senderKeyDistribution";
import type { Tx } from "@/infrastructure/db";
import { listing, testAccount } from "../helpers/rosterChain";

const GROUP = "group-1";
const HEAD = new Uint8Array(32).fill(0xaa);

const distribution: SenderKeyDistribution = {
  groupId: GROUP,
  epoch: 2,
  senderUserId: "alice",
  senderDeviceId: "ios-alice",
  chainKey: new Uint8Array(32).fill(1),
  signingPublicKey: new Uint8Array(32).fill(2),
  messageNumber: 0,
  groupStateHash: HEAD,
};

describe("the wire", () => {
  it("carries a profile grant only when there is one, and reads one back byte for byte", () => {
    const plain = JSON.parse(encodeDistribution(distribution));
    expect("profile_grant" in plain).toBe(false);
    expect(parseDistribution(encodeDistribution(distribution)).profileGrant).toBeUndefined();
    const grant = new Uint8Array([1, 2, 3, 250]);
    const withGrant = parseDistribution(
      encodeDistribution({ ...distribution, profileGrant: grant }),
    );
    expect(withGrant.profileGrant).toEqual(grant);
  });
  it("a grant that is not a non-empty string is refused, not read as none", () => {
    const wire = JSON.parse(encodeDistribution(distribution));
    expect(() => parseDistribution(JSON.stringify({ ...wire, profile_grant: 5 }))).toThrow();
    expect(() => parseDistribution(JSON.stringify({ ...wire, profile_grant: "" }))).toThrow();
  });
});

describe("handing it (distributeSenderKey)", () => {
  const bob = testAccount("bob", 9);
  const carol = testAccount("carol", 8);
  const trusts = {
    bob: {
      userId: "bob",
      accountPublicKey: bob.identity.publicKey,
      roster: listing(bob, ["bob-1"]),
    },
    carol: {
      userId: "carol",
      accountPublicKey: carol.identity.publicKey,
      roster: listing(carol, ["carol-1", "carol-2"]),
    },
  };
  const chain = () =>
    ({
      kind: "verified",
      headAuthorUserId: "genesis-author",
      head: HEAD,
      hashes: [HEAD],
      members: ["alice", "bob", "carol"].map(userId => ({ userId, status: "ACCEPTED" })),
      membersAt: [["alice", "bob", "carol"].map(userId => ({ userId }))],
    }) as never;
  const run = (
    grantFor?: (t: { userId: string; deviceId: string }) => Promise<ProfileGrantOffer | null>,
  ) =>
    distributeSenderKey(
      { distribution, chain: chain(), nowIso: "2026-09-21T12:00:00.000Z", nowMs: 1 },
      {
        selfUserId: "alice",
        selfDeviceId: "ios-alice",
        nowMs: () => Date.parse("2026-09-21T12:00:00.000Z"),
        trustFor: async (u: string) => (trusts as unknown as Record<string, never>)[u] ?? null,
        profileGrantFor: grantFor,
      },
    );
  const grantOf = (bytes: Uint8Array) =>
    parseDistribution(openLabelledText(bytes, LABEL_SENDER_KEY_DISTRIBUTION, 1)).profileGrant;

  const offer = (deviceId: string, userId = "bob"): ProfileGrantOffer => ({
    bytes: new Uint8Array([9, 9, 9]),
    record: { epoch: 3, recipientUserId: userId, recipientDeviceId: deviceId, tier: 1 },
  });

  it("without a grant source every device shares one plaintext, as before", async () => {
    const r = await run();
    expect([...r.copies.keys()].sort()).toEqual(["bob:bob-1", "carol:carol-1", "carol:carol-2"]);
    expect(new Set([...r.copies.values()].map(b => Buffer.from(b).toString("hex"))).size).toBe(1);
  });

  it("a device with a grant gets its own bytes; the rest still share one", async () => {
    const r = await run(async t => (t.deviceId === "bob-1" ? offer("bob-1") : null));
    expect(grantOf(r.copies.get("bob:bob-1")!)).toEqual(new Uint8Array([9, 9, 9]));
    expect(grantOf(r.copies.get("carol:carol-1")!)).toBeUndefined();
    expect(r.copies.get("carol:carol-1")).toEqual(r.copies.get("carol:carol-2"));
    // What the caller records in the send's commit.
    expect(r.profileGrants).toEqual([offer("bob-1").record]);
  });
});

describe("receiving it (receiveSenderKey), A9", () => {
  const chain: ChainVerdict = {
    kind: "verified",
    headAuthorUserId: "genesis-author",
    head: HEAD,
    hashes: [HEAD],
    members: ["bob", "carol"].map(userId => ({ userId, accountPublicKey: new Uint8Array(32) })),
    membersAt: [["bob", "carol"].map(userId => ({ userId, accountPublicKey: new Uint8Array(32) }))],
  };
  const seen: Array<{ bytes: Uint8Array; userId: string; deviceId: string }> = [];
  let afters = 0;

  const receive = (sender: string, proven: string, text: string) =>
    receiveSenderKey(
      {
        conversationId: GROUP,
        sender: { userId: sender, deviceId: proven },
        inner: sealLabelled(LABEL_SENDER_KEY_DISTRIBUTION, text, 1),
        nowIso: "2026-09-21T12:00:00.000Z",
      },
      {
        keys: { loadPeer: async () => null, save: async () => undefined },
        chainFor: async () => chain,
        askForState: async () => undefined,
        onProfileGrant: async (bytes: Uint8Array, s: { userId: string; deviceId: string }) => {
          seen.push({ bytes, ...s });
          return { after: () => void (afters += 1) };
        },
      } as never,
      {} as Tx,
    );
  const body = (sender: string, device: string, grant?: Uint8Array) =>
    encodeDistribution({
      ...distribution,
      senderUserId: sender,
      senderDeviceId: device,
      ...(grant ? { profileGrant: grant } : {}),
    });

  beforeEach(() => {
    seen.length = 0;
    afters = 0;
  });

  it("an accepted key hands its grant on with the identity the CERTIFICATE proved, and runs the follow-up after the commit", async () => {
    const grant = new Uint8Array([4, 5, 6]);
    const out = await receive("bob", "bob-1", body("bob", "bob-1", grant));
    expect(out.kind).toBe("stored");
    expect(seen).toEqual([{ bytes: grant, userId: "bob", deviceId: "bob-1" }]);
    expect(afters).toBe(0);
    if (out.kind === "stored") out.after();
    expect(afters).toBe(1);
  });

  it("a key whose deliverer named someone else is refused, and its grant is never looked at", async () => {
    const out = await receive("bob", "mallory-device", body("bob", "bob-1", new Uint8Array([1])));
    expect(out).toMatchObject({ kind: "refused", reason: "identity-mismatch" });
    expect(seen).toEqual([]);
  });

  it("a distribution without a grant calls nothing", async () => {
    await receive("carol", "carol-1", body("carol", "carol-1"));
    expect(seen).toEqual([]);
  });
});
