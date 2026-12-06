/**
 * A ban, a removal or a leave cuts the removed member off through rotation
 * (the key one is "ban -> rotation").
 *
 * With no server routing a private group, nothing stops a removed member reading
 * except what the keys do: the next send of every member mints for the new head
 * and hands it to no one removed, and every receiver refuses a key the removed
 * member publishes afterwards. The door revocations and the admin-state event
 * of a ban belong to C4/C5 and are held in their own specs; what is held here is
 * the part of the cut that is the keys'.
 */
import { distributeSenderKey, type MemberTrust } from "@/core/use-cases/groups/distributeSenderKey";
import { sendGroupMessage } from "@/core/use-cases/groups/sendGroupMessage";
import { acceptDistribution } from "@/data/crypto/v2/senderKeyDistribution";
import type { OwnSenderKey } from "@/data/crypto/v2/senderKey";
import { PRODUCTION_ROTATION } from "@/data/crypto/v2/senderKeyRotation";
import { listing, testAccount } from "../helpers/rosterChain";

const GROUP = "g-1";
const NOW_MS = 1_758_700_000_000;
const NOW = "2026-09-21T12:00:00.000Z";
const H1 = new Uint8Array(32).fill(1); // alice, bob, carol, dave
const H2 = new Uint8Array(32).fill(2); // dave banned
const H2_LOSER = new Uint8Array(32).fill(3); // a sibling of H2 on a losing branch

const member = (userId: string, status: "ACCEPTED" | "INVITED" = "ACCEPTED") => ({
  userId,
  accountPublicKey: new Uint8Array(32),
  status,
});
const chainOf = (hashes: Uint8Array[], membersAt: ReturnType<typeof member>[][]) =>
  ({
    kind: "verified",
    headAuthorUserId: "alice",
    head: hashes[hashes.length - 1],
    hashes,
    members: membersAt[membersAt.length - 1],
    membersAt,
  }) as never;

const everyone = ["alice", "bob", "carol", "dave"].map(u => member(u));
const afterBan = ["alice", "bob", "carol"].map(u => member(u));

const trusts: Record<string, MemberTrust> = Object.fromEntries(
  ["alice", "bob", "carol", "dave"].map((u, i) => {
    const a = testAccount(u, 20 + i);
    return [
      u,
      { userId: u, accountPublicKey: a.identity.publicKey, roster: listing(a, [`${u}-phone`]) },
    ];
  }),
);

function aliceStore() {
  let own: OwnSenderKey | null = null;
  return {
    api: {
      ownEpochFloor: async () => 0,
      loadOwn: async () => (own ? { key: own, version: 1 } : null),
      rotationOwed: async () => null,
      loadPeer: async () => null,
      save: async (s: { key: OwnSenderKey }) => void (own = s.key),
      rotateOwn: async (k: OwnSenderKey) => void (own = k),
    },
    current: () => own,
  };
}
let material = 0;
const fresh = () => {
  material += 1;
  return {
    chainKey: new Uint8Array(32).fill(material),
    signingSeed: new Uint8Array(32).fill(0x80 + material),
  };
};

async function aliceSends(store: ReturnType<typeof aliceStore>, head: Uint8Array) {
  const sent = await sendGroupMessage(
    {
      conversationId: GROUP,
      plaintext: new Uint8Array([1]),
      groupStateHash: head,
      nowIso: NOW,
      serverNowMs: NOW_MS,
    },
    {
      keys: store.api as never,
      selfUserId: "alice",
      selfDeviceId: "alice-phone",
      freshChainMaterial: fresh,
      rotation: PRODUCTION_ROTATION,
    },
  );
  await sent.commit({} as never);
  return sent;
}

const fanOut = (sent: Awaited<ReturnType<typeof aliceSends>>, chain: never) =>
  distributeSenderKey(
    { distribution: sent.distribution!, chain, nowIso: NOW, nowMs: 1 },
    {
      selfUserId: "alice",
      selfDeviceId: "alice-phone",
      nowMs: () => Date.parse(NOW),
      trustFor: async u => trusts[u] ?? null,
    },
  );

