/**
 * The next link this device signs carries every member's role as the chain
 * signed it, and is judged by the readers' own rule before it is signed.
 *
 * Kept members keep their role, newcomers are members, a role moves only by
 * the owner's setRole, the owner leaves only by a hand-over, an admin takes a
 * vanished owner's group only on the proof. A link no reader would accept is
 * never signed: its position would be claimed for good.
 */
import nacl from "tweetnacl";

jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(async () => ({ verdict: { kind: "verified" }, links: [] })),
}));

import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import {
  GENESIS_PREV_HASH,
  groupStateHash,
  signGroupStateLink,
  verifyGroupStateChain,
} from "@/data/crypto/v2/groupState";
import {
  parseGroupStateLinkBlob,
  serializeGroupStateLinkBlob,
} from "@/data/crypto/v2/groupStateWire";
import { toBase64 } from "@/data/crypto/utils/encoding";
import type { GroupMember, GroupStateLinkFields } from "@/data/crypto/v2/canonical";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const kp = (seed: number) => {
  const k = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seed));
  return { publicKey: k.publicKey, secretKey: k.secretKey };
};
const KEYS = { olga: kp(0x44), admin: kp(0x11), bob: kp(0x22), carol: kp(0x33) };
type Id = keyof typeof KEYS;
const NOW = "2026-09-24T12:00:00.000Z";
const as = (id: Id, role: GroupMember["role"]): GroupMember => ({
  userId: id,
  accountPublicKey: KEYS[id].publicKey,
  role,
});

// olga the owner, `admin` an admin, bob a member — and a server that serves the
// rows saying bob is an ADMIN, which no link signed.
const genesis: GroupStateLinkFields = {
  suite: CURRENT_SUITE.id,
  conversationId: "g-1",
  seq: 0,
  prevStateHash: GENESIS_PREV_HASH,
  members: [as("olga", "OWNER")],
  proof: null,
  authorUserId: "olga",
  createdAt: "2026-09-01T00:00:00.000Z",
};
const added: GroupStateLinkFields = {
  ...genesis,
  seq: 1,
  prevStateHash: groupStateHash(genesis),
  members: [as("olga", "OWNER"), as("admin", "MEMBER"), as("bob", "MEMBER")],
  createdAt: "2026-09-01T00:00:01.000Z",
};
const head: GroupStateLinkFields = {
  ...added,
  seq: 2,
  prevStateHash: groupStateHash(added),
  members: [as("olga", "OWNER"), as("admin", "ADMIN"), as("bob", "MEMBER")],
  createdAt: "2026-09-01T00:00:02.000Z",
};
const CHAIN = [genesis, added, head].map(f => signGroupStateLink(f, KEYS.olga));
const SERVED_ROWS = [
  { userId: "olga", role: "OWNER", accepted: true, invited: false },
  { userId: "admin", role: "ADMIN", accepted: true, invited: false },
  { userId: "bob", role: "ADMIN", accepted: true, invited: false },
];
const PROOF = new TextEncoder().encode("olga vanished");

function deps() {
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
    groupState: {
      findChain: async () =>
        CHAIN.map(l => ({
          link_blob: serializeGroupStateLinkBlob(l),
          author_sig: toBase64(l.authorSig),
        })),
    },
    peerTrust: {
      findAccountIdentitiesFor: async () => [],
      findAccountIdentity: async () => ({ account_public_key: toBase64(KEYS.carol.publicKey) }),
    },
    sessions: { deleteForPeerExcept: async () => 0 },
    outbox: {},
    rpc: { invoke: jest.fn() },
    vanishProofHolds: (proof: Uint8Array, userId: string, key: Uint8Array) =>
      userId === "olga" &&
      Buffer.from(proof).equals(Buffer.from(PROOF)) &&
      Buffer.from(key).equals(Buffer.from(KEYS.olga.publicKey)),
  };
}

beforeEach(() =>
  (refreshGroupState as jest.Mock).mockResolvedValue({
    verdict: { kind: "verified" },
    links: [],
    servedMembers: SERVED_ROWS,
  }),
);

/** Sign as `self`, handed back; the link it built, parsed. */
async function extend(self: Id, change: Record<string, unknown>) {
  const out = await extendGroupState(
    {
      conversationId: "g-1",
      selfUserId: self,
      selfAccountPublicKey: KEYS[self].publicKey,
      deliver: "return",
      nowIso: NOW,
      ...change,
    },
    { ...deps(), accountIdentity: KEYS[self] } as never,
  );
  const link =
    out.kind === "built" ? parseGroupStateLinkBlob(out.link.link_blob, out.link.author_sig) : null;
  return { out, link };
}
const roles = (members: ReadonlyArray<GroupMember> | undefined) =>
  Object.fromEntries((members ?? []).map(m => [m.userId, m.role]));

