/**
 * A chain whose author has vanished stays signable.
 *
 * An author who vanished has no key any server serves. A device that never
 * stored the group's chain — a new device of an admin — read it as unverifiable
 * for good, so that admin could neither add anyone (an admission is never sent
 * unsigned) nor send. The chain records every member with their
 * key, and a link is checked against that record: nothing is fetched.
 *
 * RULE FOR THIS FILE: every case traces to that.
 */
jest.mock("@/core/use-cases/peerTrust/refreshPeerTrust", () => ({
  refreshPeerTrust: jest.fn(),
}));

import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { extendGroupState } from "@/core/use-cases/groupState/extendGroupState";
import { parseGroupStateLinkBlob } from "@/data/crypto/v2/groupStateWire";
import { refreshPeerTrust } from "@/core/use-cases/peerTrust/refreshPeerTrust";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const mockRefreshPeerTrust = refreshPeerTrust as jest.Mock;

const ME = "admin-me";
const GONE = "admin-vanished";
const NEW = "newcomer";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));
const gone = deriveAccountIdentity(new Uint8Array(32).fill(2));
const newcomer = deriveAccountIdentity(new Uint8Array(32).fill(3));
const G = "g1";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
  mockRefreshPeerTrust.mockReset();
});
afterEach(() => db.close());

/** Members as a link lists them: this account the owner, everyone else a member. */
const members = (...ids: [string, Uint8Array][]) =>
  ids.map(([userId, accountPublicKey]) => ({
    userId,
    accountPublicKey,
    role: userId === ME ? ("OWNER" as const) : ("MEMBER" as const),
  }));

/** This account's genesis, a member it admitted, then a link that member signed before it vanished. */
function chain() {
  const genesis = buildGroupStateLink(
    {
      conversationId: G,
      seq: 0,
      prevStateHash: null,
      members: members([ME, me.publicKey]),
      authorUserId: ME,
      nowIso: "2026-10-04T00:00:00.000Z",
    },
    me,
  );
  const added = buildGroupStateLink(
    {
      conversationId: G,
      seq: 1,
      prevStateHash: genesis.stateHash,
      members: members([ME, me.publicKey], [GONE, gone.publicKey]),
      authorUserId: ME,
      nowIso: "2026-10-04T00:00:30.000Z",
    },
    me,
  );
  const byGone = buildGroupStateLink(
    {
      conversationId: G,
      seq: 2,
      prevStateHash: added.stateHash,
      members: members([ME, me.publicKey], [GONE, gone.publicKey]),
      authorUserId: GONE,
      nowIso: "2026-10-04T00:01:00.000Z",
    },
    gone,
  );
  return [genesis, added, byGone];
}

function deps() {
  // This device holds only the newcomer's key: the vanished admin's is gone
  // everywhere, and this is a device that never stored the chain.
  const known = new Map<string, Uint8Array>([[NEW, newcomer.publicKey]]);
  const identity = (id: string) => {
    const key = known.get(id);
    return key ? { peer_user_id: id, account_public_key: toBase64(key) } : null;
  };
  return {
    db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    groupState: new GroupStateRepository(db),
    peerTrust: {
      findAccountIdentitiesFor: async (ids: string[]) =>
        ids.map(identity).filter((r): r is NonNullable<typeof r> => r !== null),
      findAccountIdentity: async (id: string) => identity(id),
    },
    sessions: {},
    revokedIds: {},
    outbox: {},
    rpc: {
      invoke: async () => ({
        links: chain().map(l => ({ ...l.wire, author_user_id: l.row.author_user_id })),
        members: [],
      }),
    },
    accountIdentity: me,
  } as never;
}

describe("an admission on a chain one of whose authors has vanished", () => {
  it("is signed on a device that never stored the chain, fetching nobody", async () => {
    const result = await extendGroupState(
      {
        conversationId: G,
        selfUserId: ME,
        selfAccountPublicKey: me.publicKey,
        add: [NEW],
        deliver: "return",
        nowIso: "2026-10-04T00:02:00.000Z",
      },
      deps(),
    );
    expect(result.kind).toBe("built");
    expect(mockRefreshPeerTrust).not.toHaveBeenCalled();
  });

  it("reports where its time went: the head read, and no identity fetched", async () => {
    const d = deps() as unknown as { rpc: { invoke: () => Promise<unknown> } };
    const answer = d.rpc.invoke;
    d.rpc.invoke = async () => {
      await new Promise(r => setTimeout(r, 15));
      return answer();
    };
    const timing = {
      head_fetch_ms: 0,
      peer_trust_ms: null as number | null,
      peer_trust_fetches: 0,
    };
    await extendGroupState(
      {
        conversationId: G,
        selfUserId: ME,
        selfAccountPublicKey: me.publicKey,
        add: [NEW],
        deliver: "return",
        nowIso: "2026-10-04T00:02:00.000Z",
        timing,
      },
      d as never,
    );
    expect(timing.head_fetch_ms).toBeGreaterThanOrEqual(10);
    expect(timing.peer_trust_fetches).toBe(0);
    expect(timing.peer_trust_ms).toBeNull();
  });
});

describe("a re-add of someone the chain recorded before", () => {
  it("is signed under the key the chain first recorded, never one the gateway serves", async () => {
    // A lying gateway answering the fetch with another
    // key made this device sign a link every member then refused, and the
    // group's chain was stuck for good.
    const genesis = buildGroupStateLink(
      {
        conversationId: G,
        seq: 0,
        prevStateHash: null,
        members: members([ME, me.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:00:00.000Z",
      },
      me,
    );
    const admitted = buildGroupStateLink(
      {
        conversationId: G,
        seq: 1,
        prevStateHash: genesis.stateHash,
        members: members([ME, me.publicKey], [NEW, newcomer.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:00:30.000Z",
      },
      me,
    );
    const removed = buildGroupStateLink(
      {
        conversationId: G,
        seq: 2,
        prevStateHash: admitted.stateHash,
        members: members([ME, me.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:01:00.000Z",
      },
      me,
    );
    const lied = gone.publicKey; // what the gateway would serve for NEW
    const d = deps() as unknown as Record<string, unknown>;
    (d.peerTrust as Record<string, unknown>).findAccountIdentitiesFor = async () => [];
    (d.peerTrust as Record<string, unknown>).findAccountIdentity = async () => null;
    mockRefreshPeerTrust.mockImplementation(async () => {
      (d.peerTrust as Record<string, unknown>).findAccountIdentity = async (id: string) =>
        id === NEW ? { peer_user_id: NEW, account_public_key: toBase64(lied) } : null;
    });
    d.rpc = {
      invoke: async () => ({
        links: [genesis, admitted, removed].map(l => ({
          ...l.wire,
          author_user_id: l.row.author_user_id,
        })),
        members: [],
      }),
    };
    const result = await extendGroupState(
      {
        conversationId: G,
        selfUserId: ME,
        selfAccountPublicKey: me.publicKey,
        add: [NEW],
        deliver: "return",
        nowIso: "2026-10-04T00:02:00.000Z",
      },
      d as never,
    );
    expect(result.kind).toBe("built");
    expect(mockRefreshPeerTrust).not.toHaveBeenCalled();
    const built = (result as { link: { link_blob: string; author_sig: string } }).link;
    const parsed = parseGroupStateLinkBlob(built.link_blob, built.author_sig);
    expect(parsed.members.find(m => m.userId === NEW)?.accountPublicKey).toEqual(
      newcomer.publicKey,
    );
  });
});
