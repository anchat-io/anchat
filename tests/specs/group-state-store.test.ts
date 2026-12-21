/**
 * A refresh stores only the links this device does not hold, and compares the
 * ones it does.
 *
 * Every refresh re-stored the whole chain, two
 * statements per link under the write lock — 10 s for eleven links in the iOS
 * background. And skipping the held positions instead would let a gateway
 * that serves a different link at one of them stack its history on ours,
 * unnoticed: a difference is a fork, named, and nothing is written.
 *
 * RULE FOR THIS FILE: every case traces to that failure, or to the
 * table's own rule that it holds verified links only (`GroupStateRepository`).
 */
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

runRngHealthCheck();
const ME = "user-me";
const OTHER = "user-other";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));
const other = deriveAccountIdentity(new Uint8Array(32).fill(2));
const G = "g1";

let db: TestDb;
let repo: GroupStateRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupStateRepository(db);
});
afterEach(() => db.close());

/** Members as a link lists them: this account the owner, everyone else a member. */
const members = (...ids: [string, Uint8Array][]) =>
  ids.map(([userId, accountPublicKey]) => ({
    userId,
    accountPublicKey,
    role: userId === ME ? ("OWNER" as const) : ("MEMBER" as const),
  }));

/**
 * A chain of `length` links, all authored by this account: its genesis alone,
 * then OTHER admitted, then rekeys.
 */
function chain(length: number) {
  const links = [];
  let prev: Uint8Array | null = null;
  for (let seq = 0; seq < length; seq++) {
    const built = buildGroupStateLink(
      {
        conversationId: G,
        seq,
        prevStateHash: prev,
        members:
          seq === 0
            ? members([ME, me.publicKey])
            : members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: ME,
        nowIso: `2026-10-04T00:00:0${seq}.000Z`,
      },
      me,
    );
    links.push(built);
    prev = built.stateHash;
  }
  return links;
}

async function store(links: ReturnType<typeof chain>) {
  await repo.appendNew(
    G,
    links.map(l => l.row),
    db.tx() as never,
  );
}

describe("two histories for one group", () => {
  // A gateway that acknowledged our link and then serves a
  // different one at that position must be caught, not skipped over.
  function fork() {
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
    const ours = buildGroupStateLink(
      {
        conversationId: G,
        seq: 1,
        prevStateHash: genesis.stateHash,
        members: members([ME, me.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:01:00.000Z",
      },
      me,
    );
    // Another link of this account's at the same position, admitting OTHER: the
    // one the gateway serves after acknowledging `ours`.
    const theirs = buildGroupStateLink(
      {
        conversationId: G,
        seq: 1,
        prevStateHash: genesis.stateHash,
        members: members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:02:00.000Z",
      },
      me,
    );
    const after = buildGroupStateLink(
      {
        conversationId: G,
        seq: 2,
        prevStateHash: theirs.stateHash,
        members: members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: OTHER,
        nowIso: "2026-10-04T00:03:00.000Z",
      },
      other,
    );
    return { genesis, ours, theirs, after };
  }

  it("names the fork and stores nothing when a held position differs", async () => {
    const { genesis, ours, theirs, after } = fork();
    await store([genesis, ours]);

    const result = await repo.appendNew(G, [genesis.row, theirs.row, after.row], db.tx() as never);

    expect(result).toEqual({ stored: 0, forkedAt: 1 });
    expect((await repo.findChain(G)).map(r => r.author_user_id)).toEqual([ME, ME]);
  });

  it("is what a refresh answers — never verified with the other history skipped", async () => {
    const { genesis, ours, theirs, after } = fork();
    await store([genesis, ours]);
    const txDb = {
      runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
    };

    const served = await refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: txDb,
        groupState: repo,
        peerTrust: {
          findAccountIdentitiesFor: async () => [
            {
              peer_user_id: OTHER,
              account_public_key: Buffer.from(other.publicKey).toString("base64"),
            },
          ],
        } as never,
        rpc: {
          invoke: async () => ({
            links: [genesis, theirs, after].map(l => ({
              ...l.wire,
              author_user_id: l.row.author_user_id,
            })),
          }),
        } as never,
      },
    );

    expect(served.verdict).toEqual({ kind: "forked", atSeq: 1 });
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([0, 1]);
    // The held prefix ends at the position served differently: everything from
    // there was checked as new, never taken as already verified.
    expect(served.timing.signatures_checked).toBe(2);
  });
});

