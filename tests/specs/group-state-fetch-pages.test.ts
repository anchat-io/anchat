/**
 * A public group's chain is read in pages, and only past what this device holds.
 *
 * Every link is a full snapshot of the membership, so a group grown one
 * admission at a time passes a socket frame within a few dozen links: answered
 * whole, every fetch of it would fail for good. `group-state.fetch` serves at
 * most a page; the device asks after its stored head and follows `more`.
 */
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { buildGroupStateLink } from "@/core/use-cases/groupState/appendGroupStateLink";
import { GroupStateRepository } from "@/data/repositories/GroupStateRepository";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "me";
const me = deriveAccountIdentity(new Uint8Array(32).fill(1));
const G = "g1";
const others = Array.from({ length: 100 }, (_, i) => ({
  id: `m${String(i).padStart(2, "0")}`,
  key: deriveAccountIdentity(new Uint8Array(32).map((_, j) => (j === 0 ? 10 + i : 3))),
}));

/** Genesis, then one admission per link — the growth that outgrows a frame. */
function chain(length: number, forkAt = Infinity) {
  const links = [];
  let prev: Uint8Array | null = null;
  for (let seq = 0; seq < length; seq++) {
    const built = buildGroupStateLink(
      {
        conversationId: G,
        seq,
        prevStateHash: prev,
        members: [
          { userId: ME, accountPublicKey: me.publicKey, role: "OWNER" },
          ...others.slice(0, seq).map(o => ({
            userId: o.id,
            accountPublicKey: o.key.publicKey,
            role: "MEMBER" as const,
          })),
        ],
        authorUserId: ME,
        nowIso: `${seq >= forkAt ? "2026-10-05" : "2026-10-04"}T00:00:${String(seq).padStart(2, "0")}.000Z`,
      },
      me,
    );
    links.push(built);
    prev = built.stateHash;
  }
  return links;
}

/** A server holding `links`, answering `per` links a page, as group-state.fetch does. */
function server(links: ReturnType<typeof chain>, per: number) {
  const asked: Array<number | undefined> = [];
  return {
    asked,
    invoke: async (_op: string, req: { after_seq?: number }) => {
      asked.push(req.after_seq);
      const after = req.after_seq ?? -1;
      const rest = links.filter(l => l.row.seq > after);
      const page = rest.slice(0, per);
      const more = rest.length > per;
      return {
        links: page.map(l => ({ ...l.wire, author_user_id: l.row.author_user_id })),
        head_seq: links.length - 1,
        more,
        ...(more
          ? {}
          : { members: [{ user_id: ME, role: "OWNER", acceptance_status: "ACCEPTED" }] }),
      };
    },
  };
}

let db: TestDb;
let repo: GroupStateRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupStateRepository(db);
});
afterEach(() => db.close());

const refresh = (rpc: { invoke: unknown }) =>
  refreshGroupState(
    { conversationId: G, selfUserId: ME, selfAccountPublicKey: me.publicKey },
    {
      db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
      groupState: repo,
      peerTrust: { findAccountIdentitiesFor: async () => [] } as never,
      rpc: rpc as never,
    },
  );

describe("a chain read in pages", () => {
  it("is followed page by page from genesis, the membership on the last", async () => {
    const links = chain(11);
    const rpc = server(links, 4);
    const out = await refresh(rpc);
    // MUTATION: `more` not followed — a large group is read short.
    expect(out.verdict.kind).toBe("verified");
    expect(rpc.asked).toEqual([-1, 3, 7]);
    expect(out.servedMembers).toHaveLength(1);
    expect((await repo.findChain(G)).map(r => r.seq)).toEqual([...Array(11).keys()]);
  });

  it("asks only past the head this device holds, and checks only what is new", async () => {
    const links = chain(11);
    await repo.appendNew(
      G,
      links.slice(0, 8).map(l => l.row),
      db.tx() as never,
    );
    const rpc = server(links, 4);
    const out = await refresh(rpc);
    // MUTATION: the whole chain asked for on every fetch.
    expect(rpc.asked).toEqual([7]);
    expect(out.verdict.kind).toBe("verified");
    expect(out.timing.signatures_checked).toBe(3);
  });

  it("reads from genesis when the first new link does not extend the held head — a fork is named", async () => {
    const ours = chain(3);
    await repo.appendNew(
      G,
      ours.map(l => l.row),
      db.tx() as never,
    );
    // The server's history differs from seq 2 on.
    const theirs = chain(5, 2);
    const rpc = server(theirs, 10);
    const out = await refresh(rpc);
    expect(rpc.asked).toEqual([2, -1]);
    expect(out.verdict).toEqual({ kind: "forked", atSeq: 2 });
  });

  it("is an empty chain when the server holds no link, whatever this device holds", async () => {
    await repo.appendNew(
      G,
      chain(1).map(l => l.row),
      db.tx() as never,
    );
    const out = await refresh({
      invoke: async () => ({ links: [], head_seq: -1, more: false, members: [] }),
    });
    expect(out.verdict).toEqual({ kind: "empty" });
  });

  it("refuses a page that promises more and holds nothing — never loops on it", async () => {
    await expect(
      refresh({ invoke: async () => ({ links: [], head_seq: 4, more: true }) }),
    ).rejects.toThrow(/held no link/);
  });

  it("takes a server before pages at its word: the whole chain in one answer", async () => {
    const links = chain(3);
    const out = await refresh({
      invoke: async () => ({
        links: links.map(l => ({ ...l.wire, author_user_id: l.row.author_user_id })),
        members: [],
      }),
    });
    expect(out.verdict.kind).toBe("verified");
  });
});

describe("a chain well over the frame", () => {
  const FRAME = 256 * 1024;
  const BUDGET = 192 * 1024;
  const OVERHEAD = 160;

  it("is read whole, in answers each well under the frame", async () => {
    // A hundred admissions, one at a time: the whole chain is over two frames.
    const links = chain(100);
    const wire = links.map(l => ({ ...l.wire, author_user_id: l.row.author_user_id }));
    const size = (w: (typeof wire)[number]) =>
      // As the server counts it: the blob's quotes are escaped in the answer.
      w.link_blob.length +
      (w.link_blob.match(/"/g) ?? []).length +
      w.author_sig.length +
      w.author_user_id.length +
      w.created_at.length;
    expect(wire.reduce((n, w) => n + size(w) + OVERHEAD, 0)).toBeGreaterThan(2 * FRAME);
    // The server's page rule (planPage, group-state-fetch): links up to the budget, at least one.
    const answers: string[] = [];
    const rpc = {
      invoke: async (_op: string, req: { after_seq: number }) => {
        const rest = wire.filter(w => w.seq > req.after_seq);
        const page: typeof wire = [];
        let total = 0;
        for (const w of rest) {
          if (page.length > 0 && total + size(w) + OVERHEAD > BUDGET) break;
          page.push(w);
          total += size(w) + OVERHEAD;
        }
        const more = page.length < rest.length;
        const answer = JSON.stringify({
          links: page,
          head_seq: wire.length - 1,
          more,
          ...(more
            ? {}
            : { members: [{ user_id: ME, role: "OWNER", acceptance_status: "ACCEPTED" }] }),
        });
        answers.push(answer);
        return JSON.parse(answer);
      },
    };
    const out = await refresh(rpc);
    expect(out.verdict.kind).toBe("verified");
    expect(answers.length).toBeGreaterThan(2);
    for (const a of answers) expect(Buffer.byteLength(a)).toBeLessThan(BUDGET + 4096);
    expect((await repo.findChain(G)).length).toBe(100);
  }, 60_000);
});
