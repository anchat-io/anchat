/**
 * The proof a public group's successor carries when its owner vanished: read
 * from `account.vanish-status`, which any signed-in member may ask — a
 * co-member who was never the owner's contact holds no door of it — and cut to
 * the statement and the one roster link it was signed over.
 */
import {
  fetchOwnerVanishProof,
  pendingSuccessions,
} from "@/core/use-cases/groupState/succeedVanishedOwner";
import { serializeGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { CURRENT_SUITE } from "@/data/crypto/v2/cipherSuite";

const STATEMENT = { user_id: "olga", device_id: "ios-1", roster_version: 60, nonce: "n" };
const link = (v: number) => ({
  roster_version: v,
  roster_blob: `b${v}`,
  account_sig: "a",
  cosig: "c",
});

function rpc(pages: Record<number, unknown>) {
  const asked: number[] = [];
  return {
    asked,
    invoke: jest.fn(async (_op: string, req: { user_id: string; after_version: number }) => {
      asked.push(req.after_version);
      return pages[req.after_version];
    }),
  };
}
const decoded = (proof: Uint8Array | null) =>
  proof
    ? (JSON.parse(new TextDecoder().decode(proof)) as { statement: unknown; links: unknown[] })
    : null;

describe("the successor's proof", () => {
  it("is the statement and the roster link at its version, asked by name past the first page", async () => {
    const r = rpc({
      0: { vanished: true, statement: STATEMENT, links: [link(1), link(2)] },
      59: { vanished: true, statement: STATEMENT, links: [link(60)] },
    });
    const proof = decoded(await fetchOwnerVanishProof(r as never, "olga"));
    expect(r.asked).toEqual([0, 59]);
    // MUTATION: every link of the page carried — a proof past the gateway's bound.
    expect(proof).toEqual({ statement: STATEMENT, links: [link(60)] });
  });

  it("asks once when the first page already holds it", async () => {
    const r = rpc({
      0: {
        vanished: true,
        statement: { ...STATEMENT, roster_version: 2 },
        links: [link(1), link(2)],
      },
    });
    const proof = decoded(await fetchOwnerVanishProof(r as never, "olga"));
    expect(r.asked).toEqual([0]);
    expect(proof?.links).toEqual([link(2)]);
  });

  it("is none while the server holds no vanish of the account — the hand-over can come first", async () => {
    const r = rpc({ 0: { vanished: false } });
    expect(await fetchOwnerVanishProof(r as never, "olga")).toBeNull();
  });

  it("is none for a statement naming another account", async () => {
    // MUTATION: the statement's account not compared — another vanish is carried as the owner's.
    const r = rpc({
      0: { vanished: true, statement: { ...STATEMENT, user_id: "bob" }, links: [] },
    });
    expect(await fetchOwnerVanishProof(r as never, "olga")).toBeNull();
  });
});

describe("a succession owed from state", () => {
  const blob = (owner: string) => ({
    link_blob: serializeGroupStateLinkBlob({
      suite: CURRENT_SUITE.id,
      conversationId: "g",
      seq: 3,
      prevStateHash: new Uint8Array(32),
      members: [
        { userId: owner, accountPublicKey: new Uint8Array(32).fill(1), role: "OWNER" },
        { userId: "me", accountPublicKey: new Uint8Array(32).fill(2), role: "ADMIN" },
      ],
      proof: null,
      authorUserId: owner,
      createdAt: "t",
    }),
    author_sig: "AAAA",
  });
  const chains: Record<string, ReturnType<typeof blob>[]> = {
    "g-handed": [blob("olga")],
    "g-mine": [blob("me")],
    "g-no-chain": [],
  };
  it("is owed for a group the rows say this account owns whose held head names another owner", async () => {
    // MUTATION: the held head's owner not compared with this account — every owned group owes one.
    const out = await pendingSuccessions("me", {
      ownedGroups: async () => Object.keys(chains),
      groupState: { findChain: async (id: string) => chains[id] as never },
    });
    expect(out).toEqual([{ conversationId: "g-handed", userId: "olga" }]);
  });
});