describe("a refresh's store", () => {
  it("writes only the links past the newest one held", async () => {
    const links = chain(5);
    await store(links.slice(0, 3));
    const statements: string[] = [];
    const tx = db.tx() as unknown as {
      execute: (sql: string, args?: unknown[]) => Promise<unknown>;
    };
    const real = tx.execute.bind(tx);
    tx.execute = async (sql, args) => {
      if (/INSERT INTO group_state_links/.test(sql)) statements.push(sql);
      return real(sql, args);
    };

    const { stored } = await repo.appendNew(
      G,
      links.map(l => l.row),
      tx as never,
    );

    expect(stored).toBe(2);
    expect(statements).toHaveLength(2);
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("a row is stored as its verified link says", () => {
  // Rows served as given, from `after_seq` on.
  const serves = (rows: Array<{ seq: number }>, head: number) => ({
    invoke: async (_op: string, req: { after_seq: number }) => ({
      links: rows.filter(r => r.seq > req.after_seq),
      head_seq: head,
      more: false,
      members: [],
    }),
  });
  const read = (rpc: { invoke: unknown }) =>
    refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
        groupState: repo,
        peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
        rpc: rpc as never,
      },
    );

  it("files each link at the position, author and time it signs", async () => {
    const links = chain(4);
    const honest = links.map(l => ({ ...l.wire, author_user_id: ME }));
    // The fields beside links 0 and 1 disagree with the links.
    const beside = [
      { ...honest[0], seq: 5, author_user_id: OTHER, created_at: "1999-01-01T00:00:00.000Z" },
      { ...honest[1], seq: 9, author_user_id: OTHER, created_at: "1999-01-01T00:00:00.000Z" },
    ];
    // MUTATION: the served fields stored — the held copy no longer reads as a chain.
    expect((await read(serves(beside, 9))).verdict.kind).toBe("verified");
    expect((await repo.findChain(G)).map(r => [r.seq, r.author_user_id, r.created_at])).toEqual(
      links.slice(0, 2).map(l => [l.row.seq, ME, l.row.created_at]),
    );

    expect((await read(serves(honest, 3))).verdict.kind).toBe("verified");
    expect((await repo.findChain(G)).map(r => r.link_blob)).toEqual(
      links.map(l => l.row.link_blob),
    );
    const crypto = new GroupMessageCryptoAdapter(async () => ({}) as never);
    const local = await (
      crypto as unknown as {
        verifyLocalChain: (id: string, config: unknown) => Promise<{ kind: string }>;
      }
    ).verifyLocalChain(G, {
      groupState: repo,
      selfUserId: ME,
      selfAccountPublicKey: me.publicKey,
      peerTrust: { findAccountIdentitiesFor: async () => [] },
    });
    expect(local.kind).toBe("verified");
  });
});

describe("signatures checked once, when a link arrives", () => {
  // A chain of 13 links re-verified in full on every
  // read and every fetch — ~3 s per pass in the iOS background.
  const txDb = () => ({
    runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never),
  });
  const serve = (links: { wire: object; row: { author_user_id: string } }[]) => ({
    invoke: async () => ({
      links: links.map(l => ({ ...l.wire, author_user_id: l.row.author_user_id })),
    }),
  });

  /**
   * Genesis by this account, OTHER admitted by it, then a link by OTHER, then one
   * by this account.
   */
  function mixed() {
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
        members: members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:00:30.000Z",
      },
      me,
    );
    const byOther = buildGroupStateLink(
      {
        conversationId: G,
        seq: 2,
        prevStateHash: added.stateHash,
        members: members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: OTHER,
        nowIso: "2026-10-04T00:01:00.000Z",
      },
      other,
    );
    const mine = buildGroupStateLink(
      {
        conversationId: G,
        seq: 3,
        prevStateHash: byOther.stateHash,
        members: members([ME, me.publicKey], [OTHER, other.publicKey]),
        authorUserId: ME,
        nowIso: "2026-10-04T00:02:00.000Z",
      },
      me,
    );
    return [genesis, added, byOther, mine];
  }

  it("a fetch checks only the links this device does not hold", async () => {
    const links = chain(5);
    await store(links.slice(0, 3));
    const served = await refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: txDb(),
        groupState: repo,
        peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
        rpc: serve(links) as never,
      },
    );
    expect(served.verdict.kind).toBe("verified");
    expect(served.timing.signatures_checked).toBe(2);
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("a held link stays verified when its author's key is no longer on this device", async () => {
    // A contact who vanished: their identity is forgotten here, and a chain
    // this device verified must not become one it cannot read.
    const [genesis, added, byOther, mine] = mixed();
    await store([genesis, added, byOther]);
    const served = await refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: txDb(),
        groupState: repo,
        peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
        rpc: serve([genesis, added, byOther, mine]) as never,
      },
    );
    expect(served.verdict.kind).toBe("verified");
    expect(served.timing.signatures_checked).toBe(1);
  });

  it("a new link by an author this device never met verifies against the key the chain records", async () => {
    // An author who has since vanished has no key to fetch.
    const [genesis, added, byOther] = mixed();
    await store([genesis, added]);
    const served = await refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: txDb(),
        groupState: repo,
        peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
        rpc: serve([genesis, added, byOther]) as never,
      },
    );
    expect(served.verdict.kind).toBe("verified");
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([0, 1, 2]);
  });

  it("a new link is refused, and nothing stored, when a key this device holds disagrees with the record", async () => {
    const [genesis, added, byOther] = mixed();
    await store([genesis, added]);
    const served = await refreshGroupState(
      { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
      {
        db: txDb(),
        groupState: repo,
        peerTrust: {
          // This device verified OTHER under a different key.
          findAccountIdentitiesFor: async () => [
            {
              peer_user_id: OTHER,
              account_public_key: Buffer.from(me.publicKey).toString("base64"),
            },
          ],
        } as never,
        rpc: serve([genesis, added, byOther]) as never,
      },
    );
    // Caught at the first link that names OTHER — their admission, already held:
    // a held key is compared with every link, stored ones included.
    expect(served.verdict).toEqual({ kind: "key-mismatch", atSeq: 1, userId: OTHER });
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([0, 1]);
  });

  const readStored = async (held: Array<[string, Uint8Array]>) => {
    const asked: string[] = [];
    const crypto = new GroupMessageCryptoAdapter(async () => ({}) as never);
    const verdict = await (
      crypto as unknown as {
        verifyLocalChain: (id: string, config: unknown) => Promise<Record<string, unknown>>;
      }
    ).verifyLocalChain(G, {
      groupState: repo,
      selfUserId: ME,
      selfAccountPublicKey: me.publicKey,
      peerTrust: {
        findAccountIdentitiesFor: async (ids: string[]) => {
          asked.push(...ids);
          return held
            .filter(([id]) => ids.includes(id))
            .map(([id, key]) => ({
              peer_user_id: id,
              account_public_key: Buffer.from(key).toString("base64"),
            }));
        },
      },
      rpc: {
        invoke: async () => {
          throw new Error("no network on a local read");
        },
      },
    });
    return { verdict, asked };
  };

  it("reading the stored chain checks no signature, needs no network, and stays readable without keys", async () => {
    await store(mixed());
    // An author this device holds no key for (a contact who vanished).
    const { verdict, asked } = await readStored([]);
    expect(verdict.kind).toBe("verified");
    // One local read of the keys this device holds, for the members named.
    expect(asked).toEqual([OTHER]);
  });

  it("holds a key verified since the chain was stored against it (3111)", async () => {
    // A safety number, after the chain was stored, verified OTHER under a key
    // the chain does not record for them.
    await store(mixed());
    const { verdict } = await readStored([[OTHER, me.publicKey]]);
    expect(verdict).toEqual({ kind: "key-mismatch", atSeq: 1, userId: OTHER });
  });
});
