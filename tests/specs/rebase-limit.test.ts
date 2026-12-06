/**
 * A change signed again after losing its position is signed again only so many
 * times: each loss means another member's link landed, so it
 * ends on its own — the limit keeps a member who keeps taking the position from
 * making this device sign without end.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me", rootId: "root" }) },
}));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { loadSeed: async () => new Uint8Array(64).fill(5) },
}));
// The rebase signs with the account identity kept apart from the seed.
jest.mock("@/data/crypto/v2/accountIdentityStore", () => ({
  ...jest.requireActual("@/data/crypto/v2/accountIdentityStore"),
  loadAccountIdentity: async () => {
    const { deriveAccountIdentity } = jest.requireActual("@/data/crypto/v2/accountIdentity");
    return deriveAccountIdentity(new Uint8Array(64).fill(5));
  },
}));
jest.mock("@/data/crypto/v2/selfAccountIdentity", () => ({
  getSelfAccountPublicKey: async () => new Uint8Array(32).fill(1),
}));
jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(),
}));
jest.mock("@/core/use-cases/groupState/extendGroupState", () => ({
  extendGroupState: jest.fn(),
}));

import nacl from "tweetnacl";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import { GENESIS_PREV_HASH, groupStateHash, signGroupStateLink } from "@/data/crypto/v2/groupState";
import { serializeGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { GroupStateLinkFields } from "@/data/crypto/v2/canonical";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";

// Signing derives the account key, which refuses to run before the RNG check.
beforeAll(() => runRngHealthCheck());

import {
  MAX_REBASE_GENERATIONS,
  rebaseLostLinkAsThisAccount,
} from "@/infrastructure/crypto/groupStateSigning";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

describe("rebaseLostLinkAsThisAccount", () => {
  it("gives a change up once it has been signed again the limit's number of times", async () => {
    const findChain = jest.fn();
    const out = await rebaseLostLinkAsThisAccount(
      {
        conversation_id: "g-1",
        link_blob: "blob",
        author_sig: "sig",
        _rebase_generation: MAX_REBASE_GENERATIONS,
      },
      { groupState: { findChain } } as never,
    );
    expect(out).toEqual({ kind: "nothing", reason: "rebase-limit" });
    expect(findChain).not.toHaveBeenCalled();
  });
});

describe("a lost add the winning link already made", () => {
  const key = (seed: number) => nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  const ME = key(0x11);
  const CAROL = key(0x33);
  const genesisFields: GroupStateLinkFields = {
    suite: CURRENT_SUITE.id,
    conversationId: "g-1",
    seq: 0,
    prevStateHash: GENESIS_PREV_HASH,
    members: [{ userId: "me", accountPublicKey: ME.publicKey, role: "OWNER" }],
    proof: null,
    authorUserId: "me",
    createdAt: "2026-10-01T00:00:00.000Z",
  };
  const genesis = signGroupStateLink(genesisFields, ME);
  const lostFields: GroupStateLinkFields = {
    ...genesisFields,
    seq: 1,
    prevStateHash: groupStateHash(genesis),
    members: [
      ...genesisFields.members,
      { userId: "carol", accountPublicKey: CAROL.publicKey, role: "MEMBER" },
    ],
    createdAt: "2026-10-02T00:00:00.000Z",
  };
  const lost = signGroupStateLink(lostFields, ME);
  const wire = {
    conversation_id: "g-1",
    seq: 1,
    link_blob: serializeGroupStateLinkBlob(lostFields),
    author_sig: toBase64(lost.authorSig),
  };
  const deps = {
    groupState: {
      findChain: async () => [
        {
          link_blob: serializeGroupStateLinkBlob(genesisFields),
          author_sig: toBase64(genesis.authorSig),
        },
      ],
    },
  } as never;
  const servedWith = (head: string[]) =>
    (refreshGroupState as jest.Mock).mockResolvedValue({
      verdict: { kind: "verified", members: head.map(userId => ({ userId })) },
      links: [],
      servedMembers: [
        { userId: "me", role: "OWNER", accepted: true, invited: false },
        { userId: "carol", role: "MEMBER", accepted: true, invited: false },
      ],
    });

  beforeEach(() => (extendGroupState as jest.Mock).mockReset());

  it("is not signed again: the head moving for nothing", async () => {
    servedWith(["me", "carol"]);
    expect(await rebaseLostLinkAsThisAccount(wire, deps)).toEqual({
      kind: "nothing",
      reason: "superseded",
    });
    expect(extendGroupState).not.toHaveBeenCalled();
  });

  it("is signed again on the new head when that head lacks it, one generation on", async () => {
    servedWith(["me"]);
    (extendGroupState as jest.Mock).mockResolvedValue({ kind: "extended", seq: 2 });
    expect(await rebaseLostLinkAsThisAccount(wire, deps)).toEqual({ kind: "rebased", seq: 2 });
    expect((extendGroupState as jest.Mock).mock.calls[0][0]).toMatchObject({
      add: ["carol"],
      remove: [],
      publish: { rebaseGeneration: 1 },
    });
  });
});
