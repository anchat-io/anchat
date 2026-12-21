/**
 * A revoked device's group keys are retired by moving every group's head.
 *
 * Membership is a set of accounts, so a revocation changes nobody's
 * membership — and the chain used to refuse to record "no change". A
 * same-membership link is what retires the keys: every sender re-mints for the
 * new head and hands the key only to the devices current rosters list. Three
 * things must hold: the link is written when asked for, it verifies on every
 * other member's device, and one group that cannot be extended does not stop
 * the rest.
 */
import nacl from "tweetnacl";

// The served chain verified, and what it stored is what the local chain below
// already holds. Shaped as refreshGroupState answers: extendGroupState reads it.
jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(async () => ({ verdict: { kind: "verified" }, links: [] })),
}));
jest.mock("@/core/use-cases/groupState/appendGroupStateLink", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/appendGroupStateLink"),
  appendGroupStateLink: jest.fn(async () => {}),
}));

import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import { rekeyGroupsAfterRevocation } from "@/core/use-cases/groupState/rekeyGroupsAfterRevocation";
import { appendGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import {
  GENESIS_PREV_HASH,
  groupStateHash,
  signGroupStateLink,
  verifyGroupStateChain,
} from "@/data/crypto/v2/groupState";
import { serializeGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import type { GroupStateLinkFields } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const mockAppend = appendGroupStateLink as jest.MockedFunction<typeof appendGroupStateLink>;
const kp = (seed: number) => {
  const k = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return { publicKey: k.publicKey, secretKey: k.secretKey };
};
const ME = kp(0x11);
const BOB = kp(0x22);
const OLGA = kp(0x44);
const NOW = "2026-09-24T12:00:00.000Z";

// The chain every case extends: olga created the group, admitted this account
// and bob, and made this account an admin — so it may admit, remove and leave.
const chainOf = (conversationId: string): GroupStateLinkFields[] => {
  const genesis: GroupStateLinkFields = {
    suite: CURRENT_SUITE.id,
    conversationId,
    seq: 0,
    prevStateHash: GENESIS_PREV_HASH,
    members: [{ userId: "olga", accountPublicKey: OLGA.publicKey, role: "OWNER" }],
    proof: null,
    authorUserId: "olga",
    createdAt: "2026-09-01T00:00:00.000Z",
  };
  const added: GroupStateLinkFields = {
    ...genesis,
    seq: 1,
    prevStateHash: groupStateHash(genesis),
    members: [
      ...genesis.members,
      { userId: "me", accountPublicKey: ME.publicKey, role: "MEMBER" },
      { userId: "bob", accountPublicKey: BOB.publicKey, role: "MEMBER" },
    ],
    createdAt: "2026-09-01T00:00:01.000Z",
  };
  const promoted: GroupStateLinkFields = {
    ...added,
    seq: 2,
    prevStateHash: groupStateHash(added),
    members: added.members.map(m => (m.userId === "me" ? { ...m, role: "ADMIN" as const } : m)),
    createdAt: "2026-09-01T00:00:02.000Z",
  };
  return [genesis, added, promoted];
};
const CHAIN = chainOf("g-1");
const head = CHAIN[2];
const signedChain = CHAIN.map(f => signGroupStateLink(f, OLGA));

function deps(chains: Record<string, boolean>) {
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
    groupState: {
      findChain: async (conversationId: string) =>
        chains[conversationId]
          ? chainOf(conversationId).map(f => ({
              link_blob: serializeGroupStateLinkBlob(f),
              author_sig: toBase64(signGroupStateLink(f, OLGA).authorSig),
            }))
          : [],
    },
    peerTrust: {
      findAccountIdentitiesFor: async () => [],
      findAccountIdentity: async () => ({ account_public_key: toBase64(BOB.publicKey) }),
    },
    sessions: { deleteForPeerExcept: async () => 0 },
    outbox: {},
    rpc: { invoke: jest.fn() },
    accountIdentity: ME,
  } as never;
}

beforeEach(() => mockAppend.mockClear());

describe("a same-membership link", () => {
  it("is not written for an unchanged membership unless a re-key is asked for", async () => {
    const out = await extendGroupState(
      { conversationId: "g-1", selfUserId: "me", selfAccountPublicKey: ME.publicKey, nowIso: NOW },
      deps({ "g-1": true }),
    );
    expect(out.kind).toBe("unchanged");
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it("is written on a re-key, with the same members and the head it follows", async () => {
    const out = await extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        rekey: true,
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
    expect(out).toEqual({ kind: "extended", seq: 3 });
    const written = mockAppend.mock.calls[0][0];
    expect(written.members.map(m => m.userId).sort()).toEqual(["bob", "me", "olga"]);
    // Every member keeps its role: a rekey moves nothing.
    expect(written.members).toEqual(head.members);
    expect(toHex(written.prevStateHash!)).toBe(toHex(groupStateHash(head)));
  });

  it("verifies on every other member's device, so it moves their head", () => {
    const next = signGroupStateLink(
      {
        ...head,
        seq: 3,
        prevStateHash: groupStateHash(head),
        authorUserId: "me",
        createdAt: NOW,
      },
      ME,
    );
    const keys = new Map([
      ["me", ME.publicKey],
      ["bob", BOB.publicKey],
    ]);
    const verdict = verifyGroupStateChain(
      "g-1",
      [...signedChain, next],
      id => keys.get(id) ?? null,
    );
    expect(verdict.kind).toBe("verified");
    if (verdict.kind !== "verified") return;
    expect(toHex(verdict.head)).toBe(toHex(groupStateHash(next)));
  });
});

describe("a member the chain still lists, added back", () => {
  it("moves the head: they were away, and nobody would mint a key for them otherwise", async () => {
    // bob's departure was never recorded; the chain still lists him.
    const out = await extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        add: ["bob"],
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
    expect(out).toEqual({ kind: "extended", seq: 3 });
    expect(mockAppend.mock.calls[0][0].members.map(m => m.userId).sort()).toEqual([
      "bob",
      "me",
      "olga",
    ]);
  });
});

describe("a served chain this device cannot verify", () => {
  it("is not built on: the local copy is behind it, and a link there would lose forever", async () => {
    const { refreshGroupState } = jest.requireMock(
      "@/core/use-cases/groupState/refreshGroupState",
    ) as { refreshGroupState: jest.Mock };
    refreshGroupState.mockResolvedValueOnce({
      verdict: { kind: "bad-signature", atSeq: 1 },
      links: [],
    });
    const out = await extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        remove: ["me"],
        deliver: "return",
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
    expect(out).toEqual({ kind: "unverifiable", reason: "served-chain-bad-signature" });
    expect(mockAppend).not.toHaveBeenCalled();
  });
});

describe("a departure on a chain the server does not hold yet", () => {
  it("is not built: it would ride ahead of the genesis still queued", async () => {
    const { refreshGroupState } = jest.requireMock(
      "@/core/use-cases/groupState/refreshGroupState",
    ) as { refreshGroupState: jest.Mock };
    refreshGroupState.mockResolvedValueOnce({ verdict: { kind: "empty" }, links: [] });
    const out = await extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        remove: ["me"],
        deliver: "return",
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
    expect(out).toEqual({ kind: "unverifiable", reason: "served-chain-empty" });
  });
});

describe("a removal judged on the read the link is built on", () => {
  const refreshMock = () =>
    (
      jest.requireMock("@/core/use-cases/groupState/refreshGroupState") as {
        refreshGroupState: jest.Mock;
      }
    ).refreshGroupState;
  const removeBob = (servedMembers: unknown) => {
    refreshMock().mockResolvedValueOnce({
      verdict: { kind: "verified" },
      links: [],
      servedMembers,
    });
    return extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        remove: ["bob"],
        removeOnlyGone: true,
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
  };

  it("does not sign out someone the server lists by then", async () => {
    const out = await removeBob([
      { userId: "me", role: "OWNER", accepted: true, invited: false },
      { userId: "bob", role: "MEMBER", accepted: true, invited: false },
    ]);
    expect(out).toEqual({ kind: "unchanged" });
    expect(mockAppend).not.toHaveBeenCalled();
  });

  it("signs out someone whose only standing is their own pending request", async () => {
    const out = await removeBob([
      { userId: "me", role: "OWNER", accepted: true, invited: false },
      { userId: "bob", role: "MEMBER", accepted: false, invited: false },
    ]);
    expect(out).toEqual({ kind: "extended", seq: 3 });
  });

  it("decides nothing when the server did not say who is in", async () => {
    expect(await removeBob(null)).toEqual({ kind: "unverifiable", reason: "membership-unknown" });
  });
});

describe("an admission judged on the read the link is built on", () => {
  const refreshMock = () =>
    (
      jest.requireMock("@/core/use-cases/groupState/refreshGroupState") as {
        refreshGroupState: jest.Mock;
      }
    ).refreshGroupState;
  const admit = (add: string[], servedMembers: unknown) => {
    refreshMock().mockResolvedValueOnce({
      verdict: { kind: "verified" },
      links: [],
      servedMembers,
    });
    return extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        add,
        addOnlyAdmitted: true,
        deliver: "return",
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
  };
  it("never adds someone the server lists as a current, accepted member", async () => {
    const out = await admit(
      ["carol", "dave"],
      [
        { userId: "me", role: "OWNER", accepted: true, invited: false },
        { userId: "bob", role: "MEMBER", accepted: true, invited: false },
        // In the group, not on the chain: the admission leaves the row as it is.
        { userId: "dave", role: "MEMBER", accepted: true, invited: false },
      ],
    );
    expect(out.kind).toBe("built");
    expect(JSON.stringify(out)).not.toContain("dave");
  });

  it("adds a pending invitee named again: only a current member is left out", async () => {
    const out = await admit(
      ["carol"],
      [
        { userId: "me", role: "OWNER", accepted: true, invited: false },
        { userId: "bob", role: "MEMBER", accepted: true, invited: false },
        { userId: "carol", role: "MEMBER", accepted: false, invited: true },
      ],
    );
    expect(out.kind).toBe("built");
  });

  it("signs nothing when everyone named is a current member", async () => {
    const out = await admit(
      ["dave"],
      [
        { userId: "me", role: "OWNER", accepted: true, invited: false },
        { userId: "dave", role: "MEMBER", accepted: true, invited: false },
      ],
    );
    expect(out).toEqual({ kind: "unchanged" });
  });

  it("decides nothing when the server did not say who is in", async () => {
    expect(await admit(["carol"], null)).toEqual({
      kind: "unverifiable",
      reason: "membership-unknown",
    });
  });
});

describe("a departure's link", () => {
  it("is handed back to be carried by the departure, not queued as its own publish", async () => {
    const out = await extendGroupState(
      {
        conversationId: "g-1",
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        remove: ["me"],
        deliver: "return",
        nowIso: NOW,
      },
      deps({ "g-1": true }),
    );
    expect(mockAppend).not.toHaveBeenCalled();
    expect(out.kind).toBe("built");
    if (out.kind !== "built") return;
    expect(out.seq).toBe(3);
    expect(out.link.seq).toBe(3);
    // Signed by the departing member, as a member of the state before it.
    const keys = new Map([
      ["me", ME.publicKey],
      ["bob", BOB.publicKey],
    ]);
    const { parseGroupStateLinkBlob } = jest.requireActual("@/data/crypto/v2/groupStateWire");
    const verdict = verifyGroupStateChain(
      "g-1",
      [...signedChain, parseGroupStateLinkBlob(out.link.link_blob, out.link.author_sig)],
      id => keys.get(id) ?? null,
    );
    expect(verdict.kind).toBe("verified");
    if (verdict.kind !== "verified") return;
    expect(verdict.members.map(m => m.userId)).toEqual(["olga", "bob"]);
  });
});

describe("rekeyGroupsAfterRevocation", () => {
  it("moves every group it can and names the ones it cannot", async () => {
    const result = await rekeyGroupsAfterRevocation(
      {
        selfUserId: "me",
        selfAccountPublicKey: ME.publicKey,
        groupIds: ["g-1", "g-none", "g-2"],
        nowIso: NOW,
      },
      deps({ "g-1": true, "g-2": true }),
    );
    expect(result.extended.map(e => e.conversationId)).toEqual(["g-1", "g-2"]);
    expect(result.notExtended).toEqual([{ conversationId: "g-none", outcome: "no-chain" }]);
  });
});