describe("ban -> rotation", () => {
  it("the next send after the removal link mints a new epoch and hands it to no one removed", async () => {
    const store = aliceStore();
    const first = await aliceSends(store, H1);
    expect(first.mintReason).toBe("no-existing-key");
    expect([...(await fanOut(first, chainOf([H1], [everyone]))).copies.keys()].sort()).toEqual([
      "bob:bob-phone",
      "carol:carol-phone",
      "dave:dave-phone",
    ]);
    // Same head: the key is reused, nothing is distributed.
    expect((await aliceSends(store, H1)).mintReason).toBeNull();

    // The `remove` link moves the head to H2, without dave.
    const second = await aliceSends(store, H2);
    // MUTATION: `stateCurrent` ignores the head — the key dave holds goes on
    // opening every later message, and no one is handed a new one.
    expect(second.mintReason).toBe("group-state-changed");
    expect(second.epoch).toBe(first.epoch + 1);
    const out = await fanOut(second, chainOf([H1, H2], [everyone, afterBan]));
    // MUTATION: recipients read from a stale membership — dave is handed the new key.
    expect([...out.copies.keys()].sort()).toEqual(["bob:bob-phone", "carol:carol-phone"]);
  });

  it("a key the removed member publishes afterwards is refused by every receiver", () => {
    const chain = chainOf([H1, H2], [everyone, afterBan]);
    const dist = (head: Uint8Array) => ({
      groupId: GROUP,
      epoch: 5,
      senderUserId: "dave",
      senderDeviceId: "dave-phone",
      chainKey: new Uint8Array(32).fill(9),
      signingPublicKey: new Uint8Array(32).fill(8),
      messageNumber: 0,
      groupStateHash: head,
    });
    const by = { userId: "dave", deviceId: "dave-phone" };
    // The key dave minted under H1 and keeps re-using: it names a head he left.
    expect(
      acceptDistribution({ distribution: dist(H1), deliveredBy: by, groupId: GROUP, chain }),
    ).toMatchObject({ ok: false, reason: "stale-group-state" });
    // A key bound to the head that removed him: he is not in it.
    expect(
      acceptDistribution({ distribution: dist(H2), deliveredBy: by, groupId: GROUP, chain }),
    ).toMatchObject({ ok: false, reason: "sender-not-a-member" });
  });

  it("an invitee is handed no key until its accept link moves the head", async () => {
    const store = aliceStore();
    const invited = ["alice", "bob", "carol", "dave"].map(u =>
      member(u, u === "dave" ? "INVITED" : "ACCEPTED"),
    );
    const first = await aliceSends(store, H1);
    const out = await fanOut(first, chainOf([H1], [invited]));
    expect([...out.copies.keys()]).not.toContain("dave:dave-phone");
    // The accept link: a new head, and the next send reaches dave.
    const accepted = await aliceSends(store, H2);
    expect(accepted.mintReason).toBe("group-state-changed");
    expect([
      ...(await fanOut(accepted, chainOf([H1, H2], [invited, everyone]))).copies.keys(),
    ]).toContain("dave:dave-phone");
  });

  it("a key minted on the losing branch of a fork is replaced when the winner is the head", async () => {
    const store = aliceStore();
    await aliceSends(store, H2_LOSER);
    // The fork resolved onto H2: the loser's head is not in the chain at all.
    const winner = await aliceSends(store, H2);
    expect(winner.mintReason).toBe("group-state-changed");
    // And a receiver holding the winner chain does not take the loser's key.
    const chain = chainOf([H1, H2], [everyone, afterBan]);
    expect(
      acceptDistribution({
        distribution: {
          groupId: GROUP,
          epoch: 1,
          senderUserId: "bob",
          senderDeviceId: "bob-phone",
          chainKey: new Uint8Array(32),
          signingPublicKey: new Uint8Array(32),
          messageNumber: 0,
          groupStateHash: H2_LOSER,
        },
        deliveredBy: { userId: "bob", deviceId: "bob-phone" },
        groupId: GROUP,
        chain,
      }),
    ).toMatchObject({ ok: false, reason: "unknown-group-state" });
  });
});