describe("the roles a link carries", () => {
  it("are the chain's for every member kept, and MEMBER for a newcomer — never the served rows'", async () => {
    // MUTATION: roles rebuilt from the served rows — bob, an admin only in the
    // rows, is signed in as an admin by this device.
    const { link } = await extend("admin", { add: ["carol"] });
    expect(roles(link?.members)).toEqual({
      olga: "OWNER",
      admin: "ADMIN",
      bob: "MEMBER",
      carol: "MEMBER",
    });
  });

  it("move by the owner's setRole, and only the target's", async () => {
    const { link } = await extend("olga", { setRole: { userId: "bob", role: "ADMIN" } });
    expect(roles(link?.members)).toEqual({ olga: "OWNER", admin: "ADMIN", bob: "ADMIN" });
  });

  it("move the owner out and crown the heir by a hand-over", async () => {
    const { link } = await extend("olga", { handOverTo: "admin" });
    expect(roles(link?.members)).toEqual({ admin: "OWNER", bob: "MEMBER" });
    expect(link?.proof).toBeNull();
  });

  it("crown the admin itself in a succession, carrying the proof", async () => {
    const { link } = await extend("admin", { succeed: { proof: PROOF } });
    expect(roles(link?.members)).toEqual({ admin: "OWNER", bob: "MEMBER" });
    expect(Buffer.from(link!.proof!).equals(Buffer.from(PROOF))).toBe(true);
    // The link verifies on a reader that judges the proof.
    const verdict = verifyGroupStateChain("g-1", [...CHAIN, link!], () => null, {
      vanishProofHolds: deps().vanishProofHolds,
    });
    expect(verdict.kind).toBe("verified");
  });
});

describe("a change this device's role does not allow", () => {
  it("is never signed: a plain member's removal of another", async () => {
    // MUTATION: the pre-sign judgement skipped — the device signs a removal every
    // reader refuses, and retries it for ever.
    const { out } = await extend("bob", { remove: ["admin"] });
    expect(out).toEqual({ kind: "not-allowed", reason: "change-not-allowed" });
  });

  it("is never signed: an admin's role change, or an admin's hand-over", async () => {
    expect((await extend("admin", { setRole: { userId: "bob", role: "ADMIN" } })).out.kind).toBe(
      "not-allowed",
    );
    expect((await extend("admin", { handOverTo: "bob" })).out.kind).toBe("not-allowed");
  });

  it("is never signed: a succession without a proof that holds", async () => {
    const wrong = new TextEncoder().encode("bob vanished");
    expect((await extend("admin", { succeed: { proof: wrong } })).out.kind).toBe("not-allowed");
  });

  it("is never signed: the owner's plain leave", async () => {
    expect((await extend("olga", { remove: ["olga"] })).out.kind).toBe("not-allowed");
  });
});

describe("one change per link", () => {
  it("throws on a call mixing an add and a removal", async () => {
    // MUTATION: a mixed call let through — an add and a drop in one link.
    await expect(extend("admin", { add: ["carol"], remove: ["bob"] })).rejects.toThrow(
      /one change per link/,
    );
    await expect(
      extend("olga", { setRole: { userId: "bob", role: "ADMIN" }, rekey: true }),
    ).rejects.toThrow(/one change per link/);
  });

  it("answers unchanged for a role the chain holds already", async () => {
    expect((await extend("olga", { setRole: { userId: "admin", role: "ADMIN" } })).out).toEqual({
      kind: "unchanged",
    });
  });

  it("never answers unchanged when the server's row holds another role than the chain", async () => {
    // bob is a MEMBER in the chain and an ADMIN in the served rows: a demotion
    // the chain "holds already" changed nothing on the server.
    // MUTATION: the chain's word alone — the op is settled as done and the rows stay wrong.
    expect((await extend("olga", { setRole: { userId: "bob", role: "MEMBER" } })).out).toEqual({
      kind: "not-allowed",
      reason: "chain-and-rows-disagree",
    });
  });
});

describe("a re-admission of someone the head still lists", () => {
  it("is never signed when the head lists them as an admin", async () => {
    // Their departure was never closed: the link would keep them an admin in the
    // chain while the admission writes a member's row.
    // MUTATION: the listed role not asked — the chain and the rows disagree for good.
    expect((await extend("olga", { add: ["admin"] })).out).toEqual({
      kind: "not-allowed",
      reason: "readds-listed-manager",
    });
  });

  it("is signed when the head lists them as a member", async () => {
    expect((await extend("olga", { add: ["bob"] })).out.kind).toBe("built");
  });
});
